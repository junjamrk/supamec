import assert from 'node:assert/strict'
import fs, {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { SkillLoader } from '../../core/skills/loader.ts'
import { SkillConflictError, SkillPublisher } from '../../core/skills/publication.ts'

const root = mkdtempSync(join(tmpdir(), 'skill-files-'))
const home = join(root, 'home')
const stateDir = join(root, 'state')
const repo = join(root, 'repo')
const other = join(root, 'other')
const builtinPlaybooksDir = join(root, 'builtins')
const userSkillsDir = join(stateDir, 'skills')
const options = { home, stateDir, userSkillsDir, builtinPlaybooksDir, workspaceDir: repo }
const read = path => readFileSync(path, 'utf8')
const markdown = (name, text) => `---\nname: ${name}\ndescription: ${text}\nallowed-tools: Read Write(file a)\n---\n${text}\n`

function file(path, body) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
  return path
}

function skill(dir, name, text = name) {
  return file(join(dir, 'SKILL.md'), markdown(name, text))
}

function setup(id) {
  const home = join(root, id, 'home')
  const stateDir = join(root, id, 'state')
  const shared = join(home, '.agents/skills')
  const cli = join(home, '.claude/skills')
  mkdirSync(home, { recursive: true })
  const publisher = new SkillPublisher({ home, stateDir })
  return { home, stateDir, shared, cli, publisher }
}

function learned(name, revision) {
  return { name, revision, source: 'learned', markdown: markdown(name, 'instructions ' + revision) }
}

function checkPublication() {
  const { home, stateDir, shared, cli, publisher } = setup('publication')
  const first = learned('helper', 'one')
  const second = learned('helper', 'two')
  const unrelated = skill(join(shared, 'unrelated'), 'unrelated')
  const one = publisher.publish(first)
  assert.equal(one.path, join(shared, 'helper/SKILL.md'))
  assert.equal(one.revision, 'one')
  assert.equal(read(one.path), first.markdown)
  assert.ok(!existsSync(dirname(cli)))
  mkdirSync(dirname(cli))
  mkdirSync(join(home, '.codex/skills'), { recursive: true })
  mkdirSync(join(home, '.cursor/skills'), { recursive: true })
  const link = join(cli, first.name)
  assert.deepEqual(publisher.publish(first), one)
  assert.ok(lstatSync(link).isSymbolicLink())
  assert.equal(realpathSync(link), realpathSync(dirname(one.path)))
  assert.equal(read(join(home, '.cursor/skills/helper/SKILL.md')), first.markdown)
  assert.ok(!existsSync(join(home, '.codex/skills/helper')))
  assert.throws(() => publisher.publish({ ...first, markdown: second.markdown }))
  assert.throws(() => publisher.publish({ ...second, source: 'builtin' }), SkillConflictError)
  assert.equal(read(one.path), first.markdown)
  const loader = new SkillLoader({ home, stateDir })
  assert.equal(loader.readSkill('helper').source, 'learned')
  assert.equal(loader.readSkill('helper').revision, 'one')
  file(join(link, 'SKILL.md'), 'human edit')
  file(join(link, 'notes/detail.md'), 'human note')
  publisher.publish(first)
  assert.equal(read(one.path), 'human edit')
  const two = publisher.publish(second)
  assert.equal(two.backups.length, 1)
  assert.equal(read(join(two.backups[0], 'SKILL.md')), 'human edit')
  assert.equal(read(join(two.backups[0], 'notes/detail.md')), 'human note')
  assert.equal(read(join(link, 'SKILL.md')), second.markdown)
  assert.throws(() => publisher.rollback('helper', first.revision), SkillConflictError)
  assert.equal(read(one.path), second.markdown)
  const restart = new SkillPublisher({ home, stateDir })
  file(join(link, 'extra'), 'edited before rollback')
  const rolled = restart.rollback('helper', 'two')
  assert.equal(rolled.revision, 'one')
  assert.equal(read(join(rolled.backups[0], 'extra')), 'edited before rollback')
  assert.equal(read(join(link, 'SKILL.md')), first.markdown)
  loader.reload()
  assert.equal(loader.readSkill('helper').revision, 'one')
  file(one.path, 'edited before removal')
  const last = restart.rollback('helper', 'one')
  assert.equal(last.revision, null)
  assert.equal(read(join(last.backups[0], 'SKILL.md')), 'edited before removal')
  assert.equal(read(join(two.backups[0], 'SKILL.md')), 'human edit')
  assert.equal(lstatSync(link, { throwIfNoEntry: false }), undefined)
  assert.ok(!existsSync(dirname(one.path)))
  loader.reload()
  assert.equal(loader.readSkill('helper'), null)
  assert.throws(() => restart.publish({ ...first, markdown: second.markdown }))
  assert.equal(read(unrelated), markdown('unrelated', 'unrelated'))
  loader.close()
  console.log('skill files: immutable versions, CLI links, managed provenance, edit backups and rollback passed')
}

