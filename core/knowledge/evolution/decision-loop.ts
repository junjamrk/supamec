// Closed, categorical action sets only. Shadow predictions do not earn adoptions.
// Keep the frozen input and the independent read-back in different writes.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { withStoreSavepoint } from '../../storage/savepoint.ts'
import { decisionForRule } from './decision-rule.ts'
import type { EvolutionService } from './service.ts'
import { verifiedOutcomeSchema, type EvolutionRegressionCheckInput, type RuleFeedbackResult, type VerifiedOutcome } from './types.ts'

const id = verifiedOutcomeSchema.shape.owner
const category = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).refine(s => s !== '__proto__')
const scope = z.object({ owner: id, scopeKey: id.refine(s => !/^(global|\*)$/i.test(s)) })
const batch = scope.extend({ batchId: id })
const task = batch.extend({ taskId: id })
export const decisionInputSchema = z.object({
  features: z.record(category, category).refine(x => Object.keys(x).length > 0 && Object.keys(x).length <= 16),
  fallback: category, allowed: z.array(category).min(1).max(32),
}).strict()
const request = task.extend(decisionInputSchema.shape).strict().refine(s => s.allowed.includes(s.fallback))
const feedback = task.extend({
  executorId: id, verifierId: id, evidence: verifiedOutcomeSchema.shape.evidence,
}).strict()

export type DecisionScope = z.infer<typeof scope>
export type DecisionBatch = z.infer<typeof batch>
export type DecisionTask = z.infer<typeof task>
export type DecisionInput = Omit<z.infer<typeof decisionInputSchema>, 'allowed'> & { allowed: readonly string[] }
type Example = DecisionInput & { expected: string; decision: string }
type Candidate = { feature: string; ruleText: string; support: number }
type Score = Candidate & { matches: number; wins: number; losses: number; regressions: number }
export interface DecisionState {
  revision: number
  selected: string | null
  prior: string[]
  candidates: Candidate[]
  scores: Score[]
  reason: string
}

type BatchRow = { batch_id: string; state_json: string; closed_at: number | null }
type TaskRow = { input_json: string; decision: string; rule_id: string | null; outcome_json: string | null }
function predictDecision(ruleText: string, input: DecisionInput) {
  const branch = decisionForRule(ruleText, new Map(Object.entries(input.features)))
  return branch?.field === 'decision' && input.allowed.includes(branch.value) ? branch.value : null
}

export function executeDecision(ruleText: string | null, input: DecisionInput) {
  const selected = ruleText ? predictDecision(ruleText, input) : null
  return { decision: selected ?? input.fallback, matched: selected !== null }
}

// Fit one hypothesis per feature. Abstain on ambiguous, sparse or unbounded categories.
export function proposeDecisionRules(rows: Omit<Example,'decision'>[], fixedFeature?: string): Candidate[] {
  const features = fixedFeature ? [fixedFeature] : [...new Set(rows.flatMap(r => Object.keys(r.features)))].sort()
  const proposals: Candidate[] = []
  for (const feature of features.slice(0, 16)) {
    const values = new Map<string, string[]>()
    for (const row of rows) {
      const value = Object.hasOwn(row.features,feature) ? row.features[feature] : undefined
      if (!value) continue
      const labels = values.get(value) ?? []
      labels.push(row.expected)
      values.set(value, labels)
    }
    const pure = [...values].filter(([, outcomes]) => outcomes.length >= 2 && new Set(outcomes).size === 1).sort()
    if (!pure.length || pure.length > 16) continue
    const ruleText = pure.map(([value, outcomes]) => `when ${feature}=${value}, decision is ${outcomes[0]}`).join('; ')
    if (feature !== 'decision' && ruleText.length <= 4000) {
      proposals.push({ feature, ruleText, support: pure.reduce((n, [,labels]) => n + labels.length, 0) })
    }
  }
  return proposals
}

