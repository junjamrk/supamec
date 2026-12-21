import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withDemo, until } from './demo-driver.mjs'

await withDemo(['--verify-sources'], async ({ api, command, rows, stateDir }) => {
  await api('sources/slack.user/install', 'POST', {})
  const sessions = async () => (await api('sessions')).sessions
  const url = s => 'sessions/' + encodeURIComponent(s.id)
  const receipts = async () => {
    await command('receipts')
    return JSON.parse(readFileSync(join(stateDir, 'receipts.json'), 'utf8'))
  }
  await until(async () => (await sessions()).some(s => s.source?.id === 'slack' && s.canDeliver), 'fixed rooms')
  await command('work-dm')
  await command('work-group')
  const tasks = async () => (await api('ledger')).pending_me
  async function forRoom(kind) {
    const room = await until(async () => (await sessions()).find(s =>
      s.source?.id === 'slack' && s.kind === kind && s.episodeIds?.length === 1), kind)
    const { id, actionVersion } = (await tasks()).find(task => task.id === room.episodeIds[0])
    assert(actionVersion)
    const detail = await until(async () => {
      const value = await api(url(room))
      return value.messages.length >= (kind === 'person' ? 4 : 2) && value
    }, 'linked message')
    assert(!detail.delivery && detail.replyRevision)
    return { ...room, reference: { id, actionVersion } }
  }
  const dm = await forRoom('person')
  const group = await forRoom('group')
  const sleepy = (await sessions()).find(row => row.title === '小林')
  assert.equal(sleepy.canDeliver, false)
  const knowledgeRevisions = ['release-guide@5']
  const prepare = async (s, obligations = [s.reference], status = 200, overrides = {}) => {
    const { replyRevision } = await api(url(s))
    return api(url(s) + '/deliveries', 'POST', {
      requestId: crypto.randomUUID(), text: 'Checked the link in the release notes.', replyRevision,
      knowledgeRevisions, obligations, ...overrides,
    }, status)
  }
  const approve = (s, d, status = 200, acknowledgedRedLines = true) =>
    api(url(s) + '/deliveries/' + d.id + '/decision', 'POST', {
      version: d.version, decision: 'approve', acknowledgedRedLines,
    }, status)
  const stored = row => JSON.parse(rows('SELECT data FROM personal_outbound_intents WHERE idempotency_key=?', row.id)[0].data)
  const ref = dm.reference
  const cold = (await tasks()).find(task => sleepy.episodeIds.includes(task.id))
  await prepare(sleepy, [{ id: cold.id, actionVersion: cold.actionVersion }], 403)
  await prepare(dm, [group.reference], 409)
  await prepare(dm, [ref, group.reference], 409)
  await prepare(dm, [ref, ref], 409)
  await prepare(dm, [{ ...ref, actionVersion: ref.actionVersion + '2' }], 409)
  await prepare(dm, [], 400)
  await prepare(dm, [ref], 409, { replyRevision: '0'.repeat(64) })
  await api(url(dm), 'PATCH', { level: 'observe' })
  await prepare(dm, [ref], 403)
  await api(url(dm), 'PATCH', { level: 'ask' })
  assert.deepEqual(await receipts(), [])
  console.log('PASS read-only, observe, wrong room, mixed room, duplicate item, no item, stale task and message revisions')

  const proposal = await prepare(group)
  assert(proposal.redLines.includes('first_contact'))
  await approve(group, proposal, 409, false)
  await api('obligations/' + group.reference.id + '/actions', 'POST', {
    requestId: crypto.randomUUID(), action: 'snooze', baseVersion: group.reference.actionVersion, until: { afterSeconds: 3600 },
  })
  await approve(group, proposal, 409)
  const { draftRevision, grantVersion, audience } = stored(proposal)
  await api('intents/' + proposal.id + '/approve', 'POST', {
    draftRevision, grantVersion, audience, knowledgeRevisions, acknowledgedRedLines: true,
  }, 403)
  assert.deepEqual(await receipts(), [])
  console.log('PASS red lines, stale snoozed item and stale direct approval, zero writes')

  const replies = await Promise.all([prepare(dm), prepare(dm)])
  for (const row of replies) {
    const draft = stored(row)
    assert.deepEqual(draft.sourceReply.obligations, [ref])
    assert.deepEqual(draft.knowledgeRevisions, knowledgeRevisions)
    assert.equal(draft.target, dm.streams[0])
    assert.equal(draft.state, 'draft')
  }
  await command('hold-write')
  const sending = approve(dm, replies[0])
  try {
    await until(() => stored(replies[0]).state === 'submitted', 'claimed delivery')
    assert.deepEqual(await receipts(), [])
    const current = (await sessions()).find(s => s.id === dm.id)
    assert.deepEqual(current.obligationReplies, [{ id: ref.id, status: 'submitted' }])
    await approve(dm, replies[1], 409)
    assert.equal(stored(replies[1]).submittedAt, null)
    assert.equal(stored(replies[0]).state, 'submitted')
    assert.deepEqual(await receipts(), [])
    console.log('PASS duplicate rejected with original in flight, before any outgoing message or read-back')
  } finally {
    await command('release-write')
  }
  const confirmed = await sending
  assert.equal(confirmed.state, 'confirmed')
  assert.equal(confirmed.evidence, 'read_back')
  assert.equal(replies.map(stored).filter(row => row.submittedAt != null).length, 1)
  await prepare(dm, [ref], 409)
  const sent = await receipts()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].channel, 'DSUQING')
  console.log('PASS competing approvals, one fixed-source write with read-back, cited knowledge revision persisted')
  await command('restart')
  const restored = await until(async () => (await sessions()).find(s => s.id === dm.id && s.canDeliver), 'restore')
  assert.deepEqual(restored.obligationReplies, [{ id: ref.id, status: 'confirmed' }])
  await prepare(dm, [ref], 409)
  assert.equal((await receipts()).length, 1)
  console.log('PASS restart retains the submitted obligation version and prevents a second write')
})
