// Run with Node 24+ from the repository root: node scripts/session-model/demo.mjs
// Ctrl+C stops both servers. Each launch leaves its own disposable state for inspection.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { subscribe } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { createServer, Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'
import { assistants, people, rooms } from './fixture.mjs'

process.umask(0o077)
// --at=<epoch ms> starts this process's clock (Core included, it has no workers) at that instant,
// so seeded ages and clock times match a page whose clock is frozen there (visual-server.mjs).
const readingLab = process.argv.includes('--reading-lab')
const liveReading = readingLab && process.argv.includes('--live-reading')
const fresh = readingLab && process.argv.includes('--fresh')
const programLab = readingLab && process.argv.includes('--programs')
const recorded = readingLab && process.argv.includes('--recorded-model')
const traffic = readingLab && await import('../connect-reading/traffic.mjs')
const counts = recorded && traffic.counter()
const startAt = Number(process.argv.find(arg => arg.startsWith('--at='))?.slice(5))
const advanceClock = startAt && installDemoClock(startAt)
function installDemoClock(origin) {
  const RealDate = Date
  let offset = origin - RealDate.now()
  function ShiftedDate(...args) {
    if (!new.target) return new RealDate(RealDate.now() + offset).toString()
    return Reflect.construct(RealDate, args.length ? args : [RealDate.now() + offset], new.target)
  }
  ShiftedDate.prototype = RealDate.prototype
  ShiftedDate.now = () => RealDate.now() + offset
  Object.setPrototypeOf(ShiftedDate, RealDate)
  globalThis.Date = ShiftedDate
  if (readingLab) return ms => { offset += ms }
}
const root = realpathSync(mkdtempSync(join(tmpdir(), 'supamec-demo-')))
const home = join(root, 'home')
const stateDir = join(root, 'state')
const bin = join(root, 'bin')
for (const dir of [home, stateDir, bin]) mkdirSync(dir)
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, { HOME: home, MEC_STATE_DIR: stateDir, TMPDIR: root, PATH: bin, MEC_NETWORK_DISABLED: '1' })
process.chdir(home)
assert.equal(homedir(), home)

const owner = 'session-demo-owner'
const localCommand = process.execPath
const catalog = process.argv[2] === '--verify-catalog' ? await import('./catalog-fixture.mjs') : undefined
const learn = process.argv.includes('--learn') ? await import('./catalog-model.mjs') : undefined
if (learn) {
  for (const cli of ['.codex', '.claude']) mkdirSync(join(home, cli, 'skills'), { recursive: true })
}
const agentScript = fileURLToPath(new URL('./agent.mjs', import.meta.url))
const workspace = join(root, 'workspace')
for (const path of ['.git/refs/heads', '.git/objects']) mkdirSync(join(workspace, path), { recursive: true })
writeFileSync(join(workspace, '.git/HEAD'), 'ref: refs/heads/main\n')
writeFileSync(join(workspace, 'sample.txt'), 'sample before\n')
writeFileSync(join(workspace, 'dirty.txt'), 'keep my local edit\n')
const fixtures = programLab && await import('../connect-reading/fixture-program.mjs')
const programs = fixtures && fixtures.installPrograms(bin, { programs: ['codex', 'claude'] })
const { programLaunch } = await import('../../core/runtime/programs/launch.ts')
const fixtureBinary = (file, args) => [...Object.values(programs?.paths ?? {}), ...(provider ? [join(bin, 'pi')] : [])].find(command => {
  if (file === command) return realpathSync(command) === command
  const protectedLaunch = programLaunch(command, [], home)
  return file === protectedLaunch.command && protectedLaunch.args.length > 0 &&
    protectedLaunch.args.every((value, i) => value === args[i]) && realpathSync(command) === command
})
const providerLab = readingLab && process.argv.includes('--with-provider')
const mixed = liveReading && process.argv.includes('--mixed-reading') && await import('../connect-reading/mixed-fixture.mjs')
const historyLab = liveReading && process.argv.includes('--archive')
const archive = historyLab ? (await import('../connect-reading/history-fixture.mjs')).historyRows(process.argv.includes('--older')) : []
const historyGate = historyLab && process.argv.includes('--hold-history')
  ? { ...Promise.withResolvers(), pending: true } : undefined
