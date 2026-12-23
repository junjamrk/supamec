// Isolated regression checks for the session model. Run this file alone.
import assert from 'node:assert/strict'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'

process.umask(0o077)
const root = realpathSync(mkdtempSync(join(tmpdir(), 'session-check-')))
const state = join(root, 'state')
const home = join(root, 'home')
for (const path of [state, home]) mkdirSync(path)
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, { HOME:home, MEC_STATE_DIR:state, TMPDIR:root, PATH:'/usr/bin:/bin', MEC_NETWORK_DISABLED:'1' })
process.chdir(home)

async function checkLaunch() {
  const { acpLaunchSchema } = await import('../../core/runtime/acp-launch.ts')
  const { programTable } = await import('../../core/runtime/programs.ts')
  const programs = new Map(programTable.map(entry => [entry.id, entry]))
  assert.equal(programs.size, programTable.length)
  assert.deepEqual([...programs.keys()].sort(), [
    'claude-code', 'codex', 'grok', 'opencode', 'opencode2', 'omp', 'antigravity', 'copilot',
    'kimi', 'cursor', 'hermes', 'kiro', 'goose', 'aug', 'kilo', 'mimo-code', 'gemini', 'droid',
    'qwen-code', 'cline', 'devin', 'codebuddy', 'dsh', 'qoder-cn', 'pi',
  ].sort())
  for (const {id, detect, acp, homepage, versionArgs} of programs.values()) {
    const command = acp.kind === 'adapter' ? acp.command : detect[0]
    const launch = acpLaunchSchema.parse({name:id, command, args:acp.args, env:acp.env})
    assert.deepEqual(acpLaunchSchema.parse(launch), launch)
    assert.equal(launch.command, command)
    assert.deepEqual(launch.args, acp.args)
    assert.deepEqual(launch.env, acp.env ?? {})
    assert.deepEqual(versionArgs, ['--version'])
    assert.equal(new URL(homepage).protocol, 'https:')
    assert(detect.length && detect.every(name => /^[a-z0-9-]+$/.test(name)))
    assert(!launch.args.some(value => /yolo|bypass|danger|--model/i.test(value)))
  }
  assert.deepEqual(programs.get('kiro').acp.args, ['acp', '--agent-engine', 'v3', '--auth-method', 'cli'])
  assert.deepEqual(programs.get('dsh').acp.args, ['--profile', 'acp'])
  assert.equal(programs.get('claude-code').acp.command, 'claude-agent-acp')
  assert.equal(programs.get('codex').acp.command, 'codex-acp')
  assert.equal(programs.get('pi').acp.command, 'pi-acp')
  assert.equal(programs.get('pi').acp.executableEnv, 'PI_ACP_PI_COMMAND')
  assert.deepEqual(programs.get('pi').acp.env, { PI_OFFLINE:'1', PI_SKIP_VERSION_CHECK:'1' })
  for (const option of ['--offline', '--no-tools', '--no-session', '--no-extensions', '--no-mcp']) {
    assert(programs.get('pi').oneShot.args.includes(option))
    assert(programs.get('pi').loginStatus.args.includes(option))
  }
  for (const preset of ['kiro', 'dsh', '__proto__', 'constructor', 'unknown']) {
    assert(!acpLaunchSchema.safeParse({name:'test', preset}).success)
    assert(!acpLaunchSchema.safeParse({name:'test', preset, command:'custom'}).success)
  }
  console.log('PASS', programs.size, 'local programs round trip as explicit commands without a model or bypass flag')
}