function score(candidate: Candidate, rows: Example[], old: Example[]): Score {
  let matches = 0, wins = 0, losses = 0
  for (const row of rows) {
    const proposed = predictDecision(candidate.ruleText, row)
    if (!proposed) {
      if (row.decision === row.expected && row.fallback !== row.expected) losses++
      continue
    }
    matches++
    if (proposed === row.expected && row.decision !== row.expected) wins++
    if (proposed !== row.expected) losses++
  }
  const regressions = old.filter(row => {
    const proposed = predictDecision(candidate.ruleText, row) ?? row.fallback
    return row.decision === row.expected && proposed !== row.expected
  }).length
  return { ...candidate, matches, wins, losses, regressions }
}

export class DecisionLoop {
  private readonly evo: EvolutionService
  private readonly db: DatabaseSync
  private readonly now: () => number

  constructor(evo: EvolutionService, db: DatabaseSync, now: () => number) {
    this.evo = evo
    this.db = db
    this.now = now
  }

  private latest(key: DecisionScope) {
    return this.db.prepare(`SELECT batch_id, state_json, closed_at FROM decision_batches
      WHERE owner=? AND scope_key=? ORDER BY revision DESC LIMIT 1`).get(key.owner,key.scopeKey) as BatchRow | undefined
  }

  private live(key: DecisionScope, ruleId: string | null) {
    const rule = ruleId && this.evo.store.getRule(key.owner,ruleId)
    return rule && rule.payload.decisionPolicy === true && rule.scopeKey === key.scopeKey && rule.status !== 'tombstoned'
      ? rule : null
  }

  inspect(key: DecisionScope): DecisionState {
    const row = this.latest(scope.parse(key))
    if (!row) return { revision:0, selected:null, prior:[], candidates:[], scores:[], reason:'cold_start' }
    const state: DecisionState = JSON.parse(row.state_json)
    while (state.selected && !this.live(key,state.selected)) {
      state.selected = state.prior.pop() ?? null
      state.reason = 'inactive_rule'
    }
    return state
  }

  currentBatch(key: DecisionScope): string | null {
    const row = this.latest(scope.parse(key))
    return row?.closed_at === null ? row.batch_id : null
  }

  selectReplayed(key: DecisionScope, ruleId: string): void {
    const row = this.latest(key)
    const state = this.inspect(key)
    if (!row || !this.live(key, ruleId) || state.selected && state.selected !== ruleId) {
      throw new Error('Decision changed during replay')
    }
    const next = { ...state, selected: ruleId, reason: 'replay' }
    if (row.closed_at === null) {
      this.db.prepare(`UPDATE decision_batches SET state_json=? WHERE owner=? AND scope_key=? AND batch_id=?`)
        .run(JSON.stringify(next), key.owner, key.scopeKey, row.batch_id)
    } else {
      this.insert({ ...key, batchId: 'replay-' + randomUUID() }, { ...next, revision: state.revision + 1 }, true)
    }
  }

  // A preview can choose a worker but cannot record an adoption. Bind the exact
  // policy again when the host has an independent result, including after restart.
  preview(key: DecisionScope, input: DecisionInput) {
    const state = this.inspect(key)
    const rule = this.live(key,state.selected)
    const { decision, matched } = executeDecision(rule?.ruleText ?? null, input)
    return {decision, ruleId:matched && rule ? rule.ruleId : null,
      revision:state.revision + (this.currentBatch(key) ? 0 : 1)}
  }

  readyBatch(key: DecisionScope, minSize:number) {
    const batchId=this.currentBatch(key)
    if (!batchId) return null
    const row=this.db.prepare(`SELECT COUNT(*) n, COUNT(outcome_json) reviewed FROM decision_tasks
      WHERE owner=? AND scope_key=? AND batch_id=?`).get(key.owner,key.scopeKey,batchId)!
    return Number(row.n)>=minSize && row.n===row.reviewed ? batchId : null
  }