const heldStage = liveReading && process.argv.find(arg => /^--hold-reading=(judge|deep|digest)$/.test(arg))?.split('=')[1]
const readingGate = heldStage && Promise.withResolvers()
const temporaryKeychain = providerLab ? { path: join(root, 'provider-fixture.keychain'), password: randomBytes(32).toString('hex') } : undefined
const provider = providerLab && await (await import('../connect-reading/fixture-server.mjs')).startFixture({
  report: !process.argv.includes('--estimate-usage'),
  respond: async (body) => {
    if (body.messages?.at(-1)?.content === 'OK') return 'OK'
    if (readingGate && body.model === 'fixture-a') {
      const prompt = body.messages?.at(-1)?.content
      const request = prompt?.startsWith('{') && JSON.parse(prompt)
      const stage = request?.questions ? 'judge' : request?.evidence?.messages ? 'digest' : request?.evidence?.text ? 'deep' : undefined
      if (stage === heldStage) await readingGate.promise
    }
    if (historyGate?.pending && body.messages?.at(-1)?.content?.includes('"questions"')) {
      historyGate.pending = false
      await historyGate.promise
    }
    if (mixed && body.model === 'fixture-b') return mixed.mixedReply(body)
    if (liveReading && body.model === 'incomplete') return { items: [] }
    if (liveReading && body.messages?.at(-1)?.content?.includes('"questions"')) return
    return (liveReading && traffic.extract(body) || 'Fixture reply 1462')
  },
})
// A paid gateway is exercised through the same fetch and SQLite paths. No external socket is allowed.
if (provider && liveReading && process.argv.includes('--metered')) {
  const localFetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const value = String(input)
    const prefix = 'https://metered.invalid/v1'
    return localFetch(value.startsWith(prefix + '/') ? provider.url + value.slice(prefix.length) : input, init)
  }
}
if (provider) {
  const { installLoopbackPi } = await import('../twin-direction/loopback-pi.mjs')
  installLoopbackPi(bin, [provider.url], process.argv.includes('--metered') ? provider.url : undefined)
}

const fixtureEnv = { HOME: home, PATH: bin, DEMO_WORKSPACE: workspace, TMPDIR: root, MEC_NETWORK_DISABLED: '1' }
function programOptions(file, args, options) {
  const command = !options?.shell && fixtureBinary(file, args)
  if (!command) return
  if (command !== join(bin, 'pi')) return { ...options, env: fixtureEnv }
  const env = { ...fixtureEnv }
  for (const key of ['HOME', 'SUPAMEC_PROVIDER_KEY', 'SUPAMEC_CATALOG_URL', 'SUPAMEC_WIRE', 'PI_CODING_AGENT_DIR']) {
    if (options?.env?.[key]) env[key] = options.env[key]
  }
  for (const dir of [env.HOME, env.PI_CODING_AGENT_DIR]) {
    if (dir && !realpathSync(dir).startsWith(root + '/')) blocked()
  }
  return { ...options, env }
}

