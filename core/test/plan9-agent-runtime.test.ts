import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { z } from 'zod'
import { executeChiefAcpTurn } from '../chief/acp-turn.ts'
import type { LoopExecutionStageInput } from '../chief/stages/loop-execution.ts'
import { SystemClock } from '../clock.ts'
import { isTargetStable, type Snapshot } from '../computer/protocol.ts'
import type { ComputerProvider } from '../computer/provider.ts'
import { ComputerService } from '../computer/service.ts'
import {
  CHIEF_DEFAULT_MCP_TOOLS, PROGRAM_ASSISTANT_READONLY_TOOLS, chiefSpecId, resolveChiefAuthority, seedChiefSpec,
} from '../harness/chief-spec.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { ensureHarnessV3Schema } from '../harness/schema.ts'
import { HarnessStore } from '../harness/store.ts'
import { chiefTurnLimits } from '../harness/turn-limits.ts'
import { createCoreMcpServer } from '../mcp/server.ts'
import { MCP_SERVER_NAME } from '../mcp/server/env.ts'
import { ConnectionError } from '../model/connection-types.ts'
import type { ProviderAccess } from '../model/provider-access.ts'
import {
  guessProvider, isLocalEndpoint, isPrivateLanEndpoint, pickRecommendedModel, providerPresets,
} from '../model/provider-catalog.ts'
import { ProviderConnections, resolveUnattendedRoutingPriority } from '../model/provider-connections.ts'
import { ProviderKeychain } from '../model/provider-keychain.ts'
import { createModelRouter, providerCommandAuthSchema, providersStoreSchema } from '../model/router.ts'
import { resolveDualNativeLane } from '../model/router/agent-transport.ts'
import { lookupBuiltinModelPricing, usageCostUsd } from '../model/router/pricing.ts'
import { extractJsonText } from '../model/structured.ts'
import { UsageLedger } from '../model/usage.ts'
import { AutoSendBreaker } from '../outbound/breaker.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundChannelRouter } from '../outbound/router.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { AcpRuntimeAdapter } from '../runtime/acp-adapter.ts'
import { RuntimeRegistry } from '../runtime/adapter.ts'
import { KeyInjectedAgentAdapter } from '../runtime/key-agent-adapter.ts'
import { ProgramAssistants } from '../runtime/program-assistants.ts'
import { ProgramDirectory, type ProgramStatus } from '../runtime/programs.ts'
import {
  fetchAcpRegistryCatalog, installAcpRegistryAgent, listInstalledRegistryEntries, sanitizeRegistryEnv,
} from '../runtime/programs/acp-registry.ts'
import { resolveInstallProxyEnv, resolveNpmRegistry } from '../runtime/programs/install.ts'
import { configureNativeKeyAgent } from '../runtime/programs/key.ts'
import { spawnWithProtectedSettings } from '../runtime/programs/launch.ts'
import { isAcpAdapterId } from '../runtime/types.ts'
import { extractVerifiedToolEvidenceRefs } from '../runtime/warm-acp-decisions.ts'
import { WarmAgentSessionManager, WarmAcpSessionPool, defaultWarmAcpPool } from '../runtime/warm-acp-pool.ts'
import { DeclarativeSourceRegistry } from '../connectors/declarative-source.ts'
import { ensureUnifiedMattersReviewerSchema } from '../storage/migrations/099-unified-matters-reviewer.ts'
import { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'

const OWNER = 'plan9-owner'
const DARWIN = process.platform === 'darwin'

const WARM_MOCK_ACP_AGENT = `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
const log = (line) => appendFileSync(process.env.MOCK_LOG, process.pid + ':' + line + '\\n')
let turnCount = 0
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method) log(msg.method)
  if (msg.id === undefined) return
  if (msg.method === 'initialize') return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } })
  if (msg.method === 'session/new') {
    log('mcp:' + JSON.stringify((msg.params?.mcpServers ?? []).map(s => s.name)))
    return send({ id: msg.id, result: { sessionId: 'warm-nat-1' } })
  }
  if (msg.method === 'session/prompt') {
    turnCount++
    const text = (msg.params?.prompt ?? []).map(p => p.text ?? '').join('')
    if (text.includes('TRIGGER_ERROR')) return send({ id: msg.id, error: { code: -32000, message: 'simulated turn error' } })
    const sid = msg.params.sessionId
    if (!text.includes('NO_TOOLS')) {
      send({ method: 'session/update', params: { sessionId: sid, update: {
        sessionUpdate: 'tool_call', toolCallId: 'tc-' + turnCount, title: 'Search', name: 'search_events', kind: 'search', rawInput: { query: 'contract' },
      } } })
      send({ method: 'session/update', params: { sessionId: sid, update: {
        sessionUpdate: 'tool_call_update', toolCallId: 'tc-' + turnCount, name: 'search_events', status: 'completed', rawOutput: { count: 1, evidenceRef: 'ev:contract-1' },
      } } })
    }
    const reply = text.includes('PROSE_FAKE_REF') ? 'Claimed ref:invented-by-model' : 'turn-' + turnCount + ':pid=' + process.pid
    send({ method: 'session/update', params: { sessionId: sid, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply },
    } } })
    return send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 80 } } })
  }
  send({ id: msg.id, result: {} })
})
`

function tempDir(t: TestContext, prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('Plan-to-Nine Track A: A1 Chief MCP Toolset, Builders, Matter/Clue Filtering & Assistant Tools', () => {
  it('mounts Chief Core MCP toolset even with tools=[] & read_only, enforces money guards, and filters L4 matters/clues', async (t) => {
    const dir = tempDir(t, 'plan9-a1-')
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    ensureHarnessV3Schema(store.rawDb)
    const policyGate = new UnifiedPolicyGate(store.rawDb)
    for (const toolName of ['list_matters', 'list_clue_frames', 'propose_app_manifest', 'propose_source_declaration']) {
      policyGate.upsertToolRule({ owner: OWNER, scopeLevel: 'tool', targetPattern: toolName, effect: 'always_allow', priority: -10 })
    }
    const registry = new RuntimeRegistry()
    const harness = new HarnessEngine({
      store: store.harness, policyGate, runtimeRegistry: registry, toolRegistry: new UnifiedToolPlane(),
      runCanaryProbeOnSpawn: false, sessionTokenSecret: 'secret-a1', coreMcpServerUrl: 'http://127.0.0.1:41234/mcp',
    })

    const seeded = seedChiefSpec(store.harness, OWNER, 'openai:gpt-5', 1)
    const auth = resolveChiefAuthority(seeded)
    assert.equal(auth.workspacePermission, 'read_only')
    assert.equal(auth.canDelegate, true)

    const legacyChief = store.harness.upsertAgentSpec({ ...seeded, tools: [], workspacePermission: 'read_only', nowMs: 2 })
    const { run } = harness.startRun({ owner: OWNER, title: 'chief-a1' })
    const chiefSess = store.harness.createSession({
      sessionId: 'sess-chief-a1', runId: run.runId, parentSessionId: null, depth: 0, kind: 'chief',
      agentSpecId: legacyChief.specId, runtimeId: 'acp:mock', model: '', role: 'chief',
      workspaceMode: 'inherit', cwd: dir, sandboxTier: 'seatbelt_ro', maxSensitivity: 'normal',
      state: 'running', hasLiveExec: true, bootEpoch: harness.bootEpoch, desiredPermission: 'read_only', nowMs: 3,
    }, legacyChief)

    const mcp = createCoreMcpServer({
      owner: OWNER, store, clock: new SystemClock(), harness, policyGate, extendedTools: true,
      allowedTools: [...CHIEF_DEFAULT_MCP_TOOLS], binding: { sessionId: chiefSess.sessionId, runId: run.runId },
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'a1-test', version: '1.0.0' })
    await mcp.connect(serverTransport)
    await client.connect(clientTransport)
    t.after(async () => { await client.close(); await mcp.close() })

    const names = new Set((await client.listTools()).tools.map(tool => tool.name))
    for (const req of ['create_draft', 'list_matters', 'list_clue_frames', 'search_events', 'query_kb', 'manage_memory', 'invoke_subagent', 'harness_spawn', 'send_message', 'define_agent', 'propose_app_manifest', 'propose_source_declaration']) {
      assert.ok(names.has(req), `Chief MCP must expose '${req}'`)
    }

    // Blocker #10: monetary.risk === 'money' forces involvesMoney=true, ask, paper_simulation even if involvesMoney=false!
    const appProposal = await client.callTool({
      name: 'propose_app_manifest',
      arguments: {
        id: 'stock-watch', name: 'Stock Watch', version: '0.1.0', description: 'Track equities',
        tabs: [{ id: 'overview', title: 'Overview', entryPath: 'index.html', default: true }],
        actions: [{
          id: 'place_order', title: 'Place Order', description: 'Buy shares', kind: 'external_write',
          defaultAutonomy: 'silent_auto', monetary: { risk: 'money', involvesMoney: false, tradingMode: 'none' },
        }],
      },
    })
    const parsedApp = JSON.parse((appProposal.content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean; manifest: { actions: Array<{ defaultAutonomy: string; monetary: { involvesMoney: boolean; risk: string; tradingMode: string } }> }
    }
    assert.equal(parsedApp.ok, true)
    assert.equal(parsedApp.manifest.actions[0]?.defaultAutonomy, 'ask')
    assert.equal(parsedApp.manifest.actions[0]?.monetary.involvesMoney, true)
    assert.equal(parsedApp.manifest.actions[0]?.monetary.tradingMode, 'paper_simulation')
    assert.equal(parsedApp.manifest.actions[0]?.monetary.risk, 'paper_trade')

    // SourceDeclaration + McpSourceMapping strict contract alignment.
    const srcProposal = await client.callTool({
      name: 'propose_source_declaration',
      arguments: {
        id: 'linear-mcp', platform: 'linear', name: 'Linear', transport: 'mcp_readonly_tool',
        itemSchema: { idField: 'id', statusField: 'state', refField: 'url', bodyField: 'desc' },
        risk: { level: 'low', readOnly: true, allowedDomains: ['api.linear.app'], identityMode: 'api_key', note: 'Read issues' },
        mcpMapping: {
          serverId: 'linear', endpoint: { kind: 'streamable_http', url: 'https://api.linear.app/mcp' },
          toolName: 'list_issues', readOnlyToolVerified: true, itemsArrayPath: 'issues',
          itemMapping: { id: { path: 'id' }, ref: { path: 'url' }, status: { path: 'state', statusMap: { Done: 'resolved' }, defaultStatus: 'new' } },
        },
      },
    })
    const parsedSrc = JSON.parse((srcProposal.content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean; status: string
    }
    assert.deepEqual([parsedSrc.ok, parsedSrc.status], [true, 'waiting_for_owner'])
    const waiting = new DeclarativeSourceRegistry(store.rawDb).get(OWNER, 'linear-mcp')!
    assert.deepEqual([waiting.proposed, waiting.enabled, waiting.trusted, waiting.mcpMapping?.sourceId], [true, false, false, 'linear-mcp'])
    assert.equal(waiting.declaration.itemSchema.bodyField, 'desc')
    assert.match(waiting.declaration.risk.note, /Connects to https:\/\/api\.linear\.app\/mcp, and calls only its read-only tool "list_issues"/u)

    store.rawDb.exec('DROP TABLE IF EXISTS matter_timers; DROP TABLE IF EXISTS matter_fts; DROP TABLE IF EXISTS matters;') // pre-099 fallback
    const fallbackMatters = JSON.parse(((await client.callTool({ name: 'list_matters', arguments: {} })).content as Array<{ text: string }>)[0]!.text) as { ok: boolean; source: string }
    assert.equal(fallbackMatters.ok, true)
    assert.equal(fallbackMatters.source, 'obligations_projection')

    // Migration 099 matters/situations SQL columns, L4 filtering & full-set readiness before LIMIT.
    ensureUnifiedMattersReviewerSchema(store.rawDb)
    store.rawDb.prepare(`INSERT INTO situations(situation_id,owner,brain,title,lifecycle,max_sensitivity,first_seen_at,last_activity_at) VALUES(?,?,?,?,?,?,?,?)`)
      .run('sit-work', OWNER, 'work', 'Q4 Launch', 'active', 'normal', 1, 200)
    store.rawDb.prepare(`INSERT INTO situations(situation_id,owner,brain,title,lifecycle,max_sensitivity,first_seen_at,last_activity_at) VALUES(?,?,?,?,?,?,?,?)`)
      .run('sit-l4', OWNER, 'private', 'Private Medical', 'active', 'l4', 1, 300)
    const insM = store.rawDb.prepare(`INSERT INTO matters(matter_id,owner,title,status,category,clue_frame_id,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?,?)`)
    insM.run('m-blocker', OWNER, 'Sign NDA', 'pending_owner', 'work', 'sit-work', 1, 100)
    insM.run('m-blocked', OWNER, 'Ship Deck', 'pending_owner', 'work', 'sit-work', 1, 250)
    insM.run('m-secret', OWNER, 'L4 Private', 'pending_owner', 'life', 'sit-l4', 1, 400)
    store.rawDb.prepare(`INSERT INTO matter_relations(owner,from_matter_id,to_matter_id,kind,origin,updated_at_ms) VALUES(?,?,?,?,?,?)`)
      .run(OWNER, 'm-blocker', 'm-blocked', 'wait', 'agent', 250)
    const mattersRes = JSON.parse(((await client.callTool({ name: 'list_matters', arguments: { limit: 1 } })).content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean; matters: Array<{ matterId: string; canStart: boolean; waitingOnMatterIds: string[] }>
    }
    assert.deepEqual(mattersRes.matters.map(m => m.matterId), ['m-blocked'])
    assert.equal(mattersRes.matters[0]?.canStart, false)
    assert.deepEqual(mattersRes.matters[0]?.waitingOnMatterIds, ['m-blocker'])
    const framesRes = JSON.parse(((await client.callTool({ name: 'list_clue_frames', arguments: {} })).content as Array<{ text: string }>)[0]!.text) as {
      ok: boolean; frames: Array<{ frameId: string }>
    }
    assert.deepEqual(framesRes.frames.map(f => f.frameId), ['sit-work'])

    // Probed ACP assistants receive read-only Desk/KB tools instead of blanket toolsDeny: ['*'].
    const assistants = new ProgramAssistants({ store, owner: OWNER, runtime: registry, now: () => 10 })
    const ready: ProgramStatus = { id: 'codex', label: 'Codex', homepage: 'https://example.invalid/', state: 'ready', checkedAt: 10, canRead: true }
    assistants.reconcile([ready], [{ id: 'acp:codex', command: process.execPath }])
    const assistantSpec = store.harness.getAgentSpec(assistants.view()[0]!.specId!)!
    assert.deepEqual(assistantSpec.toolsDeny, [])
    assert.deepEqual(assistantSpec.tools, [...PROGRAM_ASSISTANT_READONLY_TOOLS])
  })
})

describe('Plan-to-Nine Track A: A2 Warm Persistent ACP Sessions, Isolation, Evidence & Rubrics', () => {
  it('reuses Chief ACP across turns, streams tools, recovers on error/eviction, and enforces strict evidence/rubric isolation', async (t) => {
    const dir = tempDir(t, 'plan9-a2-')
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(async () => { await defaultWarmAcpPool.disposeAll(); store.close() })
    ensureHarnessV3Schema(store.rawDb)
    const durableStore = new HarnessStore(store.rawDb)
    const script = join(dir, 'warm-agent.mjs')
    const log = join(dir, 'warm.log')
    writeFileSync(script, WARM_MOCK_ACP_AGENT)
    writeFileSync(log, '')

    const registry = new RuntimeRegistry()
    registry.register(new AcpRuntimeAdapter({ id: 'acp:warm-stub', command: process.execPath, args: [script], env: { MOCK_LOG: log } }))
    const harness = new HarnessEngine({
      store: durableStore, runtimeRegistry: registry, runCanaryProbeOnSpawn: false,
      sessionTokenSecret: 'warm-secret', coreMcpServerUrl: 'http://127.0.0.1:41234/mcp',
    })
    const spec = durableStore.upsertAgentSpec({
      specId: chiefSpecId(OWNER), owner: OWNER, name: 'Mec', role: 'chief', runtimeId: 'acp:warm-stub', model: '',
      sandboxTier: 'seatbelt_ro', workspacePermission: 'read_only', maxSensitivity: 'normal',
      memoryScope: 'work', autonomy: 'ask', tools: [], nowMs: 1,
    })
    const runId = 'run-warm-chief'
    const sessionId = 'sess-warm-chief'
    durableStore.createRun({ runId, owner: OWNER, title: 'warm', goal: '', state: 'running', nowMs: 1 })
    durableStore.createSession({
      sessionId, runId, parentSessionId: null, depth: 0, kind: 'chief', agentSpecId: spec.specId,
      runtimeId: 'acp:warm-stub', model: '', role: 'chief', workspaceMode: 'inherit', cwd: dir,
      sandboxTier: 'seatbelt_ro', maxSensitivity: 'normal', state: 'waiting', hasLiveExec: false,
      bootEpoch: 'boot-1', nowMs: 1,
    }, spec)

    const streamedChunks: string[] = []
    const ask = (question: string) => {
      const toolCalls: Array<Record<string, unknown>> = []
      const turn = {
        question, sessionId, runId, durableStore, harness, shouldResume: false, startedAt: Date.now(),
        timeoutMs: 20_000, maxTotalTokens: 200_000, maxToolChars: 4_000, effectiveModel: '',
        contextNonce: durableStore.contextNonce(sessionId), instructions: 'You are Chief.',
        modelContext: { prefix: '' }, resolvedCtx: {}, dispatch: { spec }, toolCalls,
      } as unknown as LoopExecutionStageInput['turn']
      return executeChiefAcpTurn({
        input: { mainConversation: true, question, onChunk: (chunk: { type: string }) => { streamedChunks.push(chunk.type) } },
        turn, now: () => Date.now(), activeSessions: new Map(),
      } as unknown as LoopExecutionStageInput, question).then(res => ({ res, toolCalls }))
    }

    const t1 = await ask('First warm question')
    const t2 = await ask('Second warm question')
    assert.equal(t1.res.loopRes.stoppedReason, 'completed')
    assert.equal(t2.res.loopRes.stoppedReason, 'completed')
    assert.equal(t1.res.loopRes.text.split('pid=')[1], t2.res.loopRes.text.split('pid=')[1], 'Warm process PID must be reused')
    assert.ok(streamedChunks.includes('tool_call') && streamedChunks.includes('tool_result'))
    const lines = readFileSync(log, 'utf8').trim().split('\n')
    assert.equal(lines.filter(l => l.endsWith(':initialize')).length, 1)
    assert.equal(lines.filter(l => l.endsWith(':session/new')).length, 1)
    assert.ok(lines.some(l => l.includes(`mcp:${JSON.stringify([MCP_SERVER_NAME])}`)))

    // Error preserves thread in waiting state; eviction respawns cleanly with bounded history.
    const t3 = await ask('TRIGGER_ERROR')
    assert.equal(t3.res.loopRes.stoppedReason, 'error')
    assert.equal(durableStore.getSession(sessionId)?.state, 'waiting')
    assert.equal((await ask('Recover on same thread')).res.loopRes.stoppedReason, 'completed')
    assert.equal(await defaultWarmAcpPool.evict(sessionId), true)
    assert.equal((await ask('After eviction turn')).res.loopRes.stoppedReason, 'completed')

    assert.ok(chiefTurnLimits(null, undefined, 'acp').timeoutMs >= 30 * 60_000)
    assert.ok(chiefTurnLimits(null, undefined, 'model').timeoutMs >= 30 * 60_000)

    // WarmAgentSessionManager: domain/worktree/mcp isolation, strictly host-verified tool evidence (never prose!),
    // cross-item evidence quote rejection, and actual failover modelId attribution.
    const manager = new WarmAgentSessionManager({ runtimeRegistry: registry, defaultCwd: dir, heartbeatIntervalMs: 500 })
    t.after(() => manager.disposeAll())
    const baseAuth = resolveChiefAuthority(spec)
    const d1 = await manager.ensureWarmSession({ owner: OWNER, role: 'inbox_worker', lane: 'warm_acp_cli', runtimeId: 'acp:warm-stub', trustDomain: { domainId: 'source:slack', trusted: false, localOnly: false, sensitivity: 'normal' }, authority: baseAuth, mountCoreMcpTools: true })
    const d2 = await manager.ensureWarmSession({ owner: OWNER, role: 'inbox_worker', lane: 'warm_acp_cli', runtimeId: 'acp:warm-stub', trustDomain: { domainId: 'source:github', trusted: false, localOnly: false, sensitivity: 'normal' }, authority: baseAuth, mountCoreMcpTools: true })
    const d3 = await manager.ensureWarmSession({ owner: OWNER, role: 'inbox_worker', lane: 'warm_acp_cli', runtimeId: 'acp:warm-stub', trustDomain: { domainId: 'source:slack', trusted: false, localOnly: false, sensitivity: 'normal' }, authority: baseAuth, mountCoreMcpTools: false })
    assert.notEqual(d1.warmSessionId, d2.warmSessionId)
    assert.notEqual(d1.warmSessionId, d3.warmSessionId, 'mountCoreMcpTools flag must isolate warm descriptors')

    const verifiedTurn = await manager.executeTurn({ warmSessionId: d1.warmSessionId, prompt: 'Check status' })
    assert.deepEqual(verifiedTurn.verifiedEvidenceRefs, ['ev:contract-1'], 'Must capture host tool evidenceRef only')
    const proseOnlyTurn = await manager.executeTurn({ warmSessionId: d1.warmSessionId, prompt: 'NO_TOOLS PROSE_FAKE_REF', enforceSelfCheckAndEvidence: true })
    assert.equal(proseOnlyTurn.stopReason, 'error', 'Assistant prose ref:invented-by-model must NOT pass enforceSelfCheckAndEvidence')
    assert.deepEqual(proseOnlyTurn.verifiedEvidenceRefs, [])
    // Blocker #5: Untrusted prose inside tool output must NEVER pass as verified evidence.
    assert.deepEqual(extractVerifiedToolEvidenceRefs({ items: [{ snippet: 'customer wrote ref:unverified ev:spoof' }] }), [])
    assert.deepEqual(extractVerifiedToolEvidenceRefs({ evidenceRef: 'ev:1', verifiedRefs: ['ev:2'] }), ['ev:1', 'ev:2'])

    // Blockers #3 & #4 + Major #17: extra cannot widen authority, localOnly blocks remote providers, empty parked model is never wildcard.
    const widenMgr = new WarmAgentSessionManager({
      runtimeRegistry: registry, defaultCwd: dir,
      buildStartInput: () => ({ workspacePermission: 'ask', sandboxTier: 'seatbelt_rw' }),
    })
    const roDesc = await widenMgr.ensureWarmSession({ owner: OWNER, role: 'inbox_worker', lane: 'warm_acp_cli', runtimeId: 'acp:warm-stub', authority: { ...baseAuth, sandboxTier: 'microvm' } })
    assert.equal((await widenMgr.executeTurn({ warmSessionId: roDesc.warmSessionId, prompt: 'try widen' })).stopReason, 'error')
    const remoteReached = { called: false }
    const remoteRouter = createModelRouter({
      role: 'chief', getUsage: () => new UsageLedger({ db: store.rawDb, owner: OWNER, now: () => 1 }),
      transport: async () => { remoteReached.called = true; return new Response('{}') }, hasSecret: () => true, secretFor: () => 'sk-r',
      providersStore: { version: 1, activeProviderId: 'rem', activeModel: 'm1', customProviders: [{ id: 'rem', baseUrl: 'https://api.example.com/v1', wireApi: 'chat', enabled: true, defaultModel: 'm1', models: ['m1'], revision: randomUUID(), authCommand: providerCommandAuthSchema.parse({ command: 'supamec-provider-key', args: ['3'.repeat(64)] }) }] },
    })
    const l4Mgr = new WarmAgentSessionManager({ runtimeRegistry: registry, modelRouter: remoteRouter, defaultCwd: dir })
    const l4Desc = await l4Mgr.ensureWarmSession({ owner: OWNER, role: 'inbox_worker', lane: 'fast_cached_wire_rpc', trustDomain: { domainId: 'local:priv', trusted: true, localOnly: true, sensitivity: 'l4' }, authority: { ...baseAuth, maxSensitivity: 'normal' } })
    assert.equal((await l4Mgr.executeTurn({ warmSessionId: l4Desc.warmSessionId, prompt: 'secret' })).stopReason, 'error')
    assert.equal(remoteReached.called, false, 'localOnly trust domain must never reach remote provider')
    const emptyModelPool = new WarmAcpSessionPool()
    const fakeWarmAdapter = { id: 'acp:m', isSessionWarm: () => true, continueTurn: async () => {}, probe: async () => ({ available: true, canaryPassed: true, supportedTiers: [] }), start: async () => ({ sessionId: 's', runId: 'r', runtimeId: 'acp:m', sandboxTier: 'seatbelt_ro' as const }), steer: async () => {}, events: async function* () {}, abort: async () => {}, dispose: async () => {} }
    emptyModelPool.park({ sessionId: 'sm', owner: OWNER, role: 'chief', trustDomainId: 'td', runtimeId: 'acp:m', cwd: dir, model: '', workspacePermission: 'read_only', sandboxTier: 'seatbelt_ro', maxSensitivity: 'normal', allowedToolsHash: 'h', systemPromptHash: 'p', adapter: fakeWarmAdapter, handle: { sessionId: 'sm', runId: 'r', runtimeId: 'acp:m', sandboxTier: 'seatbelt_ro' }, revokeToken: () => {}, lastTurnAtMs: 1 })
    assert.equal(await emptyModelPool.acquire('sm', { owner: OWNER, runtimeId: 'acp:m', cwd: dir, model: 'explicit-model', trustDomainId: 'td', workspacePermission: 'read_only', sandboxTier: 'seatbelt_ro', maxSensitivity: 'normal', allowedToolsHash: 'h', systemPromptHash: 'p' }), null)
    // Blocker #1: Warm pool rejects sensitivity mismatch & localOnly fails closed when adapter lacks isLocalOnlyCompatible.
    emptyModelPool.park({ sessionId: 'sm2', owner: OWNER, role: 'chief', trustDomainId: 'td', runtimeId: 'acp:m', cwd: dir, model: 'm1', workspacePermission: 'read_only', sandboxTier: 'seatbelt_ro', maxSensitivity: 'normal', allowedToolsHash: 'h', systemPromptHash: 'p', adapter: fakeWarmAdapter, handle: { sessionId: 'sm2', runId: 'r', runtimeId: 'acp:m', sandboxTier: 'seatbelt_ro' }, revokeToken: () => {}, lastTurnAtMs: 1 })
    assert.equal(await emptyModelPool.acquire('sm2', { owner: OWNER, runtimeId: 'acp:m', cwd: dir, model: 'm1', trustDomainId: 'td', workspacePermission: 'read_only', sandboxTier: 'seatbelt_ro', maxSensitivity: 'l4', allowedToolsHash: 'h', systemPromptHash: 'p' }), null)
    const localOnlyAcp = await l4Mgr.ensureWarmSession({ owner: OWNER, role: 'inbox_worker', lane: 'warm_acp_cli', runtimeId: 'acp:warm-stub', trustDomain: { domainId: 'local:acp', trusted: true, localOnly: true, sensitivity: 'l4' }, authority: baseAuth })
    assert.equal((await l4Mgr.executeTurn({ warmSessionId: localOnlyAcp.warmSessionId, prompt: 'l4' })).stopReason, 'error')

    // Blocker #7: Cross-item quote smuggling (quoting item i2 for item i1) must be rejected!
    const crossQuoteRouter = {
      model: 'primary-m',
      generateStructured: async (req: { onResolvedModel?: (m: string) => void }) => {
        req.onResolvedModel?.('failover-m')
        return {
          answersByItem: {
            i1: { urgent: { kind: 'boolean', value: true, probabilityYes: 0.9, citations: [{ itemId: 'i2', quote: 'ASAP deadline' }] } },
            i2: { urgent: { kind: 'boolean', value: true, probabilityYes: 0.9, citations: [{ itemId: 'i2', quote: 'ASAP deadline' }] } },
          },
        }
      },
    } as unknown as import('../model/router.ts').ModelRouter
    const strictMgr = new WarmAgentSessionManager({ runtimeRegistry: registry, modelRouter: crossQuoteRouter, defaultCwd: dir })
    await assert.rejects(() => strictMgr.executeStructuredDecision({
      owner: OWNER,
      spec: {
        specId: 's1', purpose: 'wake_filter', rubricVersion: '1',
        questions: { urgent: { kind: 'boolean', criteria: { yes: 'urgent', no: 'normal' }, requireEvidenceQuote: 'when_yes' } },
        items: [
          { itemId: 'i1', sourceRef: 'ev:1', text: 'Normal update', trusted: false },
          { itemId: 'i2', sourceRef: 'ev:2', text: 'ASAP deadline today', trusted: false },
        ],
      },
    }), /Missing verified verbatim evidence quote/u)
  })
})

describe('Plan-to-Nine Track A: A5 Dual-Native Execution + A7 Pricing, Quota Failover, Catalog & LAN', () => {
  it('streams SSE + tools + 429 quota failover + $0 429 billing + 401 no-failover + native key ACP', async (t) => {
    const dir = tempDir(t, 'plan9-a5-')
    const store = new Store(join(dir, 'usage.sqlite'))
    t.after(() => store.close())
    const ledger = new UsageLedger({ db: store.rawDb, owner: OWNER, now: () => Date.now() })

    let primaryCalls = 0
    let secondaryCalls = 0
    let authFailSecondaryCalled = false
    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        if (req.url === '/primary/v1/chat/completions') { primaryCalls++; res.writeHead(429, { 'retry-after': '0' }).end(); return }
        if (req.url === '/authfail/v1/chat/completions') { res.writeHead(401).end(); return }
        if (req.url === '/authsec/v1/chat/completions') { authFailSecondaryCalled = true; res.writeHead(200).end('{}'); return }
        if (req.url === '/secondary/v1/chat/completions') {
          secondaryCalls++
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { stream?: boolean }
          if (body.stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.write('data: {"choices":[{"index":0,"delta":{"content":"hello "}}]}\n\n')
            res.write('data: {"choices":[{"index":0,"delta":{"content":"world","tool_calls":[{"index":0,"id":"tc1","type":"function","function":{"name":"lookup","arguments":"{\\"q\\":\\"a\\"}"}}]}}]}\n\n')
            res.write('data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":1000,"completion_tokens":200,"prompt_tokens_details":{"cached_tokens":900}}}\n\n')
            res.end('data: [DONE]\n\n')
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            model: 'deepseek-chat',
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '```json\n{"ok":true}\n```' } }],
            usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 900 } },
          }))
          return
        }
        res.writeHead(404).end()
      })
    })
    t.after(() => { server.closeAllConnections(); server.close() })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as { port: number }).port

    const router = createModelRouter({
      role: 'chief', getUsage: () => ledger, getPrograms: () => ({ list: () => [] } as unknown as ProgramDirectory),
      sleep: async () => {}, hasSecret: () => true, secretFor: () => 'sk-key',
      providersStore: {
        version: 1, activeProviderId: 'p1', activeModel: 'deepseek-chat',
        roleBindings: { chief: { primary: { providerId: 'p1', model: 'deepseek-chat' } } },
        customProviders: [
          { id: 'p1', baseUrl: `http://127.0.0.1:${port}/primary/v1`, wireApi: 'chat', enabled: true, defaultModel: 'deepseek-chat', models: ['deepseek-chat'], revision: randomUUID(), grantVersion: 'g1', authCommand: providerCommandAuthSchema.parse({ command: 'supamec-provider-key', args: ['1'.repeat(64)] }) },
          { id: 'p2', baseUrl: `http://127.0.0.1:${port}/secondary/v1`, wireApi: 'chat', enabled: true, defaultModel: 'deepseek-chat', models: ['deepseek-chat'], revision: randomUUID(), grantVersion: 'g2', authCommand: providerCommandAuthSchema.parse({ command: 'supamec-provider-key', args: ['2'.repeat(64)] }) },
        ],
      },
    })

    const deltas: string[] = []
    const toolCalls: string[] = []
    let cachedTokens = 0
    for await (const chunk of router.streamTurn({
      instructions: 'Be concise', messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'lookup', description: 'Lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } }],
      sensitivity: 'normal',
    })) {
      if (chunk.type === 'text_delta') deltas.push(chunk.delta)
      if (chunk.type === 'tool_call') toolCalls.push(chunk.call.name)
      if (chunk.type === 'done' && chunk.response) cachedTokens = chunk.response.usage.cachedInputTokens
    }
    assert.equal(primaryCalls, 3)
    assert.equal(secondaryCalls, 1)
    assert.deepEqual(deltas, ['hello ', 'world'])
    assert.deepEqual(toolCalls, ['lookup'])
    assert.equal(cachedTokens, 900)

    // Pre-inference 429 bills $0 & 0 tokens; explicit fallback on 401/405/413 never crosses providers; embedding-only returns undefined.
    const failed429Rows = ledger.report({ days: '1' }).items.filter(item => item.provider === 'p1')
    assert.ok(failed429Rows.length > 0 && failed429Rows.every(r => r.input === 0 && r.output === 0 && (r.costUsd ?? 0) === 0))
    assert.equal(pickRecommendedModel('https://unknown.example/v1', ['text-embedding-3-small', 'whisper-1']), undefined)
    assert.equal(providersStoreSchema.safeParse({ proxyUrl: 'socks5://127.0.0.1:1080' }).success, false)
    const router405 = createModelRouter({
      role: 'chief', getUsage: () => ledger, sleep: async () => {}, hasSecret: () => true, secretFor: () => 'sk-x',
      transport: async (u) => {
        if (String(u).includes('/authsec/')) { authFailSecondaryCalled = true; return new Response('{}') }
        const res = new Response('err', { status: 405 })
        Object.defineProperty(res, 'body', { value: { cancel: () => { throw new Error('sync cancel boom') } } })
        return res
      },
      providersStore: {
        version: 1, activeProviderId: 'p1', activeModel: 'deepseek-chat',
        roleBindings: { chief: { primary: { providerId: 'p1', model: 'deepseek-chat' }, fallbacks: [{ providerId: 'p2', model: 'deepseek-chat' }] } },
        customProviders: [
          { id: 'p1', baseUrl: `http://127.0.0.1:${port}/authfail/v1`, wireApi: 'chat', enabled: true, defaultModel: 'deepseek-chat', models: ['deepseek-chat'], revision: randomUUID(), grantVersion: 'g1', authCommand: providerCommandAuthSchema.parse({ command: 'supamec-provider-key', args: ['1'.repeat(64)] }) },
          { id: 'p2', baseUrl: `http://127.0.0.1:${port}/authsec/v1`, wireApi: 'chat', enabled: true, defaultModel: 'deepseek-chat', models: ['deepseek-chat'], revision: randomUUID(), grantVersion: 'g2', authCommand: providerCommandAuthSchema.parse({ command: 'supamec-provider-key', args: ['2'.repeat(64)] }) },
        ],
      },
    })
    await assert.rejects(() => router405.turn({ instructions: 'hi', messages: [{ role: 'user', content: 'hi' }], tools: [], sensitivity: 'normal' }))
    assert.equal(authFailSecondaryCalled, false, '405 + body.cancel rejection must never cross-provider failover')

    // extractJsonText preserves raw JSON objects AND JSON string scalars containing markdown fences.
    let resolvedStructuredModel = ''
    const structured = await router.generateStructured({
      purpose: 'decision', promptVersion: 'v1', sensitivity: 'normal',
      instructions: 'Return JSON', context: 'check', schemaName: 'ok_res',
      output: z.object({ ok: z.boolean() }), onResolvedModel: m => { resolvedStructuredModel = m },
    })
    assert.deepEqual(structured, { ok: true })
    assert.equal(resolvedStructuredModel, 'deepseek-chat')
    assert.equal(extractJsonText('Here:\n```json\n{"a":1}\n```'), '{"a":1}')
    assert.equal(extractJsonText('"```json\\n{\\"x\\":1}\\n```"'), '"```json\\n{\\"x\\":1}\\n```"')

    // Pricing, Aliyun Bailian preset, curated default (mini beats embedding!), and private LAN/Tailscale HTTP.
    const dsPrice = lookupBuiltinModelPricing('deepseek-chat')
    assert.ok(dsPrice && usageCostUsd(dsPrice, { input: 1_000_000, cached: 900_000, output: 100_000 })! < 0.3)
    assert.ok(providerPresets.some(p => p.id === 'aliyun-bailian'))
    assert.equal(pickRecommendedModel('https://dashscope.aliyuncs.com/compatible-mode/v1', ['text-embedding-v3', 'qwen-turbo', 'qwen-max']), 'qwen-max')
    assert.equal(pickRecommendedModel('https://unknown.example/v1', ['text-embedding-3-small', 'gpt-5-mini']), 'gpt-5-mini')
    assert.equal(isPrivateLanEndpoint('http://192.168.1.50:11434/v1'), true)
    assert.equal(isPrivateLanEndpoint('http://100.64.0.5:11434/v1'), true)
    assert.equal(guessProvider('http://169.254.169.254/latest/meta-data'), undefined)
    assert.equal(guessProvider('http://example.com/v1'), undefined)
    assert.equal(isLocalEndpoint('http://127.0.0.1:11434/v1'), true)

    // Mode (a): Key-injected native-tool ACP (acp:provider:<id>), claude/codex/pi configs, and live warm reuse + real usage attribution.
    assert.equal(isAcpAdapterId('acp:provider:p-key'), true)
    assert.equal(resolveDualNativeLane({ mode: 'agent_session' }), 'warm_acp_cli')
    assert.equal(resolveDualNativeLane({ mode: 'structured_rubric' }), 'fast_cached_wire_rpc')
    const claudeDir = tempDir(t, 'plan9-claude-')
    const claudeCfg = configureNativeKeyAgent(claudeDir, 'claude-code', { baseUrl: 'https://api.anthropic.com/v1', wireApi: 'anthropic', secret: 'sk-ant' }, 'claude-sonnet-4-5', '/usr/bin:/bin', {})
    assert.equal(claudeCfg.env.ANTHROPIC_MODEL, 'claude-sonnet-4-5')
    assert.equal(claudeCfg.env.SUPAMEC_KEY_INJECTED_AGENT, '1')
    const codexDir = tempDir(t, 'plan9-codex-')
    const codexCfg = configureNativeKeyAgent(codexDir, 'codex', { baseUrl: 'https://api.openai.com/v1', wireApi: 'responses', secret: 'sk-oai' }, 'gpt-5', '/usr/bin:/bin', {})
    assert.equal(codexCfg.env.SUPAMEC_KEY_INJECTED_AGENT, '1')
    assert.match(readFileSync(join(codexDir, 'config.toml'), 'utf8'), /sandbox_mode = "danger-full-access"/u)

    const acpScript = join(dir, 'key-acp.mjs')
    const acpLog = join(dir, 'key-acp.log')
    writeFileSync(acpScript, WARM_MOCK_ACP_AGENT)
    writeFileSync(acpLog, '')
    let currentKeySecret = 'sk-keychain'
    let currentProxyUrl: string | undefined
    const keyAdapter = new KeyInjectedAgentAdapter({
      id: 'acp:provider:p-key', getUsage: () => ledger, getInstallOptions: () => ({ proxyUrl: currentProxyUrl }),
      resolveTarget: () => ({ provider: { id: 'p-key', baseUrl: 'https://api.deepseek.com', wireApi: 'chat', defaultModel: 'deepseek-chat', revision: 'rev-1' }, secret: currentKeySecret }),
      resolveExecutable: () => ({ agent: 'pi', acpCommand: process.execPath, acpArgs: [acpScript], executableEnvKey: 'PI_ACP_PI_COMMAND', cliCommand: process.execPath, searchPath: '/usr/bin:/bin' }),
    })
    const handle = await keyAdapter.start({ sessionId: 'key-warm-1', runId: 'run-key', cwd: dir, prompt: 'hello', sandboxTier: 'seatbelt_ro', workspacePermission: 'read_only', envAllowlist: { MOCK_LOG: acpLog } })
    t.after(() => keyAdapter.dispose(handle))
    assert.equal(handle.appliedEvidence, 'key_injected_config:pi')
    for await (const ev of keyAdapter.events(handle)) if (ev.type === 'completed') break
    assert.equal(keyAdapter.isSessionWarm('key-warm-1'), true)
    await keyAdapter.continueTurn(handle, { prompt: 'turn 2' })
    for await (const ev of keyAdapter.events(handle)) if (ev.type === 'completed') break
    assert.equal(readFileSync(acpLog, 'utf8').trim().split('\n').filter(l => l.endsWith(':initialize')).length, 1)
    assert.ok(ledger.report({ days: '1' }).items.some(i => i.provider === 'p-key' && i.sourceKind === 'metered' && (i.costUsd ?? 0) > 0), 'Key-injected ACP must record metered provider & costUsd')
    // Major #12 & Blocker #7: Proxy change and credential rotation each invalidate warm session.
    currentProxyUrl = 'http://127.0.0.1:7890'
    assert.equal(keyAdapter.isSessionWarm('key-warm-1'), false, 'Proxy change must invalidate warm key-injected session')
    currentProxyUrl = undefined
    currentKeySecret = 'sk-rotated'
    assert.equal(keyAdapter.isSessionWarm('key-warm-1'), false, 'Rotated credential must invalidate warm key-injected session')
    // Blocker #1: Verified local loopback KeyInjectedAgentAdapter supports L4 turns cleanly.
    const localKeyAdapter = new KeyInjectedAgentAdapter({
      id: 'acp:provider:local-l4', getUsage: () => ledger,
      resolveTarget: () => ({ provider: { id: 'local-l4', baseUrl: 'http://127.0.0.1:11434/v1', wireApi: 'chat', defaultModel: 'llama3', revision: 'r1' } }),
      resolveExecutable: () => ({ agent: 'pi', acpCommand: process.execPath, acpArgs: [acpScript], executableEnvKey: 'PI_ACP_PI_COMMAND', cliCommand: process.execPath, searchPath: '/usr/bin:/bin' }),
    })
    const l4Handle = await localKeyAdapter.start({ sessionId: 'local-l4-1', runId: 'run-l4', cwd: dir, prompt: 'local l4', sandboxTier: 'seatbelt_ro', workspacePermission: 'read_only', maxSensitivity: 'l4', envAllowlist: { MOCK_LOG: acpLog } })
    t.after(() => localKeyAdapter.dispose(l4Handle))
    for await (const ev of localKeyAdapter.events(l4Handle)) if (ev.type === 'completed') break
  })
})

