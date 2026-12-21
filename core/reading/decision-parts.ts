import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { UsageLedger } from '../model/usage.ts'
import { withStoreSavepoint } from '../storage/savepoint.ts'
import { checkedAnswers, questionName, type Answers, type DecisionRequest } from './decision.ts'
import { judgmentKind, type JudgmentKind } from './rubric.ts'
import type { Candidates, WorkKey } from './work.ts'

/** Present only for a decision in which two different readers supplied active answers. */
export const adoption = z.object({
  judge: z.string(), call: z.string(), kinds: z.array(judgmentKind).min(1),
}).strict()
export type Adoption = z.infer<typeof adoption>
export function attributed<T extends { call?: string; judge: string; adoption?: Adoption }>(
  decision: T, kind: JudgmentKind,
) {
  return decision.adoption?.kinds.includes(kind) ? decision.adoption : decision
}

const part = z.object({
  key: z.string(), call: z.string(), answers: z.record(z.unknown()),
}).strict()

type Route = {
  reader: string
  partner: string
  kinds: JudgmentKind[]
  native: boolean
}

/** A paid partial answer cannot authorize an action. Keep only typed answers and an
 * identity digest, never prompts. Recovery reassembles and reauthorizes the request
 * before using the original ledger row, even if a former batch is now smaller. */
export class DecisionParts {
  private readonly db: DatabaseSync
  private readonly job: WorkKey
  private readonly refs: ReadonlyMap<string, Candidates>

  constructor(db: DatabaseSync, job: WorkKey, refs: ReadonlyMap<string, Candidates>) {
    this.db = db
    this.job = job
    this.refs = refs
  }

  private key(req: DecisionRequest, item: DecisionRequest['items'][number], route: Route) {
    return createHash('sha256').update(JSON.stringify([
      req.purpose, req.rubricVersion, item, this.refs.get(item.id), req.questions, route,
    ])).digest('hex')
  }

  load(req: DecisionRequest, route: Route, ledger: UsageLedger) {
    const read = this.db.prepare(`SELECT judge_checkpoint FROM reading_items WHERE owner=? AND scope=? AND version=?
      AND event=? AND rubric=? AND rules IS NULL AND judged_at IS NULL`)
    const fields = new Map<string, unknown>()
    let call: string | undefined
    for (const [index, item] of req.items.entries()) {
      const stored = read.get(ledger.owner, this.job.scope, this.job.version, item.id, req.rubricVersion)
      if (!stored?.judge_checkpoint) return
      const value = part.parse(JSON.parse(String(stored.judge_checkpoint)))
      if (value.key !== this.key(req, item, route) || (call && value.call !== call)) return
      call = value.call
      for (const [name, answer] of Object.entries(value.answers)) fields.set(questionName(index, name), answer)
    }
    if (!call) return
    const usage = ledger.receipt(call)
    if (!usage || usage.role !== 'active' || usage.stage !== 'judge' || usage.outcome !== 'ok') return
    return {
      status: 'answered' as const, call, judge: route.reader, usage,
      answers: checkedAnswers(req, fields, route.native),
    }
  }

  save(req: DecisionRequest, route: Route, result: { answers: Answers; call: string }) {
    const update = this.db.prepare(`UPDATE reading_items SET judge_checkpoint=?,pending_call=NULL
      WHERE scope=? AND version=? AND event=? AND rubric=? AND rules IS NULL AND judged_at IS NULL`)
    withStoreSavepoint(this.db, () => {
      for (const item of req.items) {
        const saved = { key: this.key(req, item, route), call: result.call, answers: result.answers[item.id] }
        update.run(JSON.stringify(saved), this.job.scope, this.job.version, item.id, req.rubricVersion)
      }
    })
  }
}