// Core never needs a client socket. The Web worker has its own Node builtins and fixed loopback target.
function blocked() {
  throw new Error('External calls are disabled in the session demo')
}
const connect = Socket.prototype.connect
Socket.prototype.connect = !provider ? blocked : function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0]
  if (options?.host !== '127.0.0.1' || Number(options.port) !== Number(new URL(provider.url).port)) blocked()
  return connect.apply(this, args)
}
const { execFile: runFile, execFileSync, spawn, spawnSync } = childProcess
const execute = promisify(childProcess.execFile)
for (const name of ['exec', 'execSync', 'execFile', 'spawn', 'spawnSync', 'fork']) childProcess[name] = blocked
if (providerLab) {
  const helper = realpathSync(fileURLToPath(new URL('../../clients/supamec-mac/.build/debug/supamec-provider-keychain', import.meta.url)))
  childProcess.spawnSync = (file, args, options) => {
    if (file !== '/usr/bin/sandbox-exec' || args.length !== 4 || args[0] !== '-p' || args[2] !== helper ||
        args[3] !== '--temporary' || options?.cwd !== root || options.shell || options.env?.HOME !== root ||
        options.env?.MEC_NETWORK_DISABLED !== '1') blocked()
    return spawnSync(file, args, options)
  }
}
// On macOS Core starts every agent as `sandbox-exec [-D name=path]... -p profile command args`.
function sandboxed(file, args) {
  if (file !== '/usr/bin/sandbox-exec') return [file, args]
  let at = 0
  while (args[at] === '-D') at += 2
  if (args[at] !== '-p') blocked()
  return [args[at + 2], args.slice(at + 3)]
}
childProcess.spawn = (file, args, options) => {
  const fixture = programOptions(file, args, options)
  if (fixture) return spawn(file, args, fixture)
  const [command, rest] = sandboxed(file, args)
  if (command !== localCommand || rest.length !== 1 || rest[0] !== agentScript || options?.cwd !== workspace || options.shell) blocked()
  const env = { HOME: home, PATH: bin, DEMO_WORKSPACE: workspace, ...(assistantNotes && { DEMO_ASSISTANT_NOTES: '1' }),
    ...(process.argv.includes('--trace-tasks') && { DEMO_TRACE_TASKS: '1' }) }
  return spawn(file, args, { cwd: workspace, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
}
// Checkpoints use Git plumbing in a private object store. The source Git directory is read-only.
const privateStore = join(stateDir, 'checkpoints') + '/'
const privateOperations = Object.freeze(['init', 'hash-object', 'update-index', 'write-tree', 'update-ref', 'diff-tree', 'cat-file'])
const gitPrefix = ['--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never']
childProcess.execFile = (file, args, options, callback) => {
  const fixture = programOptions(file, args, options)
  if (fixture) return runFile(file, args, fixture, callback)
  return blocked()
}
childProcess.execFile[promisify.custom] = (file, args, options) => {
  const fixture = programOptions(file, args, options)
  if (fixture) return execute(file, args, fixture)
  if (file !== 'git' || options.shell || !gitPrefix.every((a, i) => args[i] === a)) blocked()
  const rest = args.slice(gitPrefix.length)
  if (options.cwd === workspace) {
    const selection = rest.includes('--ignored') ? ['--others', '--ignored', '--directory'] : ['--cached', '--others']
    assert.deepEqual(rest, ['--git-dir=' + join(workspace, '.git'), '--work-tree=' + workspace, 'ls-files', ...selection, '--exclude-standard', '-z', '--'])
  } else {
    if (!realpathSync(options.cwd).startsWith(privateStore)) blocked()
    const index = rest[0]?.startsWith('--git-dir=' + privateStore) ? 1 : 0
    if (!privateOperations.includes(rest[index]) || rest.some(a => a.includes('..'))) blocked()
  }
  return execute('/usr/bin/git', args, options)
}
function restrictBrainReads() {
  const brainDirs = new Set()
  childProcess.execFileSync = (file, args = [], options) => {
    const [at, dir, command, flag, value] = args
    const read = (command === 'config' && flag === '--get-regexp' && value === '^user[.](name|email)$')
      || (command === 'rev-parse' && flag === '--verify' && value === 'HEAD')
    if (file !== 'git' || args.length !== 5 || at !== '-C' || !brainDirs.has(dir) || !read) blocked()
    if (catalog) return command === 'config' ? 'user.name Demo\nuser.email demo@example.invalid\n' : ''
    return execFileSync('/usr/bin/git', args, options)
  }
  return dir => brainDirs.add(dir)
}
const registerBrain = restrictBrainReads()
if (catalog) {
  childProcess.execFile = blocked
  childProcess.spawn = await catalog.arithmeticSandbox(root)
}
syncBuiltinESMExports()

// Import Core only after isolating its environment, module-level defaults and subprocesses.
registerHooks({
  resolve(specifier, context, next) {
    if (/^(?:@slack\/|@larksuiteoapi\/|telegram(?:\/|$)|@mtcute\/)/u.test(specifier)) blocked()
    return next(specifier, context)
  },
})
const { createSuperAgentDaemon, createFailClosedOutboundConnector } = await import('../../core/main.ts')
const verifySources = process.argv.includes('--verify-sources')
const computer = process.argv.includes('--computer') ? await import('./computer-fixture.mjs') : undefined
const cards = process.argv.includes('--cards')
const paper = process.argv.includes('--paper')
if (paper) await (await import('./paper-release.mjs')).stagePaperDesk(root, stateDir)
// --chat-triage: chat triage over the Slack fixture with a recorded model (full profile, which runs chat intake).
// Nothing is configured per room: installing the source is what puts its conversations in triage.
const chatTriage = process.argv.includes('--chat-triage')
const chatFixture = chatTriage ? await import('./chat-fixture.mjs') : undefined
// The researcher may call Core with its own session token, so checks can drive a real assistant's memory writes.
const assistantNotes = process.argv.includes('--assistant-notes')
const slack = (learn || verifySources || cards || paper || chatTriage || process.argv.includes('--sources')) ? (await import('./slack-fixture.mjs')).createSlackFixture() : undefined
// Exercise the real route selection and HTTP model client. Only the transport is recorded.
// The switch takes effect on restart, with the existing queue and the same source account.
async function triageForStart(getUsage, triageParty) {
  if (counts) return counts.model
  if (!process.argv[2]) return demoPlanning
  if (!chatTriage) return cards ? slack.fixtureJudge : undefined
  if (!triageParty) {
    const { chatPromptVersion } = await import('../../core/derive/chat-intake-types.ts')
    return chatFixture.chatTriageModel(chatPromptVersion, cards ? slack.fixtureJudge : undefined)
  }
  const { ModelRouter } = await import('../../core/model/router.ts')
  const transport = chatFixture.chatTriageTransport()
  // A provider name containing "offline" must never turn a policy refusal into a fallback judgment.
  const providerId = 'offline-fixture'
  return new ModelRouter({
    stateDir, role: 'triage', providerId, model: 'fixture-triage', getUsage,
    customProviders: [{ id: providerId, kind: 'openai-compatible',
      baseUrl: triageParty === 'first' ? 'http://127.0.0.1:1/v1' : 'https://model.invalid/v1',
      defaultModel: 'fixture-triage', firstParty: triageParty === 'first', wireApi: 'chat' }],
    transport: (...args) => {
      if (triageParty !== 'first') console.error('Unexpected third-party triage transport call')
      return transport(...args)
    },
  }).structured
}
const { workPack } = await import('../../packs/work/index.ts')
const { githubScenario } = await import('../../packs/github/scenario.ts')
const { createGitHubSource } = await import('../../packs/github/source.ts')
const githubSource = createGitHubSource({
  async get(path) {
    if (path === '/user') return { login: owner, id: 201 }
    if (path === '/users/' + owner) return { login: owner, id: 201 }
    throw new Error('Unexpected GitHub fixture path')
  },
  async paginate(path) {
    assert.equal(path, '/search/issues')
    return []
  },
})
const { Store } = await import('../../core/storage/store.ts')
const { changeSchema, conversationSchema, formatRef, obligationSchema, participantSchema } = await import('../../core/domain.ts')
const { contractDigest, grantDigest, projectFields } = await import('../../core/capability-evidence.ts')
const { responsibilityId } = await import('../../core/storage/responsibilities.ts')
const { InMemoryTestVault } = await import('../../core/security/vault.ts')
const { defaultSystemBlockContent, PRIVATE_SYSTEM_FILES, WORK_SYSTEM_FILES } = await import('../../core/knowledge/memfs-guards.ts')

// MemFS would otherwise create and commit two repositories on first boot.
// Supply empty, unborn repositories and Core's own system files so it only reads Git metadata.
function prepareBrains(paths) {
  for (const [brain, dir] of Object.entries({ work: paths.workBrainDir, private: paths.privateBrainDir })) {
    registerBrain(dir)
    for (const path of ['.git/refs/heads', '.git/objects', 'system']) mkdirSync(join(dir, path), { recursive: true })
    writeFileSync(join(dir, '.git/HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(dir, '.git/config'), '[user]\nname = Demo\nemail = demo@example.invalid\n')
    writeFileSync(join(dir, '.gitignore'), 'index/\n')
    for (const name of ['MEMORY', 'SOUL', 'ARCHIVE']) writeFileSync(join(dir, name + '.md'), '# ' + name + '\n')
    const files = brain === 'work' ? WORK_SYSTEM_FILES : [...PRIVATE_SYSTEM_FILES, 'system/style-playbook.md']
    for (const file of files) writeFileSync(join(dir, file), defaultSystemBlockContent(brain, file))
  }
}

// The personal ledger rechecks the evidence grant on every read, including the Web bootstrap.
const capability = 'demo-history'
const grant = { principal: owner, generation: 'demo' }
const contracts = [...rooms, ...(verifySources ? slack.ledgerRooms : [])].map(room => ({
  entityType: room.id, version: '1', title: { zh: room.title, en: room.title },
  fields: [{ key: 'message', kind: 'text', label: { zh: '原文', en: 'Message' } }],
}))
const history = {
  descriptor: { name: capability, entityTypes: contracts.map(contract => contract.entityType), queries: [], evidence: contracts, aclScope: 'owner', schedulable: false },
  authorizeEvidence: async subject => subject.owner === owner ? grant : null,
  discover: async () => [],
  get: blocked,
}
const github = {
  id: githubScenario.id, version: githubScenario.version, displayName: githubScenario.name, manifest: githubScenario,
}
const demoPack = {
  id: 'demo', displayName: 'Session demo', version: '1.0.0',
  capabilities: [{ id: capability, entityTypes: history.descriptor.entityTypes, create: () => history }],
}

function seedTask(store, room, message, event, at) {
  const scope = { owner, project: room.project }
  const contract = contracts.find(c => c.entityType === room.id)
  const fields = { message: message.text }
  const receipt = { contract: contractDigest(capability, contract), grant: grantDigest(grant), fields: projectFields(contract, fields) }
  const entity = formatRef({ platform: room.platform, tenant: room.tenant ?? 'demo', kind: 'entity', nativeId: message.id })
  const id = responsibilityId(scope, capability, entity, receipt, 'demo')
  const read = store.recordPrivateRead(scope, {
    entityKey: entity, entityType: room.id, status: 'ok', fields, evidenceVersion: contract.version,
    observedAt: event.occurredAt, source: { capability, command: 'history', args: [event.id] },
    freshness: { maxAgeSec: 604800, swrSec: 0, sieSec: 0 },
  }, at, receipt)
  const evidence = [{ kind: 'observation', ref: 'observation/private/' + read.id }, { kind: 'event', ref: event.id }]
  const state = message.waiting ? 'waiting_other' : 'pending_me'
  const conclusion = message.task ?? message.waiting
  const obligation = obligationSchema.parse({
    id, state, category: message.waiting ? 'waiting' : room.platform === 'github' ? 'mr' : 'request',
    direction: message.waiting ? 'waiting' : 'owe_other', conclusion, systemOfRecord: capability,
    entityKey: entity, streams: [event.stream], evidence, pendingSince: event.occurredAt,
    priority: 'P2', priorityReason: conclusion,
    history: [{ state, occurredAt: event.occurredAt, reason: `「${message.text}」`, evidence }],
  })
  store.openLoops.responsibilities.upsert({
    ...scope, capability, id, entity, type: room.id, phase: state, changed: event.occurredAt, revision: 1,
    ticket: store.responsibilities.ticket(scope, capability, entity), readId: read.id, data: JSON.stringify(obligation),
  })
}

function seed(dbPath) {
  const store = new Store(dbPath)
  const now = Date.now()
  const at = new Date(now).toISOString()
  try {
    for (const room of rooms) {
      if (room.platform === 'slack' && slack) continue
      if (room.platform === 'github' && process.argv.includes('--empty-github')) continue
      const connector = room.platform === 'github' ? 'github-read' : room.platform
      const ref = (kind, nativeId) => formatRef({ platform: room.platform, tenant: room.tenant ?? 'demo', kind, nativeId })
      const person = key => ref('participant', key === 'me' ? owner : key)
      const members = ['me', ...room.members]
      const stream = ref('conversation', room.id)
      const kind = room.kind
      store.directory(stream, conversationSchema.parse({ ref: stream, title: room.title, kind, members: members.map(person) }), at)
      store.transaction(() => {
        for (const key of members) {
          const participant = participantSchema.parse({ ref: person(key), displayName: people[key], kind: 'human' })
          store.participant(participant, at)
          store.archive.label({ connector, sessionOwner: person('me') }, participant.ref, participant.displayName)
        }
        for (const message of room.messages) {
          const event = changeSchema.parse({
            id: ref('message', message.id), stream, conversationKind: kind, kind: 'message.created',
            author: person(message.from), isSelf: message.from === 'me', authorKind: 'human',
            occurredAt: new Date(now - message.minutesAgo * 60_000).toISOString(),
            content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: message.text }] }] },
          })
          assert(store.ingest(connector, event, stream, false, at, person('me')))
          if (message.task || message.waiting) seedTask(store, room, message, event, at)
        }
      })
    }
  } finally {
    store.close()
  }
}

