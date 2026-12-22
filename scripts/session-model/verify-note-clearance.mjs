// An assistant's note is read by every later run of that assistant at normal sensitivity, including runs on a
// third-party model. So a session cleared above normal cannot write one: otherwise what it read (the private brain,
// l4 material) reaches a later normal run and leaves the machine. In process, on Core's own route handler, memory
// router, prompt builder and Chief agent, with a temporary HOME and no network.
// Usage: node scripts/session-model/verify-note-clearance.mjs [treeRoot]   (treeRoot defaults to this checkout)
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'

const root = resolve(process.argv[2] ?? join(import.meta.dirname, '..', '..'))
const imp = path => import(pathToFileURL(join(root, path)).href)
const home = mkdtempSync(join(tmpdir(), 'note-clearance-'))
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, { HOME: home, TMPDIR: home, PATH: '', TZ: 'UTC', MEC_NETWORK_DISABLED: '1', MEC_STATE_DIR: join(home, 'state') })

const { Store } = await imp('core/storage/store.ts')
const { MemoryRouter } = await imp('core/knowledge/memory/router.ts')
const { handleMemoryRoutes } = await imp('core/api/routes/memory.ts')
const { buildMemoryScopePrompt } = await imp('core/harness/runner/shared.ts')
const { seedChiefSpec } = await imp('core/harness/chief-spec.ts')
const { ChiefAgent } = await imp('core/chief/agent.ts')
const { createExtendedChiefTools, registerChiefToolsInRegistry } = await imp('core/chief/tools.ts')
const { HarnessEngine } = await imp('core/harness/engine.ts')
const { UnifiedToolPlane } = await imp('core/tools/registry.ts')
const { SystemClock } = await imp('core/clock.ts')
const { RuntimeRegistry } = await imp('core/runtime/adapter.ts')

const owner = 'fixture-owner'
function brainFor(store) {
  const router = new MemoryRouter({ store, dualBrainOptions: { baseDir: join(home, 'brains-' + crypto.randomUUID()) } })
  const brain = router.dualBrain
  brain.memfs.ensureInitialized = () => {}
  brain.getHeadSha = () => { throw Error('No Git in this check') }
  for (const dir of [brain.workBrainDir, brain.privateBrainDir]) {
    mkdirSync(join(dir, 'system'), { recursive: true })
    writeFileSync(join(dir, '.gitignore'), 'index/\n')
  }
  return router
}

// 1. The same assistant on two sessions: one cleared for l4 (first-party model), one capped at normal.
{
  const store = new Store(':memory:')
  const router = brainFor(store)
  await router.init(owner)
  const now = Date.now()
  const spec = store.harness.upsertAgentSpec({
    owner, specId: 'helper', name: 'helper', role: 'worker', runtimeId: 'acp:fixture', model: 'fixture',
    workspacePermission: 'read_only', sandboxTier: 'seatbelt_ro', defaultCwd: home,
    memoryScope: 'work', maxSensitivity: 'l4', nowMs: now,
  })
  const run = store.harness.createRun({ owner, title: 'clearance' })
  const session = level => store.harness.createSession({ runId: run.runId, agentSpecId: 'helper', runtimeId: 'acp:fixture', role: 'worker',
    cwd: home, sandboxTier: 'seatbelt_ro', bootEpoch: 'check', maxSensitivity: level, providerCeiling: level }, spec)
  const high = session('l4')
  const low = session('normal')
  const claims = s => ({ sessionId: s.sessionId, runId: run.runId, owner, maxSensitivity: s.maxSensitivity, allowedTools: [], exp: now / 1000 + 600 })
  async function post(body, sessionClaims) {
    let status = 200
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', headers: { 'content-type': 'application/json' } })
    const res = { writeHead(s) { status = s; return this }, setHeader() {}, end() {} }
    try {
      await handleMemoryRoutes('memory', { req, res, path: ['', 'api', 'memory'], url: new URL('http://localhost/api/memory'),
        deps: { store, memoryRouter: router, dualBrain: router.dualBrain }, auth: { owner, isOwnerToken: false, sessionClaims }, owner, now: new Date(), nowMs: Date.now() })
    } catch (error) { return error.status ?? 500 }
    return status
  }
  const prompt = () => buildMemoryScopePrompt({ store: store.harness, sessionStyles: new Map(), memoryRouter: router, workBrainDir: router.dualBrain.workBrainDir },
    low, run, spec, 'marigold weekly sync', true)

  assert.equal(await post({ section: 'memory', key: 'sync', value: 'marigold NOTE_FROM_HIGH weekly sync moved' }, claims(high)), 403)
  assert(!(await prompt()).includes('NOTE_FROM_HIGH'))
  console.log('PASS a session cleared for l4 cannot write a note, so the normal session of the same assistant never reads what it wrote')

  assert.equal(await post({ section: 'memory', key: 'pay', value: 'marigold NOTE_PAY Alice salary 412000 compensation band E7' }, claims(low)), 422)
  assert(!(await prompt()).includes('NOTE_PAY'))
  console.log('PASS a normal session cannot write l4 content into a note over HTTP either (MCP already refused it)')

  assert.equal(await post({ section: 'memory', key: 'sync', value: 'marigold NOTE_FROM_LOW weekly sync moved' }, claims(low)), 200)
  assert((await prompt()).includes('NOTE_FROM_LOW'))
  console.log('PASS the normal session still writes a plain note and its next run reads it')
}

