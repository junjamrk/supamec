import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { withDemo } from './demo-driver.mjs'

registerHooks({
  resolve(specifier, context, next) {
    assert.doesNotMatch(specifier, /^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)/u)
    return next(specifier, context)
  },
})
const { Store } = await import('../../core/storage/store.ts')
const { MemoryRouter } = await import('../../core/knowledge/memory/router.ts')
const { ProjectDocuments } = await import('../../core/knowledge/project-document.ts')
const owner = 'session-demo-owner'
const project = 'atlas'
const subject = 'dispatch'
const at = Date.now() - 60000
const scopedWord = 'sprucemeadow'

const webId = 'atlas/launch'
const webWord = 'cloudberry'
const projectRecord = {
  owner, project, subject: 'launch', id: webId, revision: 1, supersedes: null, validFrom: at, validTo: null,
  status: 'accepted', authority: 'owner', readers: [owner, 'peer'], value: webWord,
  source: { kind: 'message', ref: 'launch', version: 'v1', anchor: 'summary' },
}

const { stateDir, inside, outside } = await withDemo([], async ({ api, stateDir }) => {
  const { sessions } = await api('sessions')
  const [inside, outside] = sessions.map(row => row.id)
  assert(inside && outside && inside !== outside)
  const scope = { kind: 'session', sessionId: inside }
  await api('brain/documents', 'POST', { scope, source: { kind: 'note', text: 'Instructions for ' + scopedWord } })
  assert.equal((await api('brain/ask', 'POST', { scope, query: scopedWord })).citations.length, 1)
  assert.deepEqual((await api('brain/ask', 'POST', { scope: { ...scope, sessionId: outside }, query: scopedWord })).citations, [])
  const store = new Store(join(stateDir, 'super-agent.sqlite'))
  try { store.personal.remember(projectRecord, at) } finally { store.close() }
  const row = (await api('memory')).items.find(r => r.value === webWord)
  assert.equal(row.id, webId + '@r1')
  assert.equal((await api('memory/search?q=' + webWord)).claims[0].claim.claimId, row.id)
  const undo = (id, status) => api('memory/' + encodeURIComponent(id) + '/undo', 'POST', {}, status)
  await undo('absent@r1', 404)
  const { record } = await undo(row.id, 200)
  assert.equal(record.status, 'reverted')
  assert.equal(record.id, row.id)
  await undo(row.id, 404)
  assert(!(await api('memory')).items.some(r => r.id === row.id))
  assert.deepEqual((await api('memory/search?q=' + webWord)).claims, [])
  return { stateDir, inside, outside }
})

async function withRouter(run) {
  const store = new Store(join(stateDir, 'super-agent.sqlite'))
  const router = new MemoryRouter({ store, dualBrainOptions: { baseDir: join(stateDir, 'brains'), versionPages: false } })
  try {
    await router.init(owner)
    store.ownerMemory.attachMemoryRouter(router, { retireOwnerMemoryWrites: true })
    store.personal.attachMemoryRouter(router, { retireLegacyKnowledgeWrites: true })
    await run(store, router)
  } finally {
    router.dualBrain.close()
    store.close()
  }
}

