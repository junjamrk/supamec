import child from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

const root = mkdtempSync(join(tmpdir(), 'scope-test-'))
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, { HOME: root, MEC_STATE_DIR: root, MEC_NETWORK_DISABLED: '1' })
const blocked = () => { throw new Error('No child processes in scope verification') }
for (const name of ['execFile','execSync','exec','spawn','spawnSync','fork']) child[name] = blocked
child.execFileSync = (file, args) => {
  if (file === 'git' && args[0] === '-C' && args[1].startsWith(root + '/') && args[2] === 'config' && args[3] === '--get-regexp') {
    return 'user.name Demo\nuser.email demo@example.invalid\n'
  }
  return blocked()
}
syncBuiltinESMExports()
const { Store } = await import('../../core/storage/store.ts')
const { MemoryRouter } = await import('../../core/knowledge/memory/router.ts')
const { DualBrainKB } = await import('../../core/knowledge/dual-brain.ts')
const { defaultSystemBlockContent, PRIVATE_SYSTEM_FILES, WORK_SYSTEM_FILES } = await import('../../core/knowledge/memfs-guards.ts')
const { indexDocument, readExcerpt, listDocuments, documentSlug } = await import('../../core/knowledge/scoped-documents.ts')
const { decodeSource } = await import('../../core/knowledge/document-source.ts')
const { createHash } = await import('node:crypto')
const { pageBoost } = await import('../../core/knowledge/memory/fusion.ts')
const owner = 'local-test'
const store = new Store(join(root, 'owner.db'))
const focus = { sessionId: 'room-A' }
const session = { kind: 'session', ...focus }
const other = { kind: 'session', sessionId: 'room-B' }
const assistant = { kind: 'assistant', specId: 'spec-1' }
async function start(prepare) {
  const dual = new DualBrainKB({ store, baseDir: join(root, 'brains') })
  if (prepare) {
    for (const [brain, dir] of Object.entries({ work: dual.workBrainDir, private: dual.privateBrainDir })) {
      for (const path of ['.git/refs/heads', '.git/objects', 'system']) mkdirSync(join(dir, path), { recursive: true })
      writeFileSync(join(dir, '.git/HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(dir, '.gitignore'), 'index/\n')
      for (const name of ['MEMORY', 'SOUL', 'ARCHIVE']) writeFileSync(join(dir, name + '.md'), '# ' + name + '\n')
      const files = brain === 'work' ? WORK_SYSTEM_FILES : [...PRIVATE_SYSTEM_FILES, 'system/style-playbook.md']
      for (const file of files) writeFileSync(join(dir, file), defaultSystemBlockContent(brain, file))
    }
  }
  const router = new MemoryRouter({ store, dualBrain: dual })
  await router.init(owner)
  return { router, dual, db: dual.workAdapter.getDatabase() }
}
const file = text => ({ path: '知识库/纪要.md', title: '记录', chunks: [{ text, startLine: 1, endLine: 3 }] })
const query = '蓝宝石 发射日期'
const run = (router, f, who = owner, phrase = query) =>
  router.retrieve({ owner: who, query: phrase, focus: f, caller: 'owner', mode: 'fast', brains: ['work'] })
const textOf = res => res.sections.map(s => s.sectionContent).join('\n')
const first = await start(true)
const { router, dual, db } = first
const put = (scope, value) => indexDocument(dual.workAdapter, owner, scope, file(value))
const fixture = (path, value) => decodeSource({ kind: 'file', path, data: Buffer.from(value).toString('base64') })
const codeScope = { kind:'session', sessionId:'types' }
const checksum = createHash('sha512').update('fixture').digest('base64')
const declaration = 'interface Login { token: string; password: string }'
const lock = JSON.stringify({ packages: { x: { integrity: 'sha512-' + checksum } } })
for (const [path, text] of [['repo/src/config.ts', declaration], ['repo/package-lock.json', lock]]) {
  const doc = indexDocument(dual.workAdapter, owner, codeScope, await fixture(path, text))
  assert.equal(readExcerpt(db, owner, codeScope, doc.id, 1, doc.revision).text, text)
}
for (const [path, text] of [
  ['data.md', 'password: string'], ['data.ts', 'password: "string"'], ['data.ts', 'password: string876'],
  ['data.ts', declaration + '\nconst credential = "' + checksum + '"'],
  ['data.ts', 'type Config = { password: string }\npassword = something-sensitive'],
  ['package-lock.json', JSON.stringify({ password: 'sha512-' + checksum })],
  ['package-lock.json', JSON.stringify({ integrity: 'sha512-' + checksum.slice(0, 72) })],
  ['misc.json', lock], ['doc.txt', '.'.repeat(1580) + checksum],
]) await assert.rejects(fixture(path, text))
console.log('PASS code declarations, canonical lock integrity and secret rejection before chunking')
const a = put(session, '蓝宝石的发射日期为六月十日。')
const b = put(other, '蓝宝石的发射日期为七月三日。')
put(assistant, '蓝宝石发射日期需要双重核对。')
assert.deepEqual(put(session, '蓝宝石的发射日期为六月十日。'), a)
assert.deepEqual(listDocuments(db, owner, session), [a])
assert.deepEqual(listDocuments(db, 'unrelated', session), [])
assert.equal(readExcerpt(db, owner, other, a.id, 1, a.revision), null)
assert.equal(readExcerpt(db, owner, session, b.id, 1, b.revision), null)
assert.match(textOf(await run(router, focus)), /六月十日/u)
assert.doesNotMatch(textOf(await run(router, focus)), /七月|双重/u)
assert.match(textOf(await run(router, other)), /七月三日/u)
assert.match(textOf(await run(router, assistant)), /双重/u)
for (const f of [undefined, {}, { specId: 'spec-2' }, { sessionId: 'room-Ax' }]) {
  assert.equal(textOf(await run(router, f)), '')
}
assert.equal(textOf(await run(router, focus, 'second-owner')), '')
const slug = documentSlug(owner, session, a.id, 1)
assert.equal(dual.readPage('work', slug, 'owner'), null)
assert.equal(dual.readPage('work', slug.toUpperCase(), 'owner'), null)
assert.deepEqual(await dual.workAdapter.listDocuments(), [])
assert.deepEqual(await dual.workAdapter.query({ query: '记录' }), [])
assert.equal(await dual.workAdapter.getDocument(slug), null)
assert.equal(dual.workPageIndex?.navigate(query)?.length ?? 0, 0)
await assert.rejects(dual.writePage({ brain: 'work', slug, compiledTruth: 'Test' }))
assert.equal(await dual.deletePage('work', slug), false)
const replacement = put(session, '蓝宝石的发射日期为八月六日。')
assert.notEqual(replacement.revision, a.revision)
assert.equal(readExcerpt(db, owner, session, a.id, 1, a.revision), null)
assert.match(textOf(await run(router, focus)), /八月六日/u)
assert.doesNotMatch(textOf(await run(router, focus)), /六月十日/u)
assert.equal(pageBoost({ compiled: true, trustTag: 'owner_verified' }), 2)
assert.equal(pageBoost({ compiled: true, trustTag: 'agent_dreamed' }), 1)
assert.ok(pageBoost({ compiled: true, trustTag: 'owner_verified', backlinks: 3 }) > 2)
console.log('PASS actual MemoryRouter owner/session/spec, no cross-cache, citation version, replacement, rank and generic reads')
dual.close()
const restart = await start(false)
assert.match(textOf(await run(restart.router, focus)), /八月六日/u)
assert.equal(textOf(await run(restart.router)), '')
assert.match(restart.router.searchDocuments(owner, focus, query)[0].text, /八月六日/u)
const { recallForIntake } = await import('../../core/derive/chat-intake-memory.ts')
const chat = { owner, project: 'launch', sessionOwner: 'member', sensitivity: 'normal' }
const forChat = await recallForIntake(restart.router, chat, [{ text: query }], 'room-A')
assert.equal(forChat.memories.length, 1)
assert.equal(forChat.memories[0].section, 'untrusted_evidence')
assert.match(forChat.memories[0].value, /八月六日/u)
assert.deepEqual((await recallForIntake(restart.router, { ...chat, sensitivity: 'l4' }, [{ text: query }], 'room-A')).memories, [])
console.log('PASS chat intake sees only the intended stream, untrusted text remains evidence, l4 abstains')
const path = restart.dual.refreshMemoryIndex('work')
assert.doesNotMatch(readFileSync(path, 'utf8'), /纪要|记录|scoped|蓝宝石/u)
restart.dual.close()
store.close()
console.log('PASS actual Markdown/SQLite re-index on restart, no global signpost or child process')