function checkBuiltins() {
  const { home, stateDir, shared, cli, publisher } = setup('builtin')
  const builtinPlaybooksDir = join(root, 'builtin-package')
  const dir = join(builtinPlaybooksDir, 'manual')
  const doc = skill(dir, 'handbook')
  const script = file(join(dir, 'scripts/check'), '#!/bin/sh\n')
  chmodSync(script, 0o755)
  file(join(dir, 'references/detail.md'), 'details')
  file(join(dir, 'assets/blob'), Buffer.from([0, 255]))
  skill(join(builtinPlaybooksDir, 'personal'), 'personal')
  const original = skill(join(cli, 'personal'), 'personal', 'local')
  const loader = new SkillLoader({ home, stateDir, builtinPlaybooksDir })
  const published = loader.publishBuiltins(publisher)
  assert.equal(published.length, 1)
  const [{ path, revision }] = published
  assert.equal(read(path), read(doc))
  assert.equal(loader.readSkill('handbook').path, path)
  assert.equal(loader.readSkill('handbook').source, 'builtin')
  assert.equal(loader.readSkill('handbook').revision, revision)
  assert.equal(loader.readSkill('handbook').scripts[0].executable, true)
  assert.equal(loader.readSkillReference('handbook', 'references/detail.md').content, 'details')
  assert.deepEqual(readFileSync(join(cli, 'handbook/assets/blob')), Buffer.from([0, 255]))
  assert.ok(!existsSync(join(shared, 'personal')))
  assert.equal(read(original), markdown('personal', 'local'))
  assert.equal(loader.readSkill('personal').source, 'cli')
  file(join(dir, 'references/detail.md'), 'updated')
  const [updated] = loader.publishBuiltins(publisher)
  assert.notEqual(updated.revision, revision)
  assert.equal(loader.readSkillReference('handbook', 'references/detail.md').content, 'updated')
  publisher.rollback('handbook', updated.revision)
  assert.equal(read(join(cli, 'handbook/references/detail.md')), 'details')
  loader.close()
  console.log('skill files: builtin resources, executable modes, content revisions and CLI collisions passed')
}

function checkPackagedManual() {
  const { home, stateDir, shared, publisher } = setup('packaged')
  const loader = new SkillLoader({ home, stateDir })
  const originals = loader.listSkills().filter(skill => skill.source === 'builtin')
  assert.ok(originals.length)
  const published = loader.publishBuiltins(publisher)
  assert.equal(published.length, originals.length)
  assert.deepEqual(loader.publishBuiltins(publisher), published)
  for (const original of originals) {
    const installed = loader.readSkill(original.name)
    assert.equal(installed.path, join(shared, original.name, 'SKILL.md'))
    assert.equal(installed.content, read(original.path))
    assert.equal(installed.source, 'builtin')
    assert.equal(publisher.rollback(installed.name, installed.revision).revision, null)
  }
  loader.close()
  console.log('skill files: packaged builtin publication and idempotent replay passed')
}