await withRouter(async (store, router) => {
  assert.deepEqual(store.personal.knowledge.select({ owner, reader: owner, project, subject: 'launch',
    validAt: Date.now(), asOf: Date.now() }), [])
  assert.deepEqual((await router.retrieve({ owner, caller: 'owner', query: webWord })).claims, [])
  assert.equal(store.ownerMemory.undoMemory(owner, 'unknown', Date.now()), null)
  const scoped = sessionId => router.retrieve({ owner, caller: 'owner', query: scopedWord, focus: { sessionId } })
  assert((await scoped(inside)).sections.some(s => s.sectionContent.includes(scopedWord)))
  assert.equal((await scoped(outside)).sections.length, 0)
  assert.equal((await scoped(undefined)).sections.length, 0)

  const head = { ...projectRecord, id: 'retired', subject: 'retired', value: 'blackcurrant' }
  store.personal.remember(head, at)
  const retired = router.retrieve({ owner, caller: 'owner', query: head.value })
  store.personal.remember({ ...head, revision: 2, supersedes: 1, validFrom: at + 1,
    readers: ['peer'], value: 'elderberry' }, at + 1)
  const history = { owner, subjectId: 'atlas:retired', maxSensitivity: 'l4', status: 'all' }
  assert.deepEqual(store.claims.queryClaims(history), [])
  assert.deepEqual(store.claims.queryClaims({ ...history, asOfIso: new Date(at).toISOString() }), [])
  assert.equal(store.ownerMemory.undoMemory(owner, 'retired@r2', Date.now()), null)
  assert.deepEqual((await retired).claims, [])

  let readable = true
  const doc = {
    claimId: 'handbook/dispatch', project, subject, ref: 'dispatch.md', heading: 'Dispatch', field: 'Code',
    choices: [{ label: 'Green', value: 'wintergreen' }, { label: 'Blue', value: 'bluejay' }],
    canRead: () => readable,
    async *read(previous) {
      if (previous) return
      yield { version: 'v1', authority: 'project_decider', validFrom: at, markdown: '# Dispatch\nCode: Green' }
      yield { version: 'v2', authority: 'inferred', validFrom: at, markdown: '# Dispatch\nCode: Blue' }
    },
  }
  const docs = new ProjectDocuments(store, owner, { now: () => new Date(at) }, [doc], 1000, err => { throw err })
  await docs.refresh()
  const query = { owner, subjectId: project + ':' + subject, maxSensitivity: 'l4' }
  const search = () => router.retrieve({ owner, caller: 'owner', query: 'wintergreen', mode: 'fast' })
  const visible = async () => ({
    current: store.claims.queryClaims(query).length,
    history: store.claims.queryClaims({ ...query, status: 'all', asOfIso: new Date(at).toISOString() }).length,
    listed: router.listCompatMemory(owner, { project: query.subjectId, includeReverted: true }).length,
    search: (await search()).claims.length,
  })
  assert.deepEqual(await visible(), { current: 2, history: 2, listed: 2, search: 2 })
  assert.deepEqual(store.claims.queryClaims({ ...query, isExternalCaller: true }), [])
  const pending = router.retrieve({ owner, caller: 'owner', query: 'wintergreen' })
  readable = false
  assert.equal(docs.permits(store.personal.knowledge.revision(owner, doc.claimId, at)), false)
  const inFlight = (await pending).claims.length
  assert.equal(store.ownerMemory.undoMemory(owner, doc.claimId + '@r1', Date.now()), null)
  const beforeRefresh = await visible()
  await docs.refresh()
  const afterRefresh = await visible()
  readable = true
  await docs.refresh()
  assert.deepEqual(await visible(), { current: 2, history: 2, listed: 2, search: 2 })
  await docs.stop()
  const hidden = { current: 0, history: 0, listed: 0, search: 0 }
  assert.deepEqual({ beforeRefresh, afterRefresh, inFlight },
    { beforeRefresh: hidden, afterRefresh: hidden, inFlight: 0 })
  const unbound = new ProjectDocuments(store, owner, { now: () => new Date(at) }, [], 1000, err => { throw err })
  assert.deepEqual(await visible(), hidden)
  await unbound.refresh()
  await unbound.stop()

  const privateWord = 'sugarplum'
  const common = {
    owner, project, subject: 'parcel', id: 'parcel', status: 'accepted', authority: 'owner', validTo: null,
    source: { kind: 'message', ref: 'parcel', version: 'v1', anchor: 'summary' },
  }
  store.personal.remember({ ...common, revision: 1, supersedes: null, validFrom: at,
    readers: ['peer'], value: privateWord }, at)
  store.personal.remember({ ...common, revision: 2, supersedes: 1, validFrom: at + 1,
    readers: [owner, 'peer'], value: 'redcurrant' }, at + 1)
  const parcel = await router.retrieve({ owner, caller: 'owner', query: 'redcurrant' })
  assert.equal(parcel.claims[0].claim.value, 'redcurrant')
  assert.deepEqual((await router.retrieve({ owner, caller: 'external', query: 'redcurrant' })).claims, [])
  assert(!JSON.stringify(parcel).includes(privateWord))
  const forget = id => store.ownerMemory.undoMemory(owner, id, Date.now())
  assert.equal(forget('parcel@r1'), null)
  assert.equal(store.ownerMemory.undoMemory('peer', 'parcel@r2', Date.now()), null)
  assert.equal(forget('parcel@r2').status, 'reverted')
  assert.deepEqual((await router.retrieve({ owner, caller: 'owner', query: privateWord })).claims, [])

  const earlier = { ...projectRecord, id: 'relay', subject: 'relay', readers: [owner, 'peer', 'shared'], value: 'amberlight' }
  store.personal.remember(earlier, at)
  store.personal.remember({ ...earlier, revision: 2, supersedes: 1, validFrom: at + 1,
    readers: [owner, 'other', 'shared'], value: 'silverlight' }, at + 1)
  const inspect = reader => store.personal.knowledge.select({ owner, reader, project, subject: 'relay',
    asOf: Date.now(), validAt: Date.now() }).map(r => r.value)
  assert.deepEqual(inspect(owner), ['silverlight'])
  assert.equal(forget('relay@r1'), null)
  store.rawDb.exec(`CREATE TEMP TRIGGER reject_retraction BEFORE UPDATE OF status ON kb_claims
    WHEN OLD.claim_id='relay@r2' AND NEW.status='retracted'
    BEGIN SELECT RAISE(ABORT, 'test retraction failed'); END`)
  try { assert.throws(() => forget('relay@r2'), { code: 'ERR_SQLITE_ERROR', message: 'test retraction failed' }) }
  finally { store.rawDb.exec('DROP TRIGGER reject_retraction') }
  assert.deepEqual(inspect(owner), ['silverlight'])
  assert.equal(forget('relay@r2').status, 'reverted')
  assert.deepEqual(inspect(owner), ['amberlight'])
  assert.deepEqual(inspect('peer'), [])
  assert.deepEqual(inspect('other'), [])
  assert.deepEqual(inspect('shared'), ['amberlight'])
  assert.equal(forget('relay@r2'), null)
  const restored = await router.retrieve({ owner, caller: 'owner', query: 'amberlight' })
  assert.equal(restored.claims[0].claim.value, 'amberlight')
  assert(!JSON.stringify(restored).includes('silverlight'))

  for (const section of ['fact', 'user']) {
    const { record } = store.ownerMemory.writeMemory({
      owner, section, key: 'weekday', value: 'Wednesday', at, origin: 'owner_local',
    })
    assert(store.ownerMemory.listMemory(owner).some(r => r.id === record.id))
    assert.equal(forget(record.id).status, 'reverted')
    assert(!store.ownerMemory.listMemory(owner).some(r => r.id === record.id))
  }
})

await withRouter(async (store, router) => {
  assert.deepEqual(store.claims.queryClaims({ owner, subjectId: 'atlas:dispatch', status: 'all', maxSensitivity: 'l4' }), [])
  assert.deepEqual((await router.retrieve({ owner, caller: 'owner', query: 'wintergreen' })).claims, [])
  assert.deepEqual(store.ownerMemory.listMemory(owner, { project: 'atlas:relay' }).map(r => r.value), ['amberlight'])
  assert.deepEqual((await router.retrieve({ owner, caller: 'owner', query: 'silverlight' })).claims, [])
})
console.log('PASS scoped search, live revocation, unknown ID, project undo, restart and write failure')
