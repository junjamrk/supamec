import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import type { Ref } from '../domain.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { DecisionLogStore } from '../proactivity/scheduler/decision-log.ts'
import { Store } from '../storage/store.ts'

const target: Ref = 'ref:feishu/t1/conversation/dm-1'

describe('what the owner did with a draft', () => {
  it('is logged where it happens: accepted, edited, rejected and undone, and never for words they typed themselves', async () => {
    const store = new Store(':memory:'), clock = new VirtualClock('2026-12-24T10:00:00Z')
    const gate = new OutboundGate({
      store: store.outbound, clock, breaker: new AutoSendBreaker(store.rawDb), channelRouter: new OutboundChannelRouter(), sessionAllowed: () => () => true,
      connector: {
        async write() { return { state: 'confirmed' as const, receipt: 'ref:feishu/t1/message/m1' as Ref } },
        async reconcile() { return { state: 'confirmed' as const, receipt: 'ref:feishu/t1/message/m1' as Ref } },
      },
    })
    const draft = (sourceRef: string) => gate.createDraft({
      owner: 'me', initiatedBy: 'agent', project: 'p', sourceRef, target, targetKind: 'dm', op: { kind: 'send', text: '好的，周五给你' },
      knowledgeRevisions: [], audience: ['ref:feishu/t1/participant/u1'], grantVersion: 'g1', provenance: [], ownerHasSentToTarget: true,
    })
    const approve = (key: string) => {
      const intent = gate.getIntent('me', key)!
      return gate.approveAndSubmit('me', key, {
        draftRevision: intent.draftRevision, grantVersion: intent.grantVersion,
        audience: intent.audience, knowledgeRevisions: intent.knowledgeRevisions, acknowledgedRedLines: true,
      })
    }
    const accepted = draft('a').idempotencyKey, edited = draft('b').idempotencyKey, rejected = draft('c').idempotencyKey, typed = draft('["session","s","r"]').idempotencyKey
    assert.equal((await approve(accepted)).state, 'confirmed')
    gate.editDraft('me', edited, { kind: 'send', text: '好的，下周一给你' })
    gate.rejectDraft('me', rejected)
    await approve(typed)
    const undone = draft('d').idempotencyKey
    store.rawDb.prepare("UPDATE personal_outbound_intents SET data = json_set(data, '$.autonomy', 'auto_undo') WHERE idempotency_key = ?").run(undone)
    gate.rejectDraft('me', undone)

    const log = new DecisionLogStore(store.rawDb).list('me')
    assert.deepEqual(new Map(log.map(entry => [entry.outboundIntentId, entry.kind])), new Map([
      [accepted, 'adoption'], [edited, 'edit'], [rejected, 'rejection'], [undone, 'undo'],
    ]))
    assert.ok(log.find(entry => entry.kind === 'edit')!.editDetail!.editDistanceRatio > 0)
    store.close()
  })
})