const specs = (catalog || fresh ? [] : assistants).map(assistant => ({
  ...assistant, role: assistant.role === 'researcher' ? 'field_notes' : assistant.role,
  owner, specId: 'demo-' + assistant.role, runtimeId: 'acp:demo-' + assistant.avatar,
  command: localCommand, defaultCwd: workspace, workspaceMode: 'inherit', model: 'fixture-a',
  sandboxTier: assistant.role === 'engineer' ? 'seatbelt_rw' : 'seatbelt_ro', maxSensitivity: 'normal',
  workspacePermission: assistant.role === 'engineer' ? 'ask' : 'read_only', memoryScope: 'work', autonomy: 'observe', tools: [], toolsDeny: ['*'],
  // A read-only session's token keeps only read-only tools, and manage_memory writes.
  ...(assistantNotes && assistant.role === 'researcher' && { tools: ['manage_memory'], toolsDeny: [], workspacePermission: 'ask' }),
}))

function configureDemo(daemon) {
  // Restrict the demo registry to its isolated pack instances.
  const packs = daemon.packRegistry()
  packs.catalog = { ...packs.catalog, builtinIds: [], loadBuiltin: () => null }
  const registry = daemon.runtimeRegistry()
  // Even a skipCanary probe of microvm can execute the installed container CLI.
  for (const { id } of registry.list()) {
    if (programLab && ['acp:claude-code', 'acp:codex', 'acp:opencode'].includes(id)) continue
    if (!specs.some(spec => spec.runtimeId === id)) registry.unregister(id)
  }
  for (const spec of specs) daemon.harness().defineAgent(spec)
}