  private open(key: DecisionBatch) {
    const row = this.latest(key)
    if (!row || row.batch_id !== key.batchId || row.closed_at !== null) throw Error('No matching open batch')
    return row
  }

  private insert(key: DecisionBatch, state: DecisionState, closed = false) {
    const now = this.now()
    this.db.prepare(`INSERT INTO decision_batches(owner,scope_key,batch_id,revision,state_json,opened_at,closed_at)
      VALUES(?,?,?,?,?,?,?)`).run(key.owner,key.scopeKey,key.batchId,state.revision,JSON.stringify(state),now,closed ? now : null)
  }

  decide(raw: DecisionTask & DecisionInput) {
    const { owner, scopeKey, batchId, taskId, ...input } = request.parse(raw)
    const key = { owner, scopeKey, batchId }
    return withStoreSavepoint(this.db, () => {
      const state = this.inspect(key)
      const current = this.latest(key)
      if (current?.closed_at === null) this.open(key)
      else {
        state.revision++
        this.insert(key,state)
      }
      const {decision,ruleId} = this.preview(key,input)
      this.db.prepare(`INSERT INTO decision_tasks(owner,scope_key,batch_id,task_id,input_json,decision,rule_id)
        VALUES(?,?,?,?,?,?,?)`).run(owner,scopeKey,batchId,taskId,JSON.stringify(input),decision,ruleId)
      return { decision, ruleId, revision:state.revision }
    })
  }

  feedback(raw: DecisionTask & {executorId:string; verifierId:string; evidence:VerifiedOutcome['evidence']}) {
    const { owner, scopeKey, batchId, taskId, executorId, verifierId, evidence } = feedback.parse(raw)
    const key = { owner, scopeKey, batchId }
    return withStoreSavepoint(this.db, () => {
      this.open(key)
      const row = this.db.prepare(`SELECT * FROM decision_tasks WHERE owner=? AND scope_key=? AND batch_id=? AND task_id=?`)
        .get(owner,scopeKey,batchId,taskId) as TaskRow | undefined
      if (!row || row.outcome_json) throw Error('Missing or already settled task')
      const input: DecisionInput = JSON.parse(row.input_json)
      if (executorId === verifierId || taskId !== evidence.taskId || row.decision !== evidence.actualDecision ||
          !input.allowed.includes(evidence.expectedDecision) || evidence.passed !== (row.decision === evidence.expectedDecision)
          || evidence.conditions !== undefined) throw Error('Unbound, inconsistent or non-independent result')
      this.db.prepare(`UPDATE decision_tasks SET outcome_json=?,settled_at=? WHERE owner=? AND scope_key=? AND task_id=?`)
        .run(JSON.stringify({executorId,verifierId,evidence}),this.now(),owner,scopeKey,taskId)
      const rule = this.live(key,row.rule_id)
      const result: RuleFeedbackResult = rule ? this.evo.recordVerifiedOutcome({
        owner, scopeKey, ruleId:rule.ruleId, ruleText:rule.ruleText, taskId, decision:row.decision,
        evidence:{...evidence,conditions:input.features},
      }) : { credited:false, reason:row.rule_id ? 'inactive_rule' : 'fallback', transitionedTo:null }
      return { passed:evidence.passed, ...result }
    })
  }

  private examples(key: DecisionBatch, history = false): Example[] {
    const rows = this.db.prepare(`SELECT * FROM decision_tasks WHERE owner=? AND scope_key=?
      AND batch_id ${history ? '!=' : '='} ? ORDER BY rowid DESC ${history ? 'LIMIT 256' : ''}`)
      .all(key.owner,key.scopeKey,key.batchId) as TaskRow[]
    return rows.flatMap(row => {
      if (!row.outcome_json) {
        if (history) return []
        throw Error('Independent results missing for open batch')
      }
      return [{ ...JSON.parse(row.input_json), decision:row.decision, expected:JSON.parse(row.outcome_json).evidence.expectedDecision }]
    })
  }

