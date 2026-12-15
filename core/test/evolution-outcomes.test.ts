import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Store } from '../storage/store.ts'
import { EvolutionService, type VerifiedOutcome } from '../knowledge/evolution/index.ts'
import { decisionForRule } from '../knowledge/evolution/decision-rule.ts'
import { classifyDraftEditAttribution, doesTextDemonstrateRule, recordReceiptVerifiedRuleFeedback, resolveDraftRuleProvenance } from '../knowledge/evolution/causal-attribution.ts'

const owner = 'test'
const scopeKey = 'scenario:onboarding'
const ruleText = 'when level=high_risk, action is review; when level=low_risk, action is resume'
async function probation(evo: EvolutionService, text = ruleText, scope = scopeKey) {
  const result = await evo.observeImplicit({ owner, scopeKey: scope, sourceKind: 'preference', ruleText: text, occurrenceCount: 2 })
  assert.equal(result.outcome, 'probation_entered')
  return result.rule
}

test('a conditional decision requires an unambiguous branch and an exact consequence', () => {
  assert.equal(doesTextDemonstrateRule(ruleText, 'Request (level=high_risk): action is review.'), true)
  assert.equal(doesTextDemonstrateRule(ruleText, 'level=low_risk, action=resume'), true)
  for (const text of [
    'level=high_risk, action is resume', 'level=high_risk', 'action is review', 'level=wrong, action is review',
    'level=high_risk, action is not review', 'level=low_risk, level=high_risk, action is review',
    'level=high_risk, action is review, action is resume', 'level=high_risk, action is reviewed',
    'level=high_risk, old_action is review', 'if level=high_risk, action is review',
  ]) assert.equal(doesTextDemonstrateRule(ruleText, text), false, text)
  const policy = 'when gate_tag=COBALT_DRIFT, verdict is block_canary; when gate_tag=AMBER_SYNC, verdict is proceed_canary'
  assert.equal(doesTextDemonstrateRule(policy, 'Canary release decision #1 (service-1, gate_tag=COBALT_DRIFT): verdict is proceed_canary.'), false)
  assert.equal(doesTextDemonstrateRule(policy, 'Canary release decision #1 (service-1, gate_tag=COBALT_DRIFT): verdict is block_canary.'), true)
  assert.deepEqual(decisionForRule(policy, new Map([['gate_tag', 'AMBER_SYNC']])), {field:'verdict',value:'proceed_canary'})
})

test('an edit rejects only the previously demonstrated format it removes', () => {
  const appliedRules = [
    {scopeKey, ruleId:'numbers', ruleText:'Always format status items as a numbered 1. 2. list.'},
    {scopeKey, ruleId:'closing', ruleText:'Always omit formal closing sign-off such as Best regards.'},
    {scopeKey, ruleId:'short', ruleText:'Use a single-line status update.'},
  ]
  const numbered = '1. Database migration completed.\n2. Canary traffic shifted cleanly.'
  const prose = 'Database migration completed.\nCanary traffic shifted cleanly.'
  const classify = (beforeText: string, afterText: string) => classifyDraftEditAttribution({
    beforeText, afterText, appliedRules,
  }).violatedRules.map(rule => rule.ruleId)
  assert.deepEqual(classify(numbered, prose), ['numbers'])
  assert.deepEqual(classify(prose, numbered), [])
  assert.deepEqual(classify(prose, prose + '\nBest regards,'), ['closing'])
})

test('matching text and SMTP approval provide no business outcome, even with explicit generation provenance', async t => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  const evo = new EvolutionService({db: store.rawDb})
  const rule = await probation(evo)
  const finalText = 'level=high_risk, action is review.'
  const fallback = resolveDraftRuleProvenance({ owner, initiatedBy:'agent', evolutionService:evo, scopes:[scopeKey], draftText:finalText })
  assert.equal(fallback[0]?.provenance, 'scope_at_creation')
  const appliedRules = resolveDraftRuleProvenance({ owner, injectedRules: [rule], draftText:finalText })
  assert.equal(appliedRules[0]?.provenance, 'explicit_generation')
  for (let i = 0; i < 3; i++) {
    const receipt = 'm-' + i
    const feedback = recordReceiptVerifiedRuleFeedback({ evolutionService:evo, owner, scopeKey, taskId:'t-'+i,
      appliedRules, finalText, externalReceipt:{state:'confirmed', receipt, evidence:{kind:'read_back',reference:receipt,version:'1'}}, wasEdited:false })
    assert.deepEqual(feedback.creditedRuleIds, [])
  }
  assert.equal(evo.store.getRule(owner,rule.ruleId)?.adoptionCount, 0)
})

