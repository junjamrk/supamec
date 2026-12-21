import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MessageArchive } from '../../core/storage/message-context.ts'

export async function olderMessage(api, stateDir, action) {
  assert.match(realpathSync(stateDir), /\/supamec-demo-[a-z0-9]+\/state$/i)
  const find = async () => (await api('sessions')).sessions.find(s => s.title === '小林' && s.kind === 'person')
  const original = await find()
  assert.equal(original.owner, 'session-demo-owner')
  const detail = () => api('sessions/' + encodeURIComponent(original.id))
  const before = await detail()
  const first = before.messages[0]
  assert.equal(first.stream, 'ref:feishu/demo/conversation/oc_demo_lin')
  assert.equal(before.messages.length, 3)
  const edited = 'Observatory 8927'
  const db = new DatabaseSync(join(stateDir, 'super-agent.sqlite'), {timeout: 1500})
  try {
    if (action === 'edit') {
      assert.equal(first.text, '三天后给你压测报告。')
      const write = db.prepare(`UPDATE events SET data=json_set(data,'$.content.blocks[0].spans[0].text', ?),
        plain_text=? WHERE id=?`).run(edited, edited, first.id)
      assert.equal(write.changes, 1)
    } else {
      assert.equal(action, 'recall')
      assert.equal(first.text, edited)
      const event = JSON.parse(db.prepare('SELECT data FROM events WHERE id=?').get(first.id).data)
      new MessageArchive(db).record('feishu', undefined, {
        ...event, id: first.id + '%23recalled', kind: 'message.recalled', target: first.id,
      }, first.stream, true)
    }
  } finally { db.close() }
  const after = await detail()
  assert.deepEqual(await find(), original)
  assert.deepEqual(after.messages, action === 'edit' ? [{ ...first, text: edited }, ...before.messages.slice(1)] : before.messages.slice(1))
  return {action, title: original.title, listRowUnchanged: true, before: before.messages, after: after.messages}
}