async function checkCheckpoint() {
  const { CheckpointBusy, WorkspaceCheckpoints } = await import('../../core/harness/store/workspace-checkpoints.ts')
  const { CheckpointConflict } = await import('../../core/harness/checkpoint-tree.ts')
  const dbFile = join(state, 'check.sqlite')
  const db = new DatabaseSync(dbFile)
  db.exec("CREATE TABLE sessions (session_id TEXT PRIMARY KEY); INSERT INTO sessions VALUES ('one'), ('two')")
  const store = new WorkspaceCheckpoints(db)
  const cwd = join(root, 'work')
  const file = name => join(cwd, name)
  const read = name => readFileSync(file(name), 'utf8')
  const write = (name, bytes) => writeFileSync(file(name), bytes)
  for (const name of ['.git/refs/heads', '.git/objects', 'files']) mkdirSync(file(name), { recursive:true })
  write('.git/HEAD', 'ref: refs/heads/main\n')
  write('files/test', 'uncommitted')
  write('kept', 'kept')
  const start = await store.begin('one', cwd, 1)
  assert(start)
  write('files/test', 'updated')
  write('added', 'new')
  await store.complete(start)
  assert.equal(store.latest('one').phase, 'ready')
  assert.deepEqual(store.latest('one').files.sort(), ['added', 'files/test'])
  await assert.rejects(store.rollback('two', start.id, cwd), CheckpointBusy)
  write('files/test', 'later edit')
  await assert.rejects(store.rollback('one', start.id, cwd), CheckpointConflict)
  assert.equal(read('files/test'), 'later edit')
  assert.equal(read('added'), 'new')
  const outside = join(home, 'untouched')
  writeFileSync(outside, 'updated')
  unlinkSync(file('files/test'))
  symlinkSync(outside, file('files/test'))
  await assert.rejects(store.rollback('one', start.id, cwd), CheckpointConflict)
  assert.equal(readFileSync(outside,'utf8'), 'updated')
  unlinkSync(file('files/test'))
  write('files/test', 'updated')
  write('kept', 'independent')
  db.close()

  const reopened = new DatabaseSync(dbFile)
  const recovered = new WorkspaceCheckpoints(reopened)
  recovered.recover()
  assert.equal(recovered.latest('one').phase, 'ready')
  const first = recovered.rollback('one', start.id, cwd)
  await assert.rejects(recovered.rollback('one', start.id, cwd), CheckpointBusy)
  assert.equal((await first).phase, 'reverted')
  assert.equal(read('files/test'), 'uncommitted')
  assert.equal(read('kept'), 'independent')
  assert(!existsSync(file('added')))
  assert(!existsSync(file('.git/index')))
  assert.equal(read('.git/HEAD'), 'ref: refs/heads/main\n')
  assert(!existsSync(file('.git/refs/heads/main')))

  write('.gitignore', 'excluded/\n')
  mkdirSync(file('excluded'))
  write('excluded/doc', 'protected')
  write('local-config', 'password = disposable-fixture')
  const guard = await recovered.begin('one', cwd, 2)
  write('.gitignore', '')
  write('local-config', 'no credential here')
  write('files/test', 'updated again')
  await recovered.complete(guard)
  const change = recovered.latest('one')
  assert.deepEqual(change.files.sort(), ['.gitignore', 'files/test'])
  await recovered.rollback('one', guard.id, cwd)
  assert.equal(read('excluded/doc'), 'protected')
  assert.equal(read('local-config'), 'no credential here')
  console.log('PASS ignored and previously excluded files preserved across visibility changes')

  const a = await recovered.begin('one', cwd, 3)
  const b = await recovered.begin('two', cwd, 3)
  write('kept', 'overlap')
  await Promise.all([recovered.complete(a), recovered.complete(b)])
  for (const id of ['one', 'two']) assert.equal(recovered.latest(id).phase, 'unavailable')
  reopened.close()
  console.log('PASS checkpoint isolation, preflight, symlink, restart, concurrent rollback and overlapping runs')
}

await checkLaunch()
await checkCheckpoint()