async function freeWebPort() {
  // server.ts checks the Host header against SUPAMEC_WEB_PORT, so it cannot use port zero.
  const reservation = createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const { port } = reservation.address()
  await new Promise(resolve => reservation.close(resolve))
  return port
}

async function serveWeb(core, stopping) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freeWebPort()
    const web = 'http://127.0.0.1:' + port
    const worker = new Worker(new URL('../../clients/supamec-web/server.ts', import.meta.url), {
      env: { ...process.env, SUPAMEC_CORE_URL: core, SUPAMEC_WEB_PORT: String(port) },
      execArgv: [], stdout: true, stderr: true,
    })
    const failure = once(worker, 'exit').then(() => {
      throw new Error('Web server stopped unexpectedly')
    })
    const output = createInterface({ input: worker.stdout })
    try {
      const ready = await Promise.race([once(output, 'line'), failure, stopping.promise])
      if (!ready) return
      const address = JSON.parse(ready[0])
      assert(address.ready && address.web === web && address.core === core)
      console.log(JSON.stringify({ web, core, stateDir, workspace, ...(provider && { provider: provider.url }) }))
      return await Promise.race([failure, stopping.promise])
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || attempt === 2) throw error
    } finally {
      output.close()
      await worker.terminate()
    }
  }
}

// The plain demo has no provider. Answer only the typed planning requests for its local roster.
const demoPlanning = {
  model: 'fixture-planner',
  async generate({ usageContext, context, output, schemaName }) {
    if (!usageContext?.purpose?.startsWith('chief_')) throw Error('Other decisions are disabled')
    const { questions, items: [request] } = JSON.parse(context.replace(/^\[user\] /u, ''))
    const choice = () => {
      if (questions.mode) return { mode: request.evidence.includes('跨系统调研') ? 'parallel_readonly_swarm' : 'fast_path' }
      if (questions.sources) return { sources: 'kb+events' }
      if (!questions.helper) throw Error('Unsupported decision')
      const { source, assistants } = JSON.parse(request.evidence)
      const description = { kb: '资料研究', events: '发布指标分析' }[source]
      return { helper: Object.keys(assistants).find(id => assistants[id] === description) ?? 'none' }
    }
    const response = { items: [{ id: request.id, answers: choice() }] }
    return output.parse(schemaName === 'TriageTextResponse' ? { text: JSON.stringify(response) } : response)
  },
}

