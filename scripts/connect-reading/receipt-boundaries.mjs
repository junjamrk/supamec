import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export async function checkReceiptBoundaries({ api, rows, command, stateDir }) {
  const conversations = (await api('sessions')).sessions.filter(s => s.source?.id === 'slack' && s.canDeliver)
  assert.deepEqual(conversations.map(c => c.kind).sort(), ['group', 'person'])
  for (const c of conversations) {
    const { items } = await api('sessions/' + encodeURIComponent(c.id) + '/deliveries')
    assert.deepEqual(items.map(r => [r.state, r.level, r.channel, !!r.undo]),
      c.kind === 'person' ? [['draft', 'ask', 'needs', false]] : [])
  }
  assert.deepEqual(rows('SELECT state FROM personal_outbound_intents').map(row => row.state), ['draft'])
  assert.equal(rows('SELECT COUNT(*) n FROM outbound_intents')[0].n, 0)
  await command('receipts')
  assert.deepEqual(JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8')), [])
  const usage = (await api('models/reading/receipts')).totals
  assert.equal(usage.failed, 0)
  assert.equal(usage.pending, 0)
  assert.equal(usage.owner.calls, 3)
  assert.equal(rows("SELECT 1 FROM model_usage WHERE origin='reading' AND model != 'fixture-a'").length, 0)
  console.log('PASS one manual DM draft, no group draft or sends. Two Chief answers, one ACP task, no implicit background calls.')
}