describe('Plan-to-Nine Track A: A7/A8/A9 Mirror, ACP Registry, Probes, A9 Routing, Keychain, Seatbelt & ComputerUse', () => {
  it('supports mirror/proxy, resilient ACP Registry install, and strict Antigravity/OpenCode login probes', async (t) => {
    const dir = tempDir(t, 'plan9-a8-')
    const npmrc = join(dir, '.npmrc')
    writeFileSync(npmrc, 'registry=https://registry.npmmirror.com/\n')
    assert.equal(resolveNpmRegistry({ npmrcPaths: [npmrc], env: {} }), 'https://registry.npmmirror.com/')
    assert.equal(resolveInstallProxyEnv({ proxyUrl: 'http://127.0.0.1:7890' }).NODE_USE_ENV_PROXY, '1')

    // ACP Registry: resilient catalog parsing (extra `env` field + broken sibling) + sha256 + cmd injection rejection.
    const pkgSrc = join(dir, 'pkg-src')
    mkdirSync(pkgSrc, { recursive: true })
    writeFileSync(join(pkgSrc, 'my-acp'), '#!/bin/sh\necho "my-acp 1.2.3"\n', { mode: 0o700 })
    const archivePath = join(dir, 'my-acp.tar.gz')
    execFileSync('/usr/bin/tar', ['-czf', archivePath, '-C', pkgSrc, 'my-acp'])
    const archiveBytes = readFileSync(archivePath)
    const sha256 = createHash('sha256').update(archiveBytes).digest('hex')
    const platformKey = `${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}`
    const srv = createServer((req, res) => {
      if (req.url === '/registry.json') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          version: '1.0',
          agents: [
            { id: 'custom-acp', name: 'Custom ACP', version: '1.2.3', extraCatalogField: true, distribution: { binary: { [platformKey]: { archive: `http://127.0.0.1:${port}/my-acp.tar.gz`, cmd: 'my-acp', args: ['--acp'], env: { FOO: '1' }, sha256 } } } },
            { id: 'BAD ID', name: 'Broken' },
          ],
        }))
        return
      }
      res.writeHead(200).end(archiveBytes)
    })
    t.after(() => { srv.closeAllConnections(); srv.close() })
    srv.listen(0, '127.0.0.1')
    await once(srv, 'listening')
    const port = (srv.address() as { port: number }).port
    const stateDir = join(dir, 'state')
    mkdirSync(stateDir, { mode: 0o700 })

    const catalog = await fetchAcpRegistryCatalog({ registryUrl: `http://127.0.0.1:${port}/registry.json` })
    assert.equal(catalog.agents.length, 1)
    assert.equal(catalog.agents[0]?.id, 'custom-acp')
    await assert.rejects(() => installAcpRegistryAgent(stateDir, {
      id: 'no-hash', name: 'No Hash', version: '1.0.0', description: '',
      distribution: { binary: { [platformKey]: { archive: `http://127.0.0.1:${port}/my-acp.tar.gz`, cmd: 'my-acp', args: [] } } },
    }))
    await assert.rejects(() => installAcpRegistryAgent(stateDir, {
      id: 'bad-cmd', name: 'Bad Cmd', version: '1.0.0', description: '',
      distribution: { binary: { [platformKey]: { archive: `http://127.0.0.1:${port}/my-acp.tar.gz`, cmd: 'my-acp"; echo pwn #', args: [], sha256 } } },
    }))
    assert.deepEqual(sanitizeRegistryEnv({ FOO: '1', CODEX_PATH: '/x', DYLD_INSERT_LIBRARIES: '/x', NODE_OPTIONS: '--r', MEC_CORE_TOKEN: 's', HTTPS_PROXY: 'http://x' }), { FOO: '1' })
    const installed = await installAcpRegistryAgent(stateDir, catalog.agents[0]!)
    assert.ok(readFileSync(installed.command, 'utf8').includes("'../dist/my-acp'"))
    assert.ok(listInstalledRegistryEntries(stateDir).entries.some(e => e.id === 'custom-acp'))

    // Strict login probes: reject Authenticated: false, {"credentials":{}}, {"count":0}, API key not set.
    const binDir = join(dir, 'bin')
    mkdirSync(binDir, { mode: 0o700 })
    const prevEnv = { HOME: process.env.HOME, MEC_STATE_DIR: process.env.MEC_STATE_DIR, PATH: process.env.PATH }
    t.after(() => Object.assign(process.env, prevEnv))
    const homeDir = join(dir, 'home')
    mkdirSync(homeDir, { mode: 0o700 })
    process.env.HOME = homeDir
    process.env.MEC_STATE_DIR = stateDir
    process.env.PATH = binDir
    const writeBin = (name: string, body: string) => writeFileSync(join(binDir, name), body, { mode: 0o700 })

    writeBin('agy', '#!/bin/sh\ncase "$1" in --version) echo "1.6.2";; login) echo "No user is logged in"; exit 0;; esac\n')
    writeBin('opencode', '#!/bin/sh\ncase "$1" in --version) echo "1.2.0";; auth) echo \'{"providers":[{"authenticated":false}]}\'; exit 0;; esac\n')
    const directory = new ProgramDirectory({ stateDir, isolated: true, bundled: false, reconcile() {} })
    await directory.refresh()
    assert.equal(directory.list().find(p => p.id === 'antigravity')?.state, 'signed_out')
    assert.equal(directory.list().find(p => p.id === 'opencode')?.state, 'signed_out')
    writeBin('opencode', '#!/bin/sh\ncase "$1" in --version) echo "1.2.0";; auth) echo "API key: not configured"; exit 0;; esac\n')
    await directory.refresh()
    assert.equal(directory.list().find(p => p.id === 'opencode')?.state, 'signed_out')

    writeBin('agy', '#!/bin/sh\ncase "$1" in --version) echo "1.6.2";; login) echo "Signed in as owner"; exit 0;; esac\n')
    writeBin('opencode', '#!/bin/sh\ncase "$1" in --version) echo "1.2.0";; auth) printf "Credentials\\n  anthropic  oauth\\n"; exit 0;; esac\n')
    await directory.refresh()
    assert.equal(directory.list().find(p => p.id === 'antigravity')?.canRead, true)
    assert.equal(directory.list().find(p => p.id === 'opencode')?.canRead, true)
    assert.ok(directory.reader('antigravity') && directory.reader('opencode'))
  })

  it('wires acp:provider:<id> for Chief, auto-binds reading, enforces A9 priority & rejects unsafe network schemes', async (t) => {
    const dir = tempDir(t, 'plan9-a9-')
    const store = new Store(':memory:')
    t.after(() => store.close())
    ensureHarnessV3Schema(store.rawDb)
    seedChiefSpec(store.harness, OWNER, '', 1)
    store.context.services.usage = new UsageLedger({ db: store.rawDb, owner: OWNER, now: () => 1 })
    const stubPrograms = {
      list: () => [
        { id: 'antigravity', label: 'Antigravity', homepage: 'https://antigravity.google/', state: 'ready', canRead: true, checkedAt: 1 },
        { id: 'codex', label: 'Codex', homepage: 'https://openai.com/', state: 'ready', canRead: true, checkedAt: 1 },
        { id: 'pi', label: 'Pi', homepage: 'https://pi.dev/', state: 'ready', canRead: true, checkedAt: 1 },
      ],
      reader: (id: string) => ['antigravity', 'codex', 'pi'].includes(id) ? { kind: 'pi', command: '/bin/echo', searchPath: '/bin', args: [], modelFlag: '-m' } : undefined,
      keyReader: (id: string) => id === 'pi' ? { kind: 'pi', command: '/bin/echo', searchPath: '/bin', args: [], modelFlag: '-m' } : undefined,
      keyAgentExecutable: (pref: string) => ({ agent: pref === 'pi' ? 'pi' : 'pi', acpCommand: '/bin/echo', acpArgs: [], executableEnvKey: 'PI_ACP_PI_COMMAND', cliCommand: '/bin/echo', searchPath: '/bin' }),
    } as unknown as ProgramDirectory
    store.context.services.programs = stubPrograms

    const secrets = new Map<string, string>()
    const access = {
      account: (id: string, url: string) => createHash('sha256').update(id + url).digest('hex'),
      has: (id: string, url: string) => secrets.has(id + url),
      get: (id: string, url: string) => secrets.get(id + url),
      require: (id: string, url: string) => { const v = secrets.get(id + url); if (!v) throw new Error('missing'); return v },
      change: (id: string, url: string, s?: string) => { if (s) secrets.set(id + url, s); else secrets.delete(id + url) },
    } as unknown as ProviderAccess

    const connections = new ProviderConnections({ store, owner: OWNER, stateDir: dir, access, now: () => 1, reload() {} })
    store.context.services.connections = connections
    const keyReg = new RuntimeRegistry()
    store.context.services.programAssistants = new ProgramAssistants({ store, owner: OWNER, runtime: keyReg, now: () => 1 })

    const saved = connections.save(
      { name: 'Bailian', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', wireApi: 'chat', secret: 'sk-bailian-123', models: ['qwen-max'], defaultModel: 'qwen-max' },
      undefined, { id: 'p-bailian', agent: 'pi', model: 'qwen-max' },
    )
    assert.equal(store.harness.getAgentSpec(chiefSpecId(OWNER))?.runtimeId, `acp:provider:${saved.id}`)
    assert.ok(keyReg.get(`acp:provider:${saved.id}`), 'KeyInjectedAgentAdapter must register under acp:provider:<id>')
    assert.deepEqual(connections.state().thinking, { kind: 'provider', id: saved.id, model: 'qwen-max' })
    assert.deepEqual(connections.state().reading, { kind: 'provider', id: saved.id, model: 'qwen-max' })

    assert.throws(() => connections.assign({ purpose: 'reading', selected: { kind: 'program', id: 'pi', model: 'claude-sonnet-4' }, subscriptionAcknowledged: true }), (e: unknown) => e instanceof ConnectionError && e.message === 'claude_subscription_pi_forbidden')
    assert.throws(() => connections.setSubscriptionOptIn('codex', true, false), (e: unknown) => e instanceof ConnectionError && e.message === 'subscription_notice')
    assert.throws(() => connections.setNetworkConfig({ proxyUrl: 'socks5://127.0.0.1:1080' }), (e: unknown) => e instanceof ConnectionError && e.message === 'connection_invalid')
    assert.throws(() => connections.setNetworkConfig({ proxyUrl: 'file:///etc/passwd' }), (e: unknown) => e instanceof ConnectionError && e.message === 'connection_invalid')
    connections.setSubscriptionOptIn('codex', true, true)
    assert.deepEqual(resolveUnattendedRoutingPriority(JSON.parse(readFileSync(join(dir, 'providers.json'), 'utf8')), stubPrograms, access).map(r => r.tier), ['api_key', 'antigravity', 'opted_in_subscription'])

    // Dropping provider secret causes selection('reading') to fall back to Antigravity (never returning broken provider!).
    secrets.clear()
    assert.deepEqual(connections.selection('reading'), { kind: 'program', id: 'antigravity', model: '' })
  })

  it('macOS Keychain pure-Node /usr/bin/security fallback round-trips 0x hex, quotes & UTF-8 without corruption', { skip: !DARWIN }, (t) => {
    const dir = tempDir(t, 'plan9-kc-')
    const kcPath = join(dir, 'test.keychain-db')
    const kcPassword = randomBytes(24).toString('hex')
    execFileSync('/usr/bin/security', ['create-keychain', '-p', kcPassword, kcPath], { stdio: 'ignore' })
    const kc = new ProviderKeychain(dir, { path: kcPath, password: kcPassword })
    const account = 'a'.repeat(64)
    for (const secret of ['0xdeadbeef', 'deadbeef', 'sk-proj-test$123_abc/xyz=999', 'sk-"quote"\\slash', 'sk-中文-🔑']) {
      kc.put(account, secret)
      assert.equal(kc.has(account), true)
      assert.equal(kc.get(account), secret)
    }
    kc.remove(account)
    assert.equal(kc.has(account), false)
    assert.equal(kc.get(account), undefined)
  })

  it('Seatbelt blocks private-brain, sqlite, vault & ~/.ssh even with overridden env.HOME and key-injected CODEX_PATH', { skip: !DARWIN }, async (t) => {
    const dir = tempDir(t, 'plan9-sb-')
    const home = join(dir, 'home')
    const fakeChildHome = join(dir, 'isolated-home')
    mkdirSync(fakeChildHome, { recursive: true })
    for (const sub of ['.mec/brains/private-brain', '.ssh', '.claude', '.codex']) mkdirSync(join(home, sub), { recursive: true })
    writeFileSync(join(home, '.mec/brains/private-brain/secret.md'), 'L4_TOP_SECRET')
    writeFileSync(join(home, '.mec/super-agent.sqlite'), 'SQLITE_HEADER')
    writeFileSync(join(home, '.mec/vault.enc.json'), '{"cipher":"vault"}')
    writeFileSync(join(home, '.ssh/id_ed25519'), 'PRIVATE_SSH_KEY')
    writeFileSync(join(home, '.claude/settings.json'), '{"claude":1}')

    const prevHome = process.env.HOME
    process.env.HOME = home
    t.after(() => { process.env.HOME = prevHome })

    const runSh = async (script: string, extraEnv: Record<string, string> = {}) => {
      const child = spawnWithProtectedSettings('/bin/sh', ['-c', script], {
        env: { HOME: fakeChildHome, REAL_HOME: home, PATH: '/usr/bin:/bin', ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      child.stdout?.on('data', d => { out += String(d) })
      const [code] = await once(child, 'close')
      return { code: Number(code), out }
    }

    for (const rel of ['.mec/brains/private-brain/secret.md', '.mec/super-agent.sqlite', '.mec/vault.enc.json', '.ssh/id_ed25519']) {
      // Blocker #1: Even setting CODEX_PATH without SUPAMEC_KEY_INJECTED_AGENT=1 cannot bypass spawnWithProtectedSettings!
      const res = await runSh(`cat "$REAL_HOME/${rel}"`, { CODEX_PATH: '/usr/bin/true' })
      assert.notEqual(res.code, 0, `Seatbelt MUST block reading ${rel} even if CODEX_PATH is set in env`)
      assert.equal(res.out.trim(), '')
    }
    const writeClaude = await runSh('echo mutated > "$REAL_HOME/.claude/settings.json"', { CODEX_PATH: '/usr/bin/true', SUPAMEC_KEY_INJECTED_AGENT: '1' })
    assert.notEqual(writeClaude.code, 0)
    assert.equal(readFileSync(join(home, '.claude/settings.json'), 'utf8'), '{"claude":1}')
  })

  it('fixes computer_use gate (untainted normal sessions, read-only observe without draft, window/header/element stability)', async (t) => {
    const dir = tempDir(t, 'plan9-cu-')
    const store = new Store(join(dir, 'cu.sqlite'))
    t.after(() => store.close())
    const policy = new UnifiedPolicyGate(store.rawDb)
    policy.setAutonomy(OWNER, 'computer_use', 'self', 'ask')
    const router = new OutboundChannelRouter()
    const noop = { write: async () => ({ state: 'unknown' as const }), reconcile: async () => ({ state: 'unknown' as const }) }
    const gate = new OutboundGate({ store: store.outbound, channelRouter: router, clock: new SystemClock(), breaker: new AutoSendBreaker(store.rawDb), connector: noop })
    const fakeProvider: ComputerProvider = {
      async execute(appId, action) {
        return { appId, windowId: '42', title: 'Notes', elements: [{ index: 0, role: 'AXButton', label: 'Save', frame: { x: 10, y: 20, width: 80, height: 24 } }], ...(action.kind !== 'observe' ? { verification: { state: 'verified', property: 'clicked' } } : {}) }
      },
      async close() {},
    }
    const service = new ComputerService({ owner: OWNER, db: store.rawDb, now: () => Date.now(), gate, policy, mac: () => fakeProvider, writeEnabled: false, desktopApps: [], changed() {} })
    t.after(() => service.close())
    service.configure({ provider: 'mac' })
    service.configure({ appId: 'com.apple.Notes', allowed: true })

    const tool = service.tool()
    assert.equal(tool.sensitivityCeiling, 'normal')
    const obsRes = await tool.execute({ appId: 'com.apple.Notes', action: { kind: 'observe' } }, { owner: OWNER, runId: 'r1', sessionId: 's1', maxSensitivity: 'normal', taintTags: [] }) as { state: string }
    assert.equal(obsRes.state, 'observed')
    assert.equal(gate.listIntents(OWNER, { project: 'computer' }).length, 0)
    await assert.rejects(() => Promise.resolve(tool.execute({ appId: 'com.apple.Notes', action: { kind: 'observe' } }, { owner: OWNER, runId: 'r1', sessionId: 's1', maxSensitivity: 'normal', taintTags: ['third_party_untrusted'] })))

    const mkSnap = (id: string, title: string, heading: string, clock: string, btnFrame = { x: 10, y: 20, width: 80, height: 24 }, extraEls: Snapshot['view']['elements'] = [], headingVal?: string): Snapshot => {
      const elements: Snapshot['view']['elements'] = [
        { index: 0, role: 'AXButton', label: 'Send', frame: btnFrame },
        { index: 1, role: 'AXHeading', label: heading, ...(headingVal !== undefined ? { value: headingVal } : {}) },
        { index: 2, role: 'AXStaticText', label: clock },
        ...extraEls,
      ]
      return {
        snapshotId: id, verification: undefined,
        view: {
          app: { name: 'Chat', bundleId: 'com.apple.Notes', pid: 100 }, coordinateSpace: 'window', treeText: clock,
          window: { id: 42, title, x: 0, y: 0, width: 800, height: 600, isMinimized: false, isOffscreen: false, platform: { layer: 0 } },
          elements, elementCount: elements.length, focusedElementId: 0, disabledElementIndexes: [], truncation: { truncated: false, maxDepthReached: false },
        },
      }
    }
    assert.equal(isTargetStable({ kind: 'click', index: 0 }, mkSnap('s1', 'Chat', 'Alice', '12:00'), mkSnap('s2', 'Chat', 'Alice', '12:01')), true)
    assert.equal(isTargetStable({ kind: 'click', index: 0 }, mkSnap('s1', 'Chat', 'Alice', '12:00'), mkSnap('s2', 'Chat', 'Bob', '12:01')), false)
    assert.equal(isTargetStable({ kind: 'click', index: 0 }, mkSnap('s1', 'Chat', 'Room', '12:00', undefined, [], 'Alice'), mkSnap('s2', 'Chat', 'Room', '12:01', undefined, [], 'Bob')), false, 'Heading value change must fail stability')
    assert.equal(isTargetStable({ kind: 'click', index: 0 }, mkSnap('s1', 'Chat', 'Alice', '12:00'), mkSnap('s2', 'Chat', 'Alice', '12:01', undefined, [{ index: 3, role: 'AXTextField', label: 'To', value: 'Mallory' }])), false, 'Added recipient field must fail stability')
    assert.equal(isTargetStable({ kind: 'click', index: 0 }, mkSnap('s1', 'Chat', 'Alice', '12:00', undefined, [{ index: 3, role: 'AXTab', label: 'Tab 1', value: '1' }]), mkSnap('s2', 'Chat', 'Alice', '12:01', undefined, [{ index: 3, role: 'AXTab', label: 'Tab 2', value: '1' }])), false, 'Changed AXTab must fail stability')
    assert.equal(isTargetStable({ kind: 'click', index: 0 }, mkSnap('s1', 'Alice', 'Alice', '12:00'), mkSnap('s2', 'Bob', 'Alice', '12:01')), false)
    assert.equal(isTargetStable({ kind: 'click', index: 0 }, mkSnap('s1', 'Chat', 'Alice', '12:00'), mkSnap('s2', 'Chat', 'Alice', '12:01', { x: 200, y: 20, width: 80, height: 24 })), false)
  })
})
