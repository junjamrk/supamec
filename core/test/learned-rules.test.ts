import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { recordReceiptVerifiedRuleFeedback, resolveDraftRuleProvenance } from '../knowledge/evolution/causal-attribution.ts'
import { EvolutionService } from '../knowledge/evolution/index.ts'
import { Store } from '../storage/store.ts'
import { bootBrain } from './brain-daemon-fixture.ts'

const owner = 'owner', day = 86_400_000

/** Rules learned from what the owner did. Two sightings of `text` in `scopeKey` put it on trial. */
async function onTrial(t: TestContext, scopeKey: string, text: string) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  let now = Date.parse('2026-12-09T04:00:00.000Z')
  const rules = new EvolutionService({ db: store.rawDb, owner, nowMs: () => now })
  const see = () => rules.observeImplicit({ owner, scopeKey, sourceKind: 'style_rule', ruleText: text, nowMs: now })
  assert.equal((await see()).outcome, 'accumulating')
  const seen = await see()
  assert.ok(seen.outcome === 'probation_entered')
  const usedIn = (scope: string) => rules.listApplicableContextRules(owner, scope).some(rule => rule.ruleText === text)
  const outcome = (positive: boolean, scope = scopeKey) => rules.recordAdoption(owner, seen.rule.ruleId, { positive, scopeKey: scope, nowMs: now }).rule?.status
  return { rules, rule: seen.rule, see, usedIn, outcome, wait: (days: number) => { now += days * day } }
}

it('a rule learned in one project is not used in others until it worked there too', async (t) => {
  const { usedIn, outcome } = await onTrial(t, 'repo:alpha', 'Lead status updates with the blocker')
  outcome(true)
  assert.equal(outcome(true), 'probation')
  assert.equal(outcome(true), 'active')
  assert.equal(usedIn('repo:alpha'), true)
  assert.equal(usedIn('repo:gamma'), false)
  outcome(true, 'repo:beta')
  assert.equal(usedIn('repo:gamma'), true)
})

it('a rule that fails twice in a row is dropped and cannot come back for two weeks', async (t) => {
  const { see, usedIn, outcome, wait } = await onTrial(t, 'chat:external', 'Open every reply with an apology')
  assert.equal(outcome(false), 'probation')
  assert.equal(usedIn('chat:external'), true)
  assert.equal(outcome(false), 'tombstoned')
  assert.equal(usedIn('chat:external'), false)
  wait(13)
  assert.equal((await see()).outcome, 'blocked_tombstoned')
  wait(2)
  assert.equal((await see()).outcome, 'accumulating')
})

it('sending a message that follows a rule is not proof that the rule works', async (t) => {
  const text = 'when level=high_risk, action is review; when level=low_risk, action is resume'
  const { rules, rule } = await onTrial(t, 'chat:onboarding', text)
  const finalText = 'level=high_risk, action is review.'
  for (const n of [1, 2, 3]) {
    recordReceiptVerifiedRuleFeedback({
      evolutionService: rules, owner, scopeKey: 'chat:onboarding', taskId: `task-${n}`, finalText, wasEdited: false,
      appliedRules: resolveDraftRuleProvenance({ owner, injectedRules: [rule], draftText: finalText }),
      externalReceipt: { state: 'confirmed', receipt: `m-${n}`, evidence: { kind: 'read_back', reference: `m-${n}`, version: '1' } },
    })
  }
  assert.equal(rules.listRules(owner)[0]!.status, 'probation')
})

it('undoing a style rule takes it out of the next draft', async (t) => {
  const brain = await bootBrain(t, call => ({ summary: 'A question', quote: JSON.parse(call.evidence).text, dueAt: null, replyText: null, replyRisk: 'unsure' }))
  brain.connectReader()
  await brain.connectConversation()
  const styleFor = async (text: string) => {
    brain.conversation.say('peer', text)
    const draft = () => brain.calls.findLast(c => c.purpose === 'reply_draft' && c.evidence.includes(text))?.evidence
    await brain.eventually(() => Boolean(draft()), 'the draft')
    return JSON.parse(draft()!).twin.aboutYou.style as string
  }
  const rules = brain.daemon.evolutionService()!
  const made = rules.applyExplicitRule({ owner: brain.owner, scopeKey: 'global', sourceKind: 'style_rule', title: 'Blockers', ruleText: 'Always number the blockers' })
  assert.match(await styleFor('Any news?'), /number the blockers/u)
  rules.undoRule(brain.owner, made.ruleId, brain.clock.now().getTime())
  assert.doesNotMatch(await styleFor('And now?'), /number the blockers/u)
})