function checkCorruptHistory() {
  const { stateDir, publisher } = setup('history')
  const first = learned('helper', 'first')
  const second = learned('helper', 'second')
  publisher.publish(first)
  const current = publisher.publish(second)
  const snapshot = readdirSync(stateDir, { recursive: true })
    .map(path => join(stateDir, path))
    .find(path => path.endsWith('SKILL.md') && read(path) === first.markdown)
  assert.ok(snapshot)
  file(snapshot, 'modified historical file')
  assert.throws(() => publisher.rollback('helper', 'second'))
  assert.equal(read(current.path), second.markdown)
  assert.throws(() => publisher.publish(first))
  assert.equal(read(current.path), second.markdown)
  console.log('skill files: tampered historical content rejected without changing the active version')
}

function checkCopy() {
  const { cli, publisher } = setup('copy')
  mkdirSync(cli, { recursive: true })
  const path = join(cli, 'helper/SKILL.md')
  const first = learned('helper', 'one')
  const second = learned('helper', 'two')
  const link = fs.symlinkSync
  try {
    fs.symlinkSync = () => { throw Object.assign(new Error('links unavailable'), { code: 'EPERM' }) }
    syncBuiltinESMExports()
    const one = publisher.publish(first)
    assert.ok(lstatSync(dirname(path)).isDirectory())
    assert.equal(read(path), first.markdown)
    file(path, 'copy edit')
    assert.equal(read(one.path), first.markdown)
    const two = publisher.publish(second)
    assert.equal(read(join(two.backups[0], 'SKILL.md')), 'copy edit')
    assert.equal(read(path), second.markdown)
    file(path, 'another edit')
    const rolled = publisher.rollback('helper', 'two')
    assert.equal(read(join(rolled.backups[0], 'SKILL.md')), 'another edit')
    assert.equal(read(path), first.markdown)
    publisher.rollback('helper', 'one')
    assert.ok(!existsSync(path))
  } finally {
    fs.symlinkSync = link
    syncBuiltinESMExports()
  }
  console.log('skill files: verified copy fallback and independent CLI edit retention passed')
}

function checkOwnership() {
  const { home, cli, shared, publisher } = setup('ownership')
  const same = learned('same', 'one')
  const human = skill(join(shared, 'same'), 'same', 'user')
  const alias = skill(join(home, '.codex/skills/alias'), 'borrowed', 'original')
  assert.throws(() => publisher.publish(same), SkillConflictError)
  assert.throws(() => publisher.publish(learned('borrowed', 'v1')), SkillConflictError)
  assert.ok(!existsSync(join(shared, 'borrowed')))
  assert.equal(read(human), markdown('same', 'user'))
  assert.equal(read(alias), markdown('borrowed', 'original'))
  mkdirSync(cli, { recursive: true })
  const old = publisher.publish(learned('replace', 'one'))
  renameSync(dirname(old.path), join(shared, 'old'))
  file(old.path, 'personal project')
  assert.throws(() => publisher.publish(learned('replace', 'two')), SkillConflictError)
  assert.throws(() => publisher.rollback('replace', 'one'), SkillConflictError)
  assert.equal(read(old.path), 'personal project')
  const canonical = publisher.publish(learned('remote', 'one'))
  const link = join(cli, 'remote')
  renameSync(link, join(cli, 'original-link'))
  symlinkSync(dirname(human), link)
  assert.throws(() => publisher.publish(learned('remote', 'two')), SkillConflictError)
  assert.throws(() => publisher.rollback('remote', 'one'), SkillConflictError)
  assert.equal(read(human), markdown('same', 'user'))
  assert.equal(read(canonical.path), learned('remote', 'one').markdown)
  console.log('skill files: existing names, alias collisions and replacement ownership passed')
}

