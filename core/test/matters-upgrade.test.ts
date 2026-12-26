import assert from 'node:assert/strict'
import { it } from 'node:test'
import type { Ref } from '../domain.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'
import { backfillLegacyLedgersToMatters } from '../storage/migrations/099-unified-matters-reviewer.ts'
import { Store } from '../storage/store.ts'

it('to-dos of an older version keep their snooze and who they wait for, and another account\'s "done" closes none of them', (t) => {
  const store = new Store(':memory:'), db = store.rawDb
  t.after(() => store.close())
  const now = Date.parse('2026-12-24T07:00:00.000Z'), later = now + 7_200_000
  const ref = (kind: string, id: string) => `ref:feishu/acme/${kind}/${id}` as Ref
  const dm = ref('conversation', 'dm'), peer = ref('participant', 'alice')
  db.prepare(`INSERT INTO open_loops (loop_id, owner, stream, dedupe_key, state, unified_state, kind, direction, title, counterparty, snooze_until, opened_at, updated_at)
    VALUES ('snoozed', 'me', ?, 'one', 'snoozed', 'snoozed', 'task', 'i_owe', 'Old to-do', ?, ?, ?, ?)`).run(dm, peer, later, now, now)
  // The same item id in the chats of two accounts: one was promised something, the other says it is done.
  const said = (owner: string, scope: string, id: string, own: boolean, kind: string, at: number) => {
    const account = ref('participant', owner), event = ref('message', id), iso = new Date(at).toISOString()
    store.ingest('feishu', { id: event, stream: dm, author: own ? account : peer, authorKind: 'human', isSelf: own, kind: 'message.created', occurredAt: iso,
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: id }] }] } }, dm, true, iso, account)
    db.prepare(`INSERT INTO reading_items(owner,source,member,stream,session,scope,version,event,revision,occurred,received,direct,lane,rubric)
      VALUES (?,'feishu',?,?,?,?,'v1',?,'',?,?,1,'live','conversation-1')`).run(owner, account, dm, scope, scope, event, iso, at)
    db.prepare("INSERT INTO chat_signals(scope,version,item,anchor,root,data) VALUES (?,'v1','item',?,?,?)").run(scope, event, event,
      JSON.stringify({ signal: { id, item: 'item', kind, summary: id, quote: id, anchor: event, peer, at: iso, urgency: 'today' } }))
  }
  said('me', 'mine', 'I will send the report tonight', false, 'commitment', now)
  said('other', 'theirs', 'Done', true, 'resolution', now + 1_000)
  db.exec('DELETE FROM matters')
  backfillLegacyLedgersToMatters(db, now)
  const matters = new UnifiedMatterLedger(db, { nowMs: () => now })
  assert.equal(matters.getMatter('me', 'snoozed')?.snoozedUntilMs, later)
  assert.equal(matters.getMatter('me', 'item')?.status, 'waiting_other')
})
