import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { askPrivately, chiefMessages } from '../../clients/supamec-web/public/data/chief.js'
import { localState } from '../../clients/supamec-web/public/data/local-state.js'
import { reviseDelivery } from '../../clients/supamec-web/public/session-delivery.js'
import { withDemo } from './demo-driver.mjs'
import { runDeskAction } from '../../clients/supamec-web/public/data/actions.js'
import { loadBootstrap } from '../../clients/supamec-web/public/data/bootstrap.js'

for (const file of ['app', 'mobile', 'profile-ui', 'workspace-ui', 'conversation-ui', 'i18n']) {
  const source = readFileSync(new URL('../../clients/supamec-web/public/' + file + '.js', import.meta.url), 'utf8')
  new Script('(async () => {\n' + source.replace(/^import .+$/gm, '').replace(/^export /gm, '') + '\n})', { filename: file })
}

await withDemo([], async ({ api }) => {
  const storage = new Map([['supamec.web.local.v1', JSON.stringify({
    profile: { name: 'unscoped' }, drafts: { draft: 'old' }, chiefReplies: [{ text: 'legacy' }],
  })]])
  globalThis.localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) }
  globalThis.location = { origin: 'http://127.0.0.1' }
  const posts = []
  const core = {
    get: path => api(path.slice(5)),
    post(path, body) {
      posts.push({ path, body })
      return api(path.slice(5), 'POST', body)
    },
  }
  const load = () => loadBootstrap(core, { mode: 'local' })
  const first = await load()
  const send = (desk, text) => runDeskAction(core, desk, '/desk/chief/message', { text })
  const question = 'q'.repeat(4000)
  const answer = await send(first, question)
  assert.ok(answer.ok && answer.reply)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].path, '/api/chief/ask')
  assert.equal(posts[0].body.question, question)
  assert.match(posts[0].body.requestId, /^[a-f0-9-]{36}$/)
  assert.deepEqual(Object.keys(posts[0].body).sort(), ['mainConversation', 'question', 'requestId'])
  assert.equal(posts[0].body.mainConversation, true)
  assert.notEqual(first.me.profile.name, 'unscoped')
  const next = await load()
  assert.deepEqual(next.workspace.chief.messages.map(row => row.text), [question, answer.reply])
  await assert.rejects(send(next, question + 'x'))
  assert.equal(posts.length, 1)
  const privatePost = (path, body) => {
    assert.equal(path, '/core/chief/ask')
    return core.post('/api/chief/ask', body)
  }
  await askPrivately(privatePost, 'private whisper')
  const session = {
    id: 'room', owner: first.meta.owner, streams: ['room'], level: 'ask', canDeliver: true,
    delivery: { id: 'card', state: 'draft', text: 'synthetic draft', version: 1, level: 'ask' },
    replyRevision: 'before', messages: [{ id: 'current' }],
  }
  const ctx = {
    apiPost: privatePost, apiGet: async () => ({ session, ...session }),
    state: { room: { ...session, session } }, ui: { data: next, route: 'view:room' },
  }
  const rewrite = () => reviseDelivery(ctx, session, { text: session.delivery.text, instruction: 'revise' })
  assert.ok(await rewrite())
  ctx.apiGet = async () => ({ session, ...session, replyRevision: 'after' })
  await assert.rejects(rewrite())
  assert.equal(posts.length, 4)
  for (const { body } of posts.slice(1)) {
    assert.ok(Object.keys(body).every(key => ['question', 'requestId', 'stream'].includes(key)))
    assert.match(body.requestId, /^[a-f0-9-]{36}$/)
  }
  assert.equal(new Set(posts.map(p => p.body.requestId)).size, posts.length)
  const remote = await loadBootstrap(core, { mode: 'remote' })
  assert.deepEqual(remote.workspace.chief.messages, next.workspace.chief.messages)
  const requestId = crypto.randomUUID()
  await api('chief/ask', 'POST', { question: 'another client', requestId, mainConversation: true })
  const latest = await load()
  assert.equal(latest.workspace.chief.messages.length, 4)
  assert.equal(latest.workspace.chief.messages[2].id, requestId + ':user')
  assert.equal(storage.size, 1)
  console.log('PASS 4000, overflow, paired readback, main/private separation, changed draft rejection')

  const room = next.workspace.sessions.find(s => s.kind === 'superagent')
  const pair = next.workspace.chief.messages
  const get = async (messages, session = room) => chiefMessages({ get: async () => ({ session, messages }) }, room)
  assert.equal(await get(pair, { ...room, owner: 'other' }), null)
  assert.equal(await get([pair[0]]), null)
  assert.equal(await get([pair[0], { ...pair[1], stream: 'other' }]), null)
  assert.deepEqual(await get([...pair, ...pair]), pair)
  const labels = { reference: 'citation', verificationBadge: 'verified', slowSourceLabel: 'slow' }
  assert.deepEqual((await get([pair[0], { ...pair[1], ...labels }]))[1], { ...pair[1], ...labels })
  for (const result of [{ stoppedReason: 'timeout' }, { blockedReason: 'blocked' }, { requestId: 'wrong' }, { answer: '' }]) {
    const post = async () => ({ stoppedReason: 'completed', answer: 'partial', ...result })
    await assert.rejects(sendWith(post))
    await assert.rejects(askPrivately(post, 'private'))
  }
  function sendWith(post) {
    return runDeskAction({ post }, next, '/desk/chief/message', { text: 'synthetic' })
  }
  await assert.rejects(sendWith(async () => { throw Error('sensitive') }), e => !e.message.includes('sensitive'))
  const failed = await loadBootstrap({ ...core, get: async path => {
    if (path.startsWith('/api/sessions/')) throw Error('sensitive')
    return core.get(path)
  } }, { mode: 'local' })
  assert.equal(failed.workspace.chief.messages, null)
  assert.equal(failed.can.chief, false)
  assert.equal(failed.episodes.length, next.episodes.length)
  console.log('PASS read failures, incomplete and stale replies, duplicates, metadata')

  const write = (path, body) => runDeskAction(core, first, path, body)
  const task = first.episodes.find(ep => ep.status === 'pending' && ep.draftVersion)
  assert.ok(task)
  const draft = { episodeId: task.id, draftVersion: task.draftVersion, text: 'scoped' }
  await write('/desk/draft', draft)
  assert.equal((await load()).episodes.find(item => item.id === task.id)?.customDraft, draft.text)
  await write('/desk/me/identity', { name: 'local' })
  await write('/desk/runtimes/reorder', { hostId: 'host', ids: ['a'] })
  await write('/desk/runtimes/collapse', { collapsed: true })
  assert.equal((await load()).meta.dockCollapsed, true)
  const state = localState(first.meta.owner, 'local')
  state.setRead('edition', true)
  assert.deepEqual(state.read().drafts[task.id], { version: draft.draftVersion, text: draft.text })
  assert.equal((await load()).me.profile.name, 'local')
  assert.deepEqual(state.read().dock.order.host, ['a'])
  for (const other of [localState('other', 'local'), localState(null, 'local'), localState(first.meta.owner, 'remote')]) {
    assert.notEqual(other.read().profile.name, 'local')
    assert.deepEqual(other.read().drafts, {})
    assert.deepEqual(other.read().dock.order, {})
    assert.deepEqual(other.read().readIssues, {})
  }
  assert.equal(state.read().readIssues.edition, true)
  assert.equal(storage.size, 2)
  console.log('PASS owner-scoped profile, read state, dock and drafts without legacy fallback')
})