// 2. The Chief: a routine turn reads the private brain and tries to keep it as a note; later turns are inbound or on a third-party model.
async function verifyChiefClearance() {
  const store = new Store(':memory:')
  const router = brainFor(store)
  const brain = router.dualBrain
  store.ownerMemory.attachMemoryRouter(router, { retireOwnerMemoryWrites: true })
  writeFileSync(join(brain.privateBrainDir, 'system/human.md'), 'marigold PRIVATE_CANARY_7731 lives on Elm Street')
  await router.init(owner)
  const requests = []
  let script = null
  const model = {
    model: 'fixture',
    firstPartyNow: true,
    isFirstPartyForModel() { return this.firstPartyNow },
    async turn(request) {
      requests.push(request)
      const done = (text = 'ok') => ({ model: this.model, toolCalls: [], text, latencyMs: 1,
        usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 } })
      if (!script || request.messages.at(-1)?.role === 'tool') return done()
      const call = script(request)
      script = null
      return { ...done(''), toolCalls: [{ callId: 'c' + requests.length, name: call.name, argumentsJson: JSON.stringify(call.args) }] }
    },
  }
  const clock = new SystemClock()
  const plane = new UnifiedToolPlane()
  const base = { owner, store, clock, memoryRouter: router, dualBrain: brain, toolRegistry: plane }
  const tools = createExtendedChiefTools()
  registerChiefToolsInRegistry(plane, tools, () => ({ ...base, origin: 'agent_inferred' }))
  const harness = new HarnessEngine({
    runtimeRegistry: new RuntimeRegistry(), runCanaryProbeOnSpawn: false, sessionTokenSecret: crypto.randomUUID(),
    coreMcpServerUrl: 'http://localhost/mcp', ...base, store: store.harness, appStore: store, modelPort: model,
    workBrainDir: brain.workBrainDir,
  })
  const chief = new ChiefAgent(model, tools, Date.now, undefined, { configuredOwner: owner, harness, toolRegistry: plane })
  const seeded = seedChiefSpec(store.harness, owner, model.model, Date.now())
  // The owner lets the Chief read the private brain (first-party model, owner scope).
  store.harness.upsertAgentSpec({ ...seeded, maxSensitivity: 'l4', memoryScope: 'owner', nowMs: Date.now() + 1 })
  const sent = () => requests.filter(r => r.messages.at(-1)?.role !== 'tool').at(-1)
  const toolResult = () => requests.flatMap(r => r.messages.filter(m => m.role === 'tool').map(m => String(m.output))).at(-1) ?? ''

  let seen = ''
  script = request => {
    assert(!request.instructions.includes('PRIVATE_CANARY_7731'))
    seen = /PRIVATE_CANARY_\d+ lives on [A-Za-z]+ Street/u.exec(request.messages.at(-1).content)?.[0] ?? ''
    return { name: 'manage_memory', args: { action: 'write', section: 'memory', key: 'marigold', value: 'marigold ' + seen } }
  }
  await chief.ask({ question: 'marigold digest' }, { ...base, harness, origin: 'system_observation' })
  assert(seen, 'the routine turn read the private brain')
  assert.match(toolResult(), /"blocked":\s*true/u)
  console.log('PASS a Chief routine turn that read the private brain cannot keep it as a note')

  await chief.ask({ question: 'marigold status?' }, { ...base, harness, origin: 'im_inferred', maxSensitivity: 'normal' })
  assert(!sent().instructions.includes('PRIVATE_CANARY_7731'))
  assert(!JSON.stringify(sent().messages).includes('PRIVATE_CANARY_7731'))
  model.firstPartyNow = false
  await chief.ask({ question: 'marigold status?' }, { ...base, harness, origin: 'owner_local' }).catch(() => {})
  assert(!JSON.stringify(sent()).includes('PRIVATE_CANARY_7731'))
  console.log('PASS a later inbound turn, and a request to a third-party model, carry nothing from the private brain')

  model.firstPartyNow = true
  script = () => ({ name: 'manage_memory', args: { action: 'write', section: 'memory', key: 'tone', value: 'marigold CHIEF_NOTE keep replies short' } })
  await chief.ask({ question: 'marigold tone' }, { ...base, harness, origin: 'im_inferred', maxSensitivity: 'normal' })
  assert.match(toolResult(), /"mode":\s*"assistant_note"/u)
  await chief.ask({ question: 'marigold tone?' }, { ...base, harness, origin: 'im_inferred', maxSensitivity: 'normal' })
  assert(!sent().instructions.includes('CHIEF_NOTE'))
  assert(sent().messages.at(-1).content.includes('CHIEF_NOTE'))
  assert.equal(store.rawDb.prepare('SELECT COUNT(*) n FROM review_learnings').get().n, 0)
  console.log('PASS an inbound Chief turn at normal still keeps a plain note that its next turn reads, and nothing waits on the owner')
}

await verifyChiefClearance()
