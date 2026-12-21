import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const home = mkdtempSync(join(tmpdir(), 'scope-guard-'))
process.env = { HOME: home, TMPDIR: home, MEC_NETWORK_DISABLED: '1' }
try {
  const { DualBrainKB } = await import('../../core/knowledge/dual-brain.ts')
  const { decodeSource } = await import('../../core/knowledge/document-source.ts')
  const { detectL4OrSecretLeak, MemfsPreCommitError } = await import('../../core/knowledge/memfs-guards.ts')
  const { scopeKey } = await import('../../core/knowledge/scope.ts')
  const { documentSlug, indexDocument, readExcerpt } = await import('../../core/knowledge/scoped-documents.ts')
  const { EvolutionService } = await import('../../core/knowledge/evolution/service.ts')
  const { scanWorkBrainForL4Leaks } = await import('../../core/tools/eval/v3-guards.ts')
  const { sessionId } = await import('../../core/sessions/model.ts')
  const dualBrain = new DualBrainKB({ baseDir: home, versionPages: false })
  const db = new DatabaseSync(':memory:')
  try {
    const owner = 'fixture'
    const scope = { kind: 'session', sessionId: sessionId({ scenario: 'local', kind: 'worktree', key: ['fixture'] }) }
    const index = dualBrain.workAdapter
    const evolution = new EvolutionService({ db, dualBrain, owner })
    const check = (ruleText = 'Use short headings in reports.') => evolution.runZeroRegressionCheck({
      owner, scopeKey: 'work', sourceKind: 'style_rule', ruleText, payload: {}, nowMs: Date.now(),
    })
    const decode = (path, text) => decodeSource({ kind: 'file', path, data: Buffer.from(text).toString('base64') })
    assert.equal((await check()).passed, true)
    const declaration = 'interface Login { password: string }'
    assert.equal(detectL4OrSecretLeak(declaration).leaked, true)
    assert.equal((await check(declaration)).passed, false)
    const doc = await decode('src/login.ts', declaration)
    const ref = indexDocument(index, owner, scope, doc)
    const rel = documentSlug(owner, scope, ref.id, 1) + '.md'
    const file = join(index.repoDir, rel)
    const raw = readFileSync(file, 'utf8')
    assert.ok(raw.includes(declaration))
    assert.equal(readExcerpt(index.getDatabase(), owner, scope, ref.id, 1, ref.revision)?.text, declaration)
    console.log('Type declaration preserved in Markdown and SQLite')
    const result = await check()
    console.log(result.reason)
    assert.equal(result.passed, true)
    indexDocument(index, owner, scope, await decode('src/notes.md', 'Fixture notes'))
    const digest = createHash('sha512').update('fixture').digest('base64')
    const lock = JSON.stringify({ integrity: 'sha512-' + digest })
    indexDocument(index, owner, scope, await decode('package-lock.json', lock))
    const multi = await decode('src/login.d.ts', '// fixture\n'.repeat(180) +
      'interface Form {\n  readonly password: string\n  // Another field\n  count: number\n}')
    assert.ok(multi.chunks.length > 1)
    indexDocument(index, owner, scope, multi)
    const download = async () => ({ bytes: Buffer.from(declaration), mediaType: 'text/plain' })
    const link = await decodeSource({ kind: 'url', url: 'https://example.invalid/src/login.ts' }, download)
    indexDocument(index, owner, scope, link)
    indexDocument(index, owner, { kind: 'assistant', specId: 'fixture' }, await decodeSource({ kind: 'note', text: 'Fixture note' }))
    assert.deepEqual(scanWorkBrainForL4Leaks(index.repoDir), [])
    assert.equal((await check()).passed, true)

    const assignment = 'const form = { password: "fixture-only" }'
    const typedValue = 'const password: string = "fixture-only"'
    const initializedField = 'class Login { password: string\n  = "fixture-only" }'
    const commentedField = 'class Login { password: string\n  // fixture\r\n  /* default */ = "fixture-only" }'
    const token = 'const form = { api_key: "fixture-only" }'
    const entropy = scope.sessionId.split(':').at(-1)
    for (const [path, text] of [
      ['src/login.ts', declaration + '\n' + assignment], ['src/login.ts', token],
      ['src/login.ts', typedValue], ['src/login.ts', 'const form = { password: "string" }'],
      ['src/login.ts', initializedField], ['src/login.ts', commentedField],
      ['src/login.ts', 'sensitivity: l4'], ['src/login.ts', 'private-brain'],
      ['src/login.ts', entropy], ['src/login.md', declaration], ['data.json', lock],
    ]) await assert.rejects(decode(path, text), { code: 'secret' })
    await assert.rejects(decode('credentials.ts', declaration), { code: 'unsafe_path' })
    await assert.rejects(decodeSource({ kind: 'url', url: 'https://example.invalid/credentials.ts' }, download), { code: 'unsafe_path' })
    const marked = sessionId({ scenario: 'private-brain', kind: 'worktree', key: ['fixture'] })
    assert.throws(() => indexDocument(index, owner, { kind: 'session', sessionId: marked }, doc), MemfsPreCommitError)
    assert.throws(() => indexDocument(index, owner, { kind: 'assistant', specId: entropy }, doc), MemfsPreCommitError)
    console.log('Import rejected unsafe sources and the global rule guard stayed strict')

    async function blocked(path, markdown, reason) {
      const target = join(index.repoDir, path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, markdown)
      try {
        const leaks = scanWorkBrainForL4Leaks(index.repoDir)
        assert.equal(leaks.length, 1)
        assert.ok(leaks[0].startsWith(path + ': '))
        assert.match(leaks[0], reason)
        const rejected = await check()
        assert.equal(rejected.passed, false)
        assert.ok(rejected.reason.includes(leaks[0]))
      } finally {
        if (target === file) writeFileSync(file, raw)
        else rmSync(target)
      }
    }
    await blocked(rel, raw.replace(declaration, assignment), /credential|assignment/iu)
    await blocked(rel, raw.replace(declaration, typedValue), /Explicit password/u)
    for (const field of [initializedField, commentedField]) {
      const page = raw.replace(declaration, field).replace('end_line: 1', 'end_line: ' + field.split('\n').length)
      await blocked(rel, page, /Explicit password/u)
    }
    await blocked(rel, raw.replace(declaration, token), /credential/iu)
    await blocked(rel, raw.replace(declaration, entropy), /high-entropy/u)
    await blocked(rel, raw.replace(declaration, 'private-brain'), /private-brain/u)
    await blocked(rel, raw.replace(declaration, 'sensitivity: l4'), /L4/u)
    await blocked(rel, raw.replace(declaration, 'safe').replace('sensitivity: normal', 'sensitivity: l4'), /L4/u)
    await blocked(rel, '---\nsensitivity: "l4"\n---\nFixture', /sensitivity=l4/u)
    await blocked(rel, raw.replace('title: login.ts', 'title: ' + token), /credential/iu)
    await blocked(rel, raw.replaceAll('login.ts', entropy).replace('src/' + entropy, 'src/login.ts'), /high-entropy/u)
    await blocked(rel, raw + token, /credential/iu)
    const unsafe = scopeKey('credentials.ts')
    await blocked(rel.replace(ref.id, unsafe), raw.replaceAll(ref.id, unsafe)
      .replace('src/login.ts', 'credentials.ts').replace(declaration, 'export const count = 1'), /path/iu)
    const strict = /Explicit password/u
    await blocked('ordinary.md', raw, strict)
    await blocked('scoped/forged.md', raw, strict)
    if (sep === '/') await blocked(rel.replaceAll('/', '\\'), raw, strict)
    await blocked(rel, raw.replace('src/login.ts', 'src/other.ts'), strict)
    await blocked(rel, raw.replace('topic: ' + scope.sessionId, 'topic: "  "'), strict)
    await blocked(rel, raw.replaceAll(scope.sessionId, 'local:worktree:other'), strict)
    await blocked(rel, raw.replace('part: 1', 'part: 2'), strict)
    await blocked(rel, raw.replace('end_line: 1', 'end_line: 2'), strict)
    await blocked(rel, raw.replace('scope: session', 'scope: assistant'), strict)
    await blocked(rel, raw.replace('trust_tag: third_party_untrusted', 'trust_tag: owner_verified'), strict)
    await blocked(rel, raw.replace('slug: scoped/', 'slug: ../'), strict)
    await blocked(rel, raw + 'extra line', strict)
    assert.equal((await check()).passed, true)
    console.log('Integrity scan and evolution rejected altered, misplaced and sensitive pages')
  } finally {
    dualBrain.close()
    db.close()
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