function checkEscapes() {
  const { home, shared, publisher } = setup('escapes')
  const outside = join(root, 'external')
  const secret = skill(outside, 'secret')
  const first = learned('safe', 'v1')
  for (const unsafe of ['', '../secret', '..', '.hidden', '/absolute', 'a/b', 'a\\b', 'a\0b']) {
    assert.throws(() => publisher.publish({ ...first, name: unsafe, markdown: 'example' }))
    assert.throws(() => publisher.publish({ ...first, revision: unsafe }))
    assert.throws(() => publisher.rollback('safe', unsafe))
    assert.throws(() => publisher.rollback(unsafe, 'v1'))
  }
  assert.throws(() => publisher.publish({ ...first, markdown: markdown('wrong-name', 'alias') }))
  assert.ok(!existsSync(shared))
  symlinkSync(outside, join(home, '.agents'))
  assert.throws(() => publisher.publish(first))
  assert.ok(!existsSync(join(outside, 'skills')))
  const badState = setup('bad-state')
  symlinkSync(outside, badState.stateDir)
  assert.throws(() => badState.publisher.publish(first))
  assert.ok(!existsSync(join(outside, 'skill-publications')))
  const badCli = setup('bad-cli')
  mkdirSync(dirname(badCli.cli))
  symlinkSync(outside, badCli.cli)
  assert.throws(() => badCli.publisher.publish(first))
  assert.ok(!existsSync(join(outside, 'safe')))
  assert.ok(!existsSync(join(badCli.shared, 'safe')))
  const nested = setup('nested')
  mkdirSync(nested.cli, { recursive: true })
  const active = nested.publisher.publish(first)
  symlinkSync(outside, join(dirname(active.path), 'references'))
  assert.throws(() => nested.publisher.publish(first))
  assert.throws(() => nested.publisher.publish(learned('safe', 'v2')))
  assert.throws(() => nested.publisher.rollback('safe', 'v1'))
  assert.equal(read(active.path), first.markdown)
  assert.equal(read(join(nested.cli, 'safe/SKILL.md')), first.markdown)
  const source = join(root, 'unsafe-builtin')
  skill(source, 'builtin-with-link')
  symlinkSync(secret, join(source, 'resource'))
  const loader = new SkillLoader({ home: nested.home, stateDir: nested.stateDir, builtinPlaybooksDir: source })
  assert.throws(() => loader.publishBuiltins(nested.publisher))
  assert.ok(!existsSync(join(nested.shared, 'builtin-with-link')))
  loader.close()
  assert.equal(read(secret), markdown('secret', 'secret'))
  console.log('skill files: traversal, symlink parents, nested links and failed rollback preservation passed')
}

function checkInterrupted() {
  const { cli, shared, publisher } = setup('interrupted')
  const first = learned('helper', 'first')
  const second = learned('helper', 'second')
  const active = publisher.publish(first)
  mkdirSync(cli, { recursive: true })
  const link = fs.symlinkSync
  let copying = false
  try {
    fs.symlinkSync = () => {
      writeFileSync(active.path, 'concurrent change')
      throw Object.assign(new Error('I/O failure'), { code: 'EIO' })
    }
    syncBuiltinESMExports()
    assert.throws(() => publisher.publish(second), { code: 'EIO' })
    assert.equal(read(active.path), first.markdown)
    assert.ok(readdirSync(shared).some(name => read(join(shared, name, 'SKILL.md')) === 'concurrent change'))
    assert.throws(() => publisher.rollback('helper', 'second'), SkillConflictError)

    const write = fs.writeFileSync
    fs.symlinkSync = () => {
      copying = true
      throw Object.assign(new Error('links unavailable'), { code: 'EPERM' })
    }
    fs.writeFileSync = (path, data, ...args) =>
      write(path, copying && data.toString() === second.markdown ? 'corrupt copy' : data, ...args)
    syncBuiltinESMExports()
    try {
      assert.throws(() => publisher.publish(second))
    } finally {
      fs.writeFileSync = write
    }
    assert.equal(read(active.path), first.markdown)
    assert.ok(!existsSync(join(cli, 'helper')))
  } finally {
    fs.symlinkSync = link
    syncBuiltinESMExports()
  }
  assert.equal(publisher.publish(second).revision, 'second')
  assert.equal(publisher.rollback('helper', 'second').revision, 'first')
  assert.equal(read(join(cli, 'helper/SKILL.md')), first.markdown)
  console.log('skill files: interrupted installation, concurrent edit, corrupted copy and retry passed')
}