async function checkMigrationAndDispatch() {
  const { Store } = await import('../../core/storage/store.ts')
  const { RoutineScheduler } = await import('../../core/proactivity/routines.ts')
  const dbFile = join(state, 'scheduler.sqlite')
  const oldFile = process.argv[2]
  const ownerRecords = db => ['sessions', 'harness_approvals'].map(name =>
    db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all())
  let before
  if (oldFile) {
    assert.match(realpathSync(oldFile), /\/supamec-demo-[\w-]+\/state\/super-agent\.sqlite$/)
    const source = new DatabaseSync(oldFile, { readOnly:true })
    await backup(source, dbFile)
    source.close()
    const snapshot = new DatabaseSync(dbFile, { readOnly:true })
    before = ownerRecords(snapshot)
    assert(before[1].length >= 2)
    snapshot.close()
  }
  const owner = 'fixture'
  const store = new Store(dbFile)
  const db = store.rawDb
  for (const name of ['harness_dispatches', 'workspace_checkpoints', 'automation_runs']) {
    assert(db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(name))
  }
  const at = Date.parse('2026-12-18T00:05:00Z')
  const scheduler = RoutineScheduler.fromStore(store, { nowMs:() => at })
  scheduler.createRoutine({ owner, title:'Merge', kind:'event',
    match:{ prTrigger:{ url:'https://github.com/example/demo/pull/31', change:'merged' } } })
  scheduler.createRoutine({ owner, title:'Morning', kind:'cron', scheduleExpr:'5 8 * * *', match:{ timeZone:'Asia/Singapore' } })
  let count = 0
  const event = { eventId:'signed-1', kind:'webhook', source:'github',
    payload:{ event:'pull_request', action:'closed', repository:{full_name:'example/demo'}, number:31, merged:true } }
  const opts = { onTrigger:async () => { count++ } }
  assert.equal((await scheduler.dispatchEvent(owner, {...event, payload:{...event.payload,number:32}}, at, opts))[0].matched, false)
  for (const eventId of ['signed-1','signed-2']) {
    assert.equal((await scheduler.dispatchEvent(owner, {...event,eventId}, at, opts))[0].executed, true)
  }
  assert.equal((await scheduler.runCronTick(owner, at, opts))[0].executed, true)
  store.close()
  const next = new Store(dbFile)
  const again = RoutineScheduler.fromStore(next, { nowMs:() => at+1000 })
  assert.equal((await again.dispatchEvent(owner, event, at+1000, opts))[0].skippedReason, 'duplicate_occurrence')
  assert.equal((await again.runCronTick(owner, at+1000, opts))[0].skippedReason, 'duplicate_occurrence')
  assert.equal(count, 3)
  assert.deepEqual(next.rawDb.prepare('PRAGMA foreign_key_check').all(), [])
  assert.equal(next.rawDb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  if (before) {
    assert.deepEqual(ownerRecords(next.rawDb), before)
    console.log('PASS upgrade and reopen preserved',before[0].length,'sessions and',before[1].length,'approvals exactly')
  }
  next.close()
  console.log('PASS event identity, PR match, time zone, replay, foreign keys, integrity')
}
await checkMigrationAndDispatch()

async function checkDirectory() {
  const { Store } = await import('../../core/storage/store.ts')
  const { SessionDirectory } = await import('../../core/sessions/directory.ts')
  const { SessionPreferences } = await import('../../core/sessions/state.ts')
  const { transitionAttention } = await import('../../core/sessions/model.ts')
  const dbFile = join(state, 'directory.sqlite')
  let store = new Store(dbFile)
  const person = {
    kind:'person', key:['chat','team:1','p:/1'], scenario:'work', title:'P',
    streams:['a','b'], authors:['p'], source:{id:'chat',label:'Chat'}, surface:'builtin:conversation',
    updatedAt:100, signals:{needs:2,working:3}, entityKeys:['entity-1'],
  }
  const group = { ...person, kind:'group', key:['team:1','group'], streams:['group'], entityKeys:[], signals:{suggest:1} }
  const api = (owner, name = 'P') => new SessionDirectory(owner,[{list:() => [{...person,title:name},group]}],new SessionPreferences(store.rawDb))
  const first = api('a')
  const [peer,room] = first.list()
  assert.equal(peer.kind,'person')
  assert.equal(peer.attention,'needs')
  assert.equal(peer.attentionCount,2)
  assert.deepEqual(first.attribute({stream:'b',entityKey:'entity-1'}),[peer.id])
  assert.deepEqual(first.related(room.id),[peer.id])
  assert.equal(first.get(peer.id).record.key,undefined)
  assert.notEqual(api('a').get(peer.id).record.source,peer.source)
  const prefs = new SessionPreferences(store.rawDb)
  prefs.apply(peer,{level:'auto_undo',muted:true},110)
  prefs.apply(peer,{pinned:true},112)
  store.close()
  store = new Store(dbFile)
  const renamed = api('a','renamed').get(peer.id).record
  assert.deepEqual([renamed.title,renamed.level,renamed.muted,renamed.pinned,renamed.updatedAt],['renamed','auto_undo',true,true,112])
  assert.deepEqual(api('b').list().map(s=>[s.level,s.pinned,s.muted]),[[null,false,false],[null,false,false]])
  new SessionPreferences(store.rawDb).apply(renamed,{level:null},115)
  assert.equal(api('a').get(peer.id).record.level,null)
  assert.equal(transitionAttention({type:'reconcile',signals:{suggest:1,undoable:1}}).attention,'undoable')
  assert.equal(transitionAttention({type:'clear'}).attention,'quiet')
  store.close()
  console.log('PASS directory identity, attribution, attention, concurrent patches, restart, owner isolation and inheritance')
}
await checkDirectory()
