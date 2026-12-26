import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import type { Ref } from '../domain.ts'
import { buildDeskView, PersonalLedger } from '../personal/ledger.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { Store } from '../storage/store.ts'

const owner = 'me', now = Date.parse('2026-12-24T04:00:00.000Z')

function ledgers(t: TestContext) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  return { store, matters: new UnifiedMatterLedger(store.rawDb, { nowMs: () => now }) }
}

it('the title of a matter from a chat Core may not read now is not shown, not even as the reason something waits', async (t) => {
  const { store, matters } = ledgers(t)
  const hidden = matters.upsertMatter({ owner, title: 'Zanzibar', legacyOrigin: 'chat', legacyId: 'chat-1' })
  matters.upsertMatter({ owner, title: 'Quetzal', legacyOrigin: 'responsibility_loops', legacyId: 'source-1' })
  const visible = matters.upsertMatter({ owner, title: 'Send the list' })
  matters.upsertRelation(owner, { fromMatterId: hidden.matterId, toMatterId: visible.matterId, kind: 'wait', origin: 'owner', enforcedOnOutbound: true, updatedAtMs: now })
  const personal = new PersonalLedger(store, new Capabilities([], new VirtualClock(now), store, () => {}))
  const shown = JSON.stringify([await personal.read(owner, new Date(now)), buildDeskView(store, owner, personal.readMaterialized(owner, new Date(now)))])
  assert.match(shown, /Send the list/u)
  assert.doesNotMatch(shown, /Zanzibar|Quetzal/u)
})

it('erasing a message erases the matter it opened and not another one about the same thing', (t) => {
  const { store, matters } = ledgers(t)
  const message = 'ref:feishu/acme/message/1' as Ref, shared = 'entity:contract'
  store.openLoops.upsertRecord({
    loopId: 'from-message', owner, stream: 'ref:feishu/acme/conversation/dm' as Ref, dedupeKey: 'one', state: 'pending_me', unifiedState: 'pending_me',
    kind: 'candidate', direction: 'i_owe', title: 'Sign it', sourceRef: message, entityKey: shared, nowMs: now,
  })
  const erased = matters.upsertMatter({ matterId: 'from-message', owner, title: 'Sign it', entityRefs: [shared] })
  const kept = matters.upsertMatter({ owner, title: 'File it', entityRefs: [shared] })
  store.openLoops.eraseBySourceRefs(owner, [message])
  assert.equal(matters.getMatter(owner, erased.matterId), null)
  assert.ok(matters.getMatter(owner, kept.matterId))
})