try {
  const repoSkill = join(repo, '.agents/skills/task')
  skill(repoSkill, 'task', 'repository')
  file(join(repoSkill, 'references/detail.md'), 'reference')
  skill(join(repo, '.mec/skills/task'), 'task', 'legacy repository')
  skill(join(other, '.agents/skills/task'), 'task', 'different repository')
  skill(join(userSkillsDir, 'personal-task'), 'personal-task', 'user')
  skill(builtinPlaybooksDir, 'manual', 'builtin')
  const loader = new SkillLoader(options)
  assert.deepEqual(loader.listSkills().map(skill => skill.name), ['manual', 'personal-task', 'task'])
  assert.equal(loader.readSkill('task').body, 'repository')
  assert.equal(loader.readSkillReference('task', 'references/detail.md').content, 'reference')
  assert.deepEqual(loader.readSkill('task').allowedTools, ['Read', 'Write(file a)'])
  assert.match(loader.formatSkillIndexPrompt(['task']), /task: repository/u)
  assert.throws(() => loader.readSkillReference('task', '../SKILL.md'))
  loader.setWorkspaceDir(other)
  assert.equal(loader.readSkill('task').body, 'different repository')
  loader.setWorkspaceDir(null)
  assert.equal(loader.readSkill('task'), null)
  assert.equal(loader.readSkill('personal-task').body, 'user')
  const shared = join(home, '.agents/skills')
  const local = join(home, '.claude/skills')
  const codex = join(home, '.codex/skills')
  const pack = join(root, 'pack')
  const single = skill(join(pack, 'one'), 'one')
  skill(join(pack, 'two'), 'two')
  skill(join(pack, 'alias'), 'manual', 'pack overrides builtin')
  skill(join(shared, 'z'), 'collision', 'later directory')
  skill(join(shared, 'a'), 'collision', 'shared')
  skill(join(local, 'collision'), 'collision', 'cli')
  skill(join(local, 'local'), 'local')
  skill(join(codex, 'personal'), 'personal')
  skill(join(home, '.trae-cn/skills/other'), 'trae-skill')
  skill(join(repo, '.claude/skills/repo-only'), 'repo-only')
  skill(join(repo, '.agents/skills/personal'), 'personal', 'repository shadow')
  skill(join(repo, '.agents/skills/too-long'), 'x'.repeat(161))
  file(join(repo, '.agents/skills/multiline/SKILL.md'), '---\nname: multiline\ndescription: |\n  first\n  - hidden: line\n---\n')

  skill(join(other, '.claude/skills/other-only'), 'other-only')
  const second = new SkillLoader({ ...options, workspaceDir: other })
  loader.setWorkspaceDir(repo)
  assert.equal(loader.readSkill('manual').source, 'builtin')
  assert.equal(loader.readSkill('collision').source, 'shared')
  assert.equal(loader.readSkill('collision').body, 'shared')
  assert.equal(loader.readSkill('local').source, 'cli')
  assert.equal(loader.readSkill('local').sourceId, 'claude')
  assert.equal(loader.readSkill('personal').sourceId, 'codex')
  assert.equal(loader.readSkill('x'.repeat(161)), null)
  assert.equal(loader.readSkill('multiline').description, 'first - hidden: line')
  assert.deepEqual(loader.namesForWorkspace(['personal', 'repo-only'], other), ['personal'])
  assert.deepEqual(loader.namesForWorkspace(['personal', 'repo-only'], repo), ['personal', 'repo-only'])
  assert.equal(loader.readSkill('trae-skill').sourceId, 'trae')
  assert.equal(loader.readSkill('repo-only').source, 'workspace')
  assert.equal(loader.readSkill('other-only'), null)
  assert.equal(second.readSkill('other-only').source, 'workspace')
  assert.equal(second.readSkill('repo-only'), null)
  const extraDir = join(repo, 'extra')
  skill(join(extraDir, 'optional'), 'optional')
  const custom = new SkillLoader({ ...options, additionalRoots: [{ dir: extraDir, layer: 'workspace' }] })
  assert.equal(custom.readSkill('optional').source, 'workspace')
  custom.setWorkspaceDir(other)
  assert.equal(custom.readSkill('optional'), null)
  custom.close()
  loader.setPackSkills([{ path: single, sourceId: 'first' }])
  assert.equal(loader.readSkill('one').sourceId, 'first')
  assert.equal(loader.readSkill('two'), null)
  loader.setPackSkills([{ path: pack, sourceId: 'bundle' }])
  assert.equal(loader.readSkill('manual').source, 'pack')
  assert.equal(loader.readSkill('two').sourceId, 'bundle')
  const rival = skill(join(root, 'other-pack/one'), 'one', 'different')
  const packs = [{ path: rival, sourceId: 'z' }, { path: pack, sourceId: 'bundle' }]
  for (const list of [packs, packs.toReversed()]) {
    loader.setPackSkills(list)
    assert.equal(loader.readSkill('one').sourceId, 'bundle')
  }
  loader.setWorkspaceDir(other)
  assert.equal(loader.readSkill('repo-only'), null)
  assert.equal(loader.readSkill('two').sourceId, 'bundle')
  loader.setPackSkills([])
  assert.equal(loader.readSkill('two'), null)
  assert.equal(loader.readSkill('manual').body, 'builtin')
  assert.throws(() => loader.setPackSkills([{ path: join(root, 'pack') + '/../home', sourceId: 'bad' }]))
  assert.throws(() => loader.setPackSkills([{ path: 'relative/SKILL.md', sourceId: 'bad' }]))
  second.close()

  const outside = join(root, 'outside')
  const target = skill(outside, 'outside', 'private')
  symlinkSync(outside, join(shared, 'linked-dir'))
  mkdirSync(join(shared, 'linked-file'))
  symlinkSync(target, join(shared, 'linked-file/SKILL.md'))
  symlinkSync(outside, join(repo, '.claude/skills/linked-workspace'))
  symlinkSync(outside, join(pack, 'linked-pack'))
  symlinkSync(outside, join(repoSkill, 'scripts'))
  symlinkSync(target, join(repoSkill, 'references/link'))
  loader.setWorkspaceDir(repo)
  loader.setPackSkills([{ path: join(pack, 'linked-pack/SKILL.md'), sourceId: 'bundle' }])
  assert.equal(loader.readSkill('outside'), null)
  assert.deepEqual(loader.readSkill('task').references, ['references/detail.md'])
  assert.deepEqual(loader.listSkillScripts('task'), [])
  for (const path of ['..\\outside', '/etc/hosts', 'C:\\x', 'references/link', 'scripts/SKILL.md']) {
    assert.throws(() => loader.readSkillReference('task', path))
  }
  renameSync(repoSkill, repoSkill + '-old')
  symlinkSync(outside, repoSkill)
  assert.throws(() => loader.readSkill('task'))
  assert.throws(() => loader.readSkillReference('task', 'SKILL.md'))
  assert.equal(read(target), markdown('outside', 'private'))
  loader.close()
  console.log('skill files: discovery, provenance, workspace isolation, pack replacement and path checks passed')
  checkPublication()
  checkBuiltins()
  checkPackagedManual()
  checkCorruptHistory()
  checkCopy()
  checkOwnership()
  checkEscapes()
  checkInterrupted()
} finally {
  rmSync(root, { recursive: true, force: true })
}