// The coordinator is a deterministic test port. Its only evidence is the real helper output.
const coordinator = {
  model: 'fixture-coordinator',
  async turn({ messages, model }) {
    const content = messages.findLast(message => message.role === 'user')?.content ?? ''
    const prompt = content.startsWith('[本轮上下文]\n') ? content.split('\n\n[本轮提问]\n').at(-1) : content
    if (verifySources && prompt.includes('[slow-chief]')) await new Promise(resolve => setTimeout(resolve, 900))
    const evidence = prompt.split('[Read-Only Swarm Evidence]').at(1)?.trim() ?? ''
    return {
      model: model || this.model, text: evidence || prompt.slice(-240) || 'Fixture ready', toolCalls: [],
      usage: {inputTokens:1, cachedInputTokens:0, outputTokens:1, totalTokens:2}, latencyMs:0,
    }
  },
}

// Advance only the injected daemon clock. Keep real event-loop scheduling and all host budgets.
const { SystemClock } = await import('../../core/clock.ts')
class LedgerClock extends SystemClock {
  elapsed = 0
  now() { return new Date(super.now().getTime() + this.elapsed) }
}
async function demoSources(demo) {
  if (!slack) return [githubSource]
  const { createSourceAdapters } = await import('../../packs/sources.ts')
  const { ConnectorSetupError } = await import('../../core/connectors/manifest.ts')
  const fixed = slack.createFixtureSlackSource(readingLab ? { empty: true, archive } : undefined)
  const disconnect = fixed.setup.disconnect.bind(fixed.setup)
  fixed.setup.disconnect = context => {
    if (demo.failRetirement) {
      demo.failRetirement = false
      throw new Error('Interrupted retirement')
    }
    return disconnect(context)
  }
  return createSourceAdapters().map(source => {
    if (source.id === 'github.user') return githubSource
    if (source.id === 'slack.user') return fixed
    const unavailable = () => { throw new ConnectorSetupError(503, 'This adapter is disabled in the offline demo') }
    return {
      ...source, connect: unavailable, setup: {
        connectorId: source.connectorId, account: () => null, submit: unavailable, disconnect: unavailable,
      },
    }
  })
}