function input(ruleId: string, taskId: string): VerifiedOutcome {
  return { owner, scopeKey, ruleId, ruleText, taskId, decision:'review', evidence:{
    kind:'independent_read_back', taskId, conditions:{level:'high_risk'}, reference:'result/'+taskId, version:'v1',
    actualDecision:'review', expectedDecision:'review', passed:true,
  } }
}

test('only independent, consistent, scoped decisions count, once per task or versioned result after restart', async t => {
  const dir = mkdtempSync(join(tmpdir(),'rsi-evidence-'))
  t.after(() => rmSync(dir,{force:true,recursive:true}))
  const path = join(dir,'state.sqlite')
  let store = new Store(path)
  t.after(() => store.close())
  let evo = new EvolutionService({db:store.rawDb})
  const { ruleId } = await probation(evo)
  const other = await probation(evo, ruleText, 'scenario:another')
  const first = input(ruleId,'trial-1')
  const { evidence } = first
  for (const overrides of [
    {owner:'somebody'}, {scopeKey:'another'}, {ruleText:'unrelated'}, {decision:'resume'},
    {taskId:'trial-2'}, { evidence:{...evidence,passed:false} }, {evidence:{...evidence,reference:''}},
    {evidence:{...evidence,kind:'self_check'}}, {evidence:{...evidence,version:' '}},
    {evidence:{...evidence,expectedDecision:'resume'}},
    {evidence:{...evidence,conditions:undefined}}, {evidence:{...evidence,conditions:{level:'low_risk'}}},
  ]) assert.equal(evo.recordVerifiedOutcome({...first,...overrides} as VerifiedOutcome).credited,false)
  assert.equal(evo.store.getRule(owner,ruleId)?.adoptionCount,0)
  assert.equal(evo.recordVerifiedOutcome(first).credited,true)
  store.close()
  store = new Store(path)
  evo = new EvolutionService({db:store.rawDb})
  assert.equal(evo.recordVerifiedOutcome({...first,evidence:{...evidence,version:'v2'}}).reason,'duplicate_evidence')
  const renamed = input(ruleId,'trial-copy')
  renamed.evidence.reference = evidence.reference
  assert.equal(evo.recordVerifiedOutcome(renamed).reason,'duplicate_evidence')
  assert.equal(evo.recordVerifiedOutcome(input(ruleId,'trial-2')).transitionedTo,null)
  assert.equal(evo.recordVerifiedOutcome(input(ruleId,'trial-3')).transitionedTo,'active')
  assert.equal(evo.store.getRule(owner,ruleId)?.positiveCount,3)
  assert.equal(evo.store.getRule(owner,ruleId)?.scopeKey,scopeKey)
  assert.equal(evo.store.getRule(owner,other.ruleId)?.adoptionCount,0)
  assert.deepEqual(evo.listApplicableRules(owner,'scenario:other'),[])
  assert.deepEqual(evo.listEvents(owner,ruleId).filter(e => e.eventKind==='adopted_positive').at(-1)?.detail.evidence,evidence)
  for (const id of ['trial-4','trial-5']) {
    const failed = input(ruleId,id)
    failed.evidence.expectedDecision='resume'
    failed.evidence.passed=false
    assert.equal(evo.recordVerifiedOutcome(failed).reason,'verified_failure')
    assert.equal(evo.recordVerifiedOutcome(failed).credited,false)
  }
  assert.equal(evo.store.getRule(owner,ruleId)?.status,'tombstoned')
  assert.equal(evo.recordVerifiedOutcome(input(ruleId,'trial-6')).credited,false)
})