  async advance(input: DecisionBatch & {fixedFeature?:string}, stillAuthorized?:()=>boolean): Promise<DecisionState> {
    const {fixedFeature,...key} = batch.extend({fixedFeature:category.optional()}).parse(input)
    const snapshot = this.open(key)
    const state = this.inspect(key)
    const rows = this.examples(key)
    const old = this.examples(key,true)
    const scores = state.candidates.map(c => score(c,rows,old)).sort((a,b) => b.wins - a.wins || b.matches - a.matches)
    const winner = scores.find(s => s.matches >= 3 && s.wins > 0 && s.losses === 0 && s.regressions === 0)
    const current = this.live(key,state.selected)
    const next: DecisionState = { ...state, candidates:proposeDecisionRules([...old,...rows],fixedFeature), scores, reason:'retained' }
    const managed = current?.payload.replayGeneration || this.evo.replay && this.db.prepare(`SELECT 1 FROM decision_tasks
      WHERE owner=? AND scope_key=? AND batch_id=? AND json_extract(outcome_json, '$.verifierId')='host-readback' LIMIT 1`)
      .get(key.owner, key.scopeKey, key.batchId)
    const proposed: EvolutionRegressionCheckInput | null = !managed && winner && current?.status !== 'owner_locked' ? {
      owner:key.owner, scopeKey:key.scopeKey, sourceKind:'preference', ruleText:winner.ruleText,
      nowMs:this.now(), payload:{decisionPolicy:true},
    } : null
    const check = proposed && await this.evo.runZeroRegressionCheck(proposed)
    return withStoreSavepoint(this.db, () => {
      if (stillAuthorized && !stillAuthorized()) throw Error('Decision scope retired')
      if (snapshot.state_json !== this.open(key).state_json || this.examples(key).length !== rows.length
          || this.inspect(key).selected !== state.selected || this.live(key,state.selected)?.status !== current?.status) {
        throw Error('Batch changed during evaluation')
      }
      if (winner && proposed && check) {
        const result = this.evo.store.registerEvaluatedDecision(proposed,winner.support,check)
        const rule = 'rule' in result && this.live(key,result.rule.ruleId)
        if (rule && rule.ruleText === winner.ruleText && rule.ruleId !== state.selected) {
          if (state.selected) next.prior = [...state.prior,state.selected].slice(-16)
          next.selected = rule.ruleId
          next.reason = 'selected'
        } else next.reason = result.outcome
      }
      this.db.prepare(`UPDATE decision_batches SET state_json=?,closed_at=? WHERE owner=? AND scope_key=? AND batch_id=?`)
        .run(JSON.stringify(next),this.now(),key.owner,key.scopeKey,key.batchId)
      return next
    })
  }

  rollback(input: DecisionScope & {reason:string}, closeVerifiedBatch=false) {
    const {reason,...key} = scope.extend({reason:id}).parse(input)
    return withStoreSavepoint(this.db, () => {
      const state = this.inspect(key)
      if (!state.selected) throw Error('No closed selection to roll back')
      if (this.currentBatch(key)) {
        const batchId=closeVerifiedBatch && this.readyBatch(key,1)
        if (!batchId) throw Error('No closed selection to roll back')
        // An owner can stop a live trial between tasks without promoting any
        // candidate or throwing away independent evidence already collected.
        this.db.prepare('UPDATE decision_batches SET closed_at=? WHERE owner=? AND scope_key=? AND batch_id=?')
          .run(this.now(),key.owner,key.scopeKey,batchId)
      }
      this.evo.blacklistRule(key.owner,state.selected,this.now(),reason)
      const next = this.inspect(key)
      this.insert({...key,batchId:'rollback-'+randomUUID()}, {
        ...next, revision:next.revision+1, candidates:[], scores:[], reason:'rollback: '+reason,
      },true)
      return this.inspect(key)
    })
  }
}