async function run(demo, sourceAdapters, stopping) {
  const { streams, fixtureVault, ledgerClock } = demo
  const triageModel = await triageForStart(() => daemon.roleRouters.triage.requireUsage(), demo.triageParty)
  const captureAlerts = liveReading && process.argv.includes('--capture-alerts')
  const daemon = createSuperAgentDaemon({
    ...(captureAlerts && { notifier: (title, body) => {
      appendFileSync(join(stateDir,'test-notices.jsonl'),JSON.stringify({title,body})+'\n')
      return true
    } }),
    sourceAdapters,
    versionBrainPages: false,
    ...(learn && { clock: ledgerClock }),
    ...(computer && { computerFactory: () => computer.fixtureProvider(stateDir) }),
    ...(triageModel && { triageModel }),
    ...(slack && { outboundConnector: createFailClosedOutboundConnector() }),
    profile: chatTriage || liveReading ? 'full' : 'minimal',
    ...(fresh ? {} : { chiefModel: counts ? counts.chief(coordinator) : catalog?.model ?? learn?.model ?? coordinator }),
    ...(temporaryKeychain && { temporaryKeychain }),
    liveCliMode: false, packs: [demoPack, workPack, github], connectors: {}, ...(fresh && provider ? {} : { hasModelCredentials: () => false }),
    config: {
      owner, tenant: 'demo', stateDir, apiPort: 0, observeOnly: !catalog && !slack, capabilities: { write: Boolean(catalog || slack) },
      packs: { enabled: [demoPack.id, workPack.id, github.id], config: { demo: {} } },
      ...((chatTriage || liveReading) && { chatIntake: { idleFlushMs: 200, ...(liveReading && !process.argv.includes('--standard-briefing') && { digestMs: 1500 }) } }),
      ...(captureAlerts && { proactivity: { macosNotifications:true, frontAppPoll:false } }),
      ...(process.argv.includes('--brief-disabled') && { proactivity: { briefingEnabled: false } }),
      ...(process.argv.includes('--brief-empty') && { proactivity: { briefingTimes: [] } }),
      ...(process.argv.includes('--brief-custom') && { proactivity: { briefingTimes: ['11:15', '08:34'] } }),
      egress: { allowedDomains: [], tlsMitm: false }, knowledge: { dreamIntervalMs: 0,
        ...(mixed && { streamSensitivity: { 'ref:slack/TDEMO/conversation/CLAUNCH':'normal' } }),
      },
      runtime: {
        workspaceDir: workspace, watchWorkspace: false, runCanaryProbeOnSpawn: false,
        acpAgents: specs.map(({ runtimeId, command }) => ({ name: runtimeId.slice(4), command, args: [agentScript] })),
      },
    },
  })
  assert(daemon.vault instanceof InMemoryTestVault && daemon.writeEnabled === Boolean(slack) && (fresh && provider || !daemon.hasModelCredentials))
  assert.equal(daemon.paths.stateDir, stateDir)
  assert.deepEqual(daemon.connectors, [])
  if (!demo.restarted) {
    prepareBrains(daemon.paths)
    if (!fresh) seed(daemon.dbPath)
  }
  for (const [key, value] of fixtureVault) daemon.vault.setSecret(key, value)
  try {
    const core = await daemon.start()
    configureDemo(daemon)
    if (liveReading && (mixed || process.argv.includes('--compare-reading'))) {
      const reader = daemon.readingModels()
      const decide = reader.decide.bind(reader)
      reader.decide = (request, context) => decide(request, { ...context, compare: context.compare ?? process.argv.includes('--compare-reading') })
    }
    let recovering
    const consoleInput = slack && createInterface({ input: process.stdin })
    consoleInput?.on('line', command => {
      try {
        if (programs) {
          if (command === 'programs missing') programs.setAdapter(false)
          if (command === 'programs logout') { programs.setAdapter(true); programs.setSignedIn(false) }
          if (command === 'programs ready') { programs.setAdapter(true); programs.setSignedIn(true) }
          if (command === 'programs new') fixtures.installPrograms(bin, { programs: ['opencode'] })
        }
        if (mixed && command === 'calibrate') {
          void mixed.calibrate(daemon.readingModels()).then(
            () => console.log(JSON.stringify({ received: command })),
            () => console.log(JSON.stringify({ received: 'calibration_failed' })))
          return
        }
        if (historyLab && command === 'archive-probe') {
          const store = new Store(daemon.dbPath)
          try {
            const found = store.searchEvents('远航发布单')
            writeFileSync(join(stateDir, 'archive-probe.json'), JSON.stringify({
              matches: found.length, oldest: found[0]?.occurredAt, calls: provider.calls.length,
            }))
          } finally { store.close() }
        }
        if (readingGate && command === 'release-reading') readingGate.resolve()
        if (historyGate && command === 'release-history') historyGate.resolve()
        if (readingLab && command.startsWith('traffic ')) {
          const input = JSON.parse(Buffer.from(command.slice(8), 'base64url').toString('utf8'))
          assert(Number.isSafeInteger(input.advance) && input.advance >= 0)
          if (advanceClock) advanceClock(input.advance)
          for (const row of input.rows) slack.injectSlackMessage(row.room, row.text, row)
          if (liveReading && process.argv.includes('--replay-edits') && typeof input.edit === 'string') {
            slack.editSlackMessage(input.edit)
          }
          if (counts) writeFileSync(join(stateDir, 'attempts.json'), JSON.stringify(counts.attempts))
        }
        if (command === 'dm' || command === 'group') slack.injectSlackMessage(command)
        if (verifySources && command === 'hold-write') slack.holdDelivery(true)
        if (verifySources && command === 'release-write') slack.holdDelivery(false)
        if (verifySources && (command === 'work-dm' || command === 'work-group')) {
          const { room, message, event } = slack.injectObligation(command.slice(5))
          const store = new Store(daemon.dbPath)
          try {
            store.transaction(() => seedTask(store, room, message, event, new Date().toISOString()))
          } finally {
            store.close()
          }
        }
        if (verifySources && command.startsWith('test-alert ')) {
          const [, mode, sessionId] = command.split(' ')
          assert(streams.size > 0)
          assert.match(sessionId, /^[a-z.0-9-]+:person:[a-z0-9_-]{43}$/i)
          const at = Date.now()
          const events = []
          const push = (tag, data, name = 'session.alert') => events.push('event: ' + name + '\ndata: ' +
            JSON.stringify({id: tag.repeat(64), at, kind: 'waiting', sessionId, ...data}) + '\n\n')
          if (mode === 'batch') {
            push('1', {})
            push('1', {})
            push('2', { kind: 'deadline', sessionId: undefined })
            push('3', { at: at - 120_000 })
            push('4', { at: at + 120_000 })
            push('5', { kind: 'routine' })
            push('6', { sessionId: undefined })
            push('7', { type: 'session.alert' }, 'message')
            push('8', { sessionId: sessionId + 'x' })
            push('x', {})
          } else if (mode === 'masked') push('9', {})
          else if (mode === 'muted') push('a', {})
          else throw Error('Unknown alert test')
          events.push('id: alert-' + mode + '\nevent: heartbeat\ndata: {}\n\n')
          for (const stream of streams) if (!stream.writableEnded) stream.write(events.join(''))
        }
        if (verifySources && command === 'gap-dm') {
          if (!streams.size) throw Error('The live page must be open')
          for (const stream of streams) stream.end()
          slack.injectSlackMessage('dm', '连接中断时收到的消息：变更记录编号 708。')
        }
        if (verifySources && (command === 'gap-dm' || command === 'streams')) {
          console.log(JSON.stringify({ opened: demo.opened, active: [...streams].filter(stream => !stream.writableEnded).length }))
        }
        if (verifySources && command.startsWith('audience-')) slack.setAudience(command.slice(9))
        if (cards && Object.hasOwn(slack.cardPrompts, command)) slack.injectSlackMessage('dm', slack.cardPrompts[command])
        if (cards && command === 'share') slack.injectSlackShare()
        if (cards && command === 'media') slack.injectSlackMedia()
        if (cards && command === 'transfer') slack.injectSlackMessage('dm', slack.editedRequest.before)
        if (cards && command === 'edit') slack.editSlackMessage()
        if (cards && command === 'follow-up') slack.injectSlackMessage('dm', '这样可以吗？')
        if (cards && command === 'look') slack.injectSlackMessage('dm', slack.resentRequest.before)
        if (cards && command === 'resend') slack.resendSlackMessage()
        if (chatTriage && command === 'triage-group') slack.injectTriageGroup()
        // A promise to the owner in the direct message: chat triage records a to-do the owner waits on.
        if (chatTriage && command === 'waiting-dm') slack.injectSlackMessage('dm', chatFixture.waitingText)
        if (chatTriage && command === 'waiting-plan') slack.injectSlackMessage('dm', chatFixture.waitingPlanText)
        if (chatTriage && command === 'waiting-group') slack.injectSlackMessage('group', '<@UDEMO> ' + chatFixture.waitingGroupText)
        if (command === 'receipts') writeFileSync(join(stateDir, 'receipts.json'), JSON.stringify(slack.deliveries))
        if (cards && command === 'judge-log') writeFileSync(join(stateDir, 'judge-requests.json'), JSON.stringify(slack.judgeRequests))
        if (command === 'next-hour' && learn) ledgerClock.elapsed += 3_610_000
        if (command === 'triage-first-party' && demo.triageParty) demo.triageParty = 'first'
        if (command === 'restart') stopping.resolve('restart')
        if (command === 'fail-retire' && verifySources) demo.failRetirement = true
        // Fault injection for the settings re-check: the next writes that turn a pending send into ask fail.
        if (verifySources && (command === 'break-downgrade' || command === 'heal-downgrade')) {
          const intents = daemon.outboundGate().ctx.store
          intents.downgradeToAsk = command === 'heal-downgrade' ? Object.getPrototypeOf(intents).downgradeToAsk
            : () => { throw new Error('Injected: database is locked') }
        }
        // Fault injection for the sweep of pending automatic sends: the Slack source reports itself recovering, so
        // cards whose window elapses wait for the sweep; and claiming the direct message's card fails.
        if (verifySources && (command === 'hold-recovery' || command === 'release-recovery')) {
          const gate = daemon.outboundGate()
          recovering ??= gate.ctx.sourceRecovering
          gate.ctx.sourceRecovering = command === 'hold-recovery' ? () => true : recovering
        }
        if (verifySources && (command === 'break-claim-dm' || command === 'heal-claim')) {
          const intents = daemon.outboundGate().ctx.store
          const claim = Object.getPrototypeOf(intents).claimSubmission
          const dm = 'ref:slack/TDEMO/conversation/' + slack.ledgerRooms[0].id
          intents.claimSubmission = command === 'heal-claim' ? claim : function (intent, ...rest) {
            if (intent.target === dm) throw new Error('Injected: database is locked')
            return claim.call(this, intent, ...rest)
          }
        }
        if (verifySources || learn) console.log(JSON.stringify({ received: command }))
      } catch { console.error('Connect the fixture first') }
    })
    try {
      const reason = await serveWeb(core, stopping)
      if (reason === 'restart') {
        fixtureVault.clear()
        for (const key of ['slack/installation', 'github/account']) {
          const value = daemon.vault.getSecret(key)
          if (value) fixtureVault.set(key, value)
        }
      }
      return reason
    } finally { consoleInput?.close() }
  } finally {
    await daemon.stop()
  }
}

async function startDemo() {
  const demo = {
    streams: new Set(), opened: 0, fixtureVault: new Map(), ledgerClock: new LedgerClock(),
    triageParty: process.argv.find(a => a.startsWith('--triage-party='))?.slice(15),
    failRetirement: false, restarted: false,
  }
  if (verifySources) {
    subscribe('http.server.request.start', ({ request, response }) => {
      if (request.url !== '/api/events' || request.method !== 'GET') return
      demo.opened++
      demo.streams.add(response)
      response.once('close', () => demo.streams.delete(response))
    })
  }
  let stopping = Promise.withResolvers()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stopping.resolve())
  const sourceAdapters = await demoSources(demo)
  while (await run(demo, sourceAdapters, stopping) === 'restart') {
    demo.restarted = true
    stopping = Promise.withResolvers()
  }
}

try {
  await startDemo()
} finally {
  if (provider) await provider.close()
}
