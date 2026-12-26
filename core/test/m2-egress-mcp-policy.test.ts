import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import type { Ref } from '../domain.ts'
import { AutoSendBreaker, DEFAULT_BREAKER_COOLDOWN_MS } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundStore } from '../outbound/intents.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { Store } from '../storage/store.ts'

const OWNER = 'owner'
const CHAT_REF = 'ref:feishu/t1/conversation/oc_m2' as Ref
const PARTICIPANT_REF = 'ref:feishu/t1/participant/ou_m2' as Ref

describe('M2: Egress, Scoped Pack Runner, Loopback MCP & Breaker', () => {

  it('executeAutoSend blocks on hard_block disclosure rules before connector write, AutoSendBreaker sets locked_until cooldown and auto-resets', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm2-outbound-policy-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    let nowMs = Date.parse('2026-12-08T12:00:00.000Z')
    const clock = new VirtualClock(nowMs)
    const outboundStore = new OutboundStore(store.rawDb)
    const breaker = new AutoSendBreaker(store.rawDb, { autoSendEnabled: true, maxConsecutiveFailures: 2, nowMs: () => nowMs })
    const policyGate = new UnifiedPolicyGate(store.rawDb, { nowMs: () => nowMs })

    // Cooldown verification: lockedUntil = t0 + DEFAULT_BREAKER_COOLDOWN_MS, auto-resets after expiry
    const t0 = nowMs
    breaker.recordFailure(OWNER, t0, CHAT_REF)
    const tripped = breaker.recordFailure(OWNER, t0 + 100, CHAT_REF)
    assert.equal(tripped.lockedUntil, t0 + 100 + DEFAULT_BREAKER_COOLDOWN_MS)
    assert.equal(breaker.canAutoSend(OWNER, CHAT_REF, t0 + 1000).allowed, false)
    nowMs = t0 + 100 + DEFAULT_BREAKER_COOLDOWN_MS
    await clock.advanceBy(100 + DEFAULT_BREAKER_COOLDOWN_MS)
    assert.equal(breaker.canAutoSend(OWNER, CHAT_REF, nowMs).allowed, true)
    assert.equal(breaker.getStreamDetails(OWNER, CHAT_REF, nowMs).lockedUntil, null)

    // Owner sets CHAT_REF to silent_auto and add hard_block disclosure rule
    policyGate.setDial(OWNER, 'owner', 'initiative', 3, nowMs)
    policyGate.setDial(OWNER, `contact:${CHAT_REF}`, 'autonomyLevel', 'silent_auto', nowMs)
    policyGate.upsertDisclosureRule({
      owner: OWNER,
      scopeKey: 'owner',
      pattern: 'CONFIDENTIAL_TOKEN',
      label: 'secret_token',
      action: 'hard_block',
    })

    let writeCount = 0
    const gate = new OutboundGate({
      store: outboundStore,
      connector: {
        write: async () => { writeCount += 1; return { state: 'confirmed', receipt: 'ref:feishu/t1/message/m_1' as Ref } },
        reconcile: async () => ({ state: 'unknown' }),
      },
      clock,
      breaker,
      policyGate,
      sleep: async () => {},
    })
    policyGate.setDial(OWNER, `contact:${CHAT_REF}`, 'initiative', 2, nowMs)

    const resBlocked = await gate.executeAutoSend({
      owner: OWNER,
      initiatedBy: 'owner',
      project: 'm2',
      knowledgeRevisions: [],
      grantVersion: 'v1',
      sourceRef: 'src_1',
      target: CHAT_REF,
      targetKind: 'dm',
      op: { kind: 'send', text: 'Leaking CONFIDENTIAL_TOKEN now' },
      provenance: [{ kind: 'conversation', ref: CHAT_REF, sensitivity: 'normal' }],
      audience: [PARTICIPANT_REF],
      ownerHasSentToTarget: true,
      ownerHasPostedInTarget: true,
      requestedLevel: 'silent_auto',
      inboundMessageId: 'msg_in_1',
      inboundAuthorKind: 'human',
      inboundIsSelf: false,
      inboundText: 'status?',
    })
    assert.equal(resBlocked.executed, false)
    assert.equal(writeCount, 0)
    assert.equal(resBlocked.intent.state, 'denied', JSON.stringify(resBlocked.transportPlan))
    assert.ok(resBlocked.transportPlan.downgradedReason?.includes('disclosure_rule_blocked'))
  })
})
