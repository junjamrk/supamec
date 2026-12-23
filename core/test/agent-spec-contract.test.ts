import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import {
  agentSpecHttpPatchSchema,
  agentSpecHttpUpsertSchema,
  agentSpecSchema,
  defineAgentToolSchema,
  exportAgentSpecJsonSchema,
  type AgentSpec,
} from '../harness/agent-spec.ts'
import { HarnessEngine, HarnessPolicyError } from '../harness/engine.ts'
import { AgentSpecSyncService } from '../harness/spec-sync.ts'
import { createHarnessTools } from '../harness/tools.ts'
import { createApi } from '../api/router.ts'
import { McpClientHub, parseMcpHubConfig } from '../mcp/client-hub.ts'
import type { ChatModelPort, ChatTurnRequest } from '../ports.ts'
import { RoutineScheduler } from '../proactivity/routines.ts'
import { AsyncEventQueue, RuntimeRegistry, type RuntimeAdapter, type RuntimeEvent, type RuntimeSessionHandle } from '../runtime/adapter.ts'
import { SkillLoader } from '../skills/loader.ts'
import { Store } from '../storage/store.ts'
import { loopbackClient } from './loopback.ts'

const OWNER = 'owner'
const OWNER_TOKEN = 'agent-spec-contract-owner-token'

function isolatedGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function initGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true })
  isolatedGit(repoDir, ['init', '-b', 'main'])
  writeFileSync(join(repoDir, 'README.md'), '# Spec Contract Repo\n', 'utf8')
  isolatedGit(repoDir, ['add', '-A'])
  isolatedGit(repoDir, ['-c', 'user.name=SpecTest', '-c', 'user.email=spec@example.com', 'commit', '-m', 'init'])
}

describe('AgentSpec Single-Source-of-Truth & 30-Field End-to-End Contract', () => {
  it('keeps agentSpecSchema, agent-spec.schema.json, HTTP schemas, and define_agent aligned', () => {
    const schemaKeys = Object.keys(agentSpecSchema.shape).sort()
    const committedJson = JSON.parse(
      readFileSync(join(process.cwd(), 'core', 'harness', 'agent-spec.schema.json'), 'utf8'),
    ) as { definitions?: { AgentSpec?: { properties?: Record<string, unknown> } } }
    const exportedJson = exportAgentSpecJsonSchema() as {
      definitions?: { AgentSpec?: { properties?: Record<string, unknown> } }
    }

    assert.deepEqual(exportedJson, committedJson)
    const jsonKeys = Object.keys(committedJson.definitions?.AgentSpec?.properties ?? {}).sort()
    assert.deepEqual(jsonKeys, schemaKeys)

    // Verify all 30+ canonical fields are present in agentSpecSchema
    for (const expectedKey of [
      'specId', 'owner', 'name', 'role', 'runtimeId', 'model', 'sandboxTier',
      'maxSensitivity', 'systemPrompt', 'tools', 'avatar', 'description',
      'command', 'args', 'workspaceMode', 'defaultCwd', 'workspacePermission',
      'memoryScope', 'autonomy', 'budget', 'toolsDeny', 'mcpServers', 'skills',
      'triggers', 'dailyCheckins', 'effort', 'egress', 'contentSha256',
      'sourcePath', 'deletedAt', 'createdAt', 'updatedAt',
    ]) {
      assert.ok(schemaKeys.includes(expectedKey), `Missing canonical field ${expectedKey}`)
    }

    // HTTP upsert/patch and define_agent tool schemas expose all configurable fields
    for (const key of ['effort', 'egress', 'workspaceMode', 'workspacePermission', 'memoryScope', 'dailyCheckins']) {
      assert.ok(key in agentSpecHttpPatchSchema.shape, `Missing ${key} in agentSpecHttpPatchSchema`)
      assert.ok(key in defineAgentToolSchema.shape, `Missing ${key} in defineAgentToolSchema`)
    }
    assert.equal(agentSpecHttpUpsertSchema.safeParse({ name: 'N', role: 'r', runtimeId: 'internal', effort: 'high' }).success, true)
  })

  it('persists ALL AgentSpec fields across POST/PATCH/export/import -> SQLite + .md -> fresh reload -> spawn()/Runner enforcement', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'agent-spec-e2e-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const workspaceDir = join(dir, 'workspace')
    const globalAgentsDir = join(dir, 'global-agents')
    const wsAgentsDir = join(workspaceDir, '.mec', 'agents')
    initGitRepo(workspaceDir)
    mkdirSync(globalAgentsDir, { recursive: true })
    mkdirSync(wsAgentsDir, { recursive: true })

    // Skill fixture for spec.skills runtime enforcement
    const skillDir = join(workspaceDir, '.agents', 'skills', 'spec-skill')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: spec-skill\ndescription: Skill injected from AgentSpec\n---\nAlways cite line numbers.\n',
      'utf8',
    )

    // Layer 2 (global) & Layer 1 (workspace) .md discovery + Layer 3 packPreset fallback
    writeFileSync(
      join(globalAgentsDir, 'layered-agent.md'),
      [
        '---',
        'spec_id: layered-agent',
        'owner: owner',
        'name: Global Layer Agent',
        'role: reviewer',
        'runtime_id: codex',
        'sandbox_tier: seatbelt_ro',
        'workspace_mode: inherit',
        'effort: low',
        '---',
        'Global layer prompt.',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      join(wsAgentsDir, 'layered-agent.md'),
      [
        '---',
        'spec_id: layered-agent',
        'owner: owner',
        'name: Workspace Layer Agent',
        'role: coder',
        'runtime_id: codex',
        'model: gpt-5.2-codex',
        'sandbox_tier: seatbelt_rw',
        'max_sensitivity: normal',
        'avatar: bot-ws',
        'description: Workspace override agent',
        'command: /usr/local/bin/codex-ws',
        'args:',
        '  - --profile',
        '  - fast',
        'workspace_mode: worktree',
        `default_cwd: ${workspaceDir}`,
        'workspace_permission: workspace_write',
        'memory_scope: shared',
        'send_mode: strict',
        'budget:',
        '  maxTokens: 22222',
        '  maxTurns: 5',
        '  timeoutMs: 15000',
        '  maxCostUsd: 0.75',
        'tools:',
        '  - repo_search',
        '  - file_read',
        'tools_deny:',
        '  - run_shell',
        'mcp_servers:',
        '  - github',
        'skills:',
        '  - spec-skill',
        'triggers:',
        '  - kind: cron',
        '    expr: "0 9 * * 1-5"',
        'daily_checkins: true',
        'effort: max',
        'egress:',
        '  allowed_domains:',
        '    - api.github.com',
        '  secrets:',
        '    - github/token',
        '---',
        'Workspace override system prompt.',
      ].join('\n'),
      'utf8',
    )

    const dbPath = join(dir, 'state.sqlite')
    const store1 = new Store(dbPath)
    const clock = new VirtualClock('2026-12-07T08:00:00.000Z')
    const caps = new Capabilities([], clock, store1, () => {})
    const harness1 = new HarnessEngine({
      store: store1.harness,
      bootEpoch: 'boot_spec_1',
      nowMs: () => clock.now().getTime(),
    })
    const specSync1 = new AgentSpecSyncService({
      store: store1.harness,
      agentsDir: globalAgentsDir,
      workspaceDir,
      defaultOwner: OWNER,
      packPresets: [
        {
          specId: 'layered-agent',
          name: 'Pack Should Be Shadowed',
          role: 'worker',
          runtimeId: 'internal',
          model: '',
          sandboxTier: 'seatbelt_ro',
          maxSensitivity: 'normal',
          systemPrompt: 'Shadowed',
          tools: [],
        },
        {
          specId: 'pack-preset-agent',
          name: 'Pack Preset Agent',
          role: 'researcher',
          runtimeId: 'internal',
          model: 'Aiden/aiu-gpt-6-astra',
          sandboxTier: 'seatbelt_ro',
          maxSensitivity: 'normal',
          systemPrompt: 'Preset prompt.',
          tools: ['query_kb'],
          effort: 'high',
          egress: { allowedDomains: ['docs.example.org'], secrets: [] },
        },
      ],
      nowMs: () => clock.now().getTime(),
    })
    const syncReport = specSync1.syncAll()
    assert.equal(syncReport.errors.length, 0)

    // Verify 3-layer precedence: workspace > global > packPresets
    const layered = store1.harness.getAgentSpec('layered-agent')!
    assert.equal(layered.name, 'Workspace Layer Agent')
    assert.equal(layered.workspaceMode, 'worktree')
    assert.equal(layered.effort, 'max')
    assert.equal(layered.dailyCheckins, true)
    assert.deepEqual(layered.egress, { allowedDomains: ['api.github.com'], secrets: ['github/token'] })
    const packPresetLoaded = store1.harness.getAgentSpec('pack-preset-agent')!
    assert.equal(packPresetLoaded.name, 'Pack Preset Agent')
    assert.equal(packPresetLoaded.effort, 'high')

    const api = createApi(
      store1,
      [],
      caps,
      clock,
      { owner: OWNER, token: OWNER_TOKEN, canView: () => true },
      undefined,
      undefined,
      undefined,
      {
        owner: OWNER,
        authToken: OWNER_TOKEN,
        harness: harness1,
        specSync: specSync1,
      },
    )
    const baseUrl = await api.listen(0)
    const headers = { 'X-MEC-Token': OWNER_TOKEN, 'Content-Type': 'application/json' }

    // HTTP POST /api/harness/specs setting ALL configurable fields
    const postRes = await request(`${baseUrl}/api/harness/specs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        spec_id: 'full-contract-spec',
        name: 'Full Contract Spec',
        role: 'architect',
        runtime_id: 'codex',
        model: 'gpt-5.2-codex',
        sandbox_tier: 'seatbelt_rw',
        max_sensitivity: 'normal',
        system_prompt: 'Initial system prompt.',
        tools: ['repo_search', 'file_read', 'query_kb'],
        avatar: 'avatar-architect',
        description: 'End-to-end 30-field contract spec',
        command: '/usr/local/bin/codex-custom',
        args: ['--sandbox', 'workspace-write'],
        workspace_mode: 'worktree',
        default_cwd: workspaceDir,
        workspace_permission: 'workspace_write',
        memory_scope: 'project:v4',
        autonomy: 'observe',
        budget: { maxTokens: 18_000, maxTurns: 4, timeoutMs: 25_000, maxCostUsd: 0.5 },
        tools_deny: ['query_kb'],
        mcp_servers: ['remote_srv'],
        skills: ['spec-skill'],
        triggers: [{ kind: 'event', event: 'pr.opened' }],
        daily_checkins: true,
        effort: 'high',
        egress: { allowed_domains: ['api.openai.com'], secrets: ['openai/api-key'] },
      }),
    })
    assert.equal(postRes.status, 200)
    const postBody = await postRes.json() as { spec: AgentSpec }
    assert.equal(postBody.spec.specId, 'full-contract-spec')
    assert.equal(postBody.spec.effort, 'high')
    assert.equal(postBody.spec.workspaceMode, 'worktree')
    assert.deepEqual(postBody.spec.egress, { allowedDomains: ['api.openai.com'], secrets: ['openai/api-key'] })

    // HTTP PATCH /api/harness/specs/:id (with matching spec_id in body)
    const patchRes = await request(`${baseUrl}/api/harness/specs/full-contract-spec`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        spec_id: 'full-contract-spec',
        name: 'Full Contract Spec v2',
        system_prompt: 'Updated contract system prompt.',
        effort: 'max',
        args: ['--sandbox', 'workspace-write', '--json'],
        daily_checkins: false,
        egress: { allowedDomains: ['api.github.com', 'api.openai.com'], secrets: ['github/token'] },
      }),
    })
    assert.equal(patchRes.status, 200)
    const patchBody = await patchRes.json() as { spec: AgentSpec }
    assert.equal(patchBody.spec.name, 'Full Contract Spec v2')
    assert.equal(patchBody.spec.effort, 'max')
    assert.equal(patchBody.spec.dailyCheckins, false)
    assert.deepEqual(patchBody.spec.args, ['--sandbox', 'workspace-write', '--json'])
    assert.deepEqual(patchBody.spec.egress, {
      allowedDomains: ['api.github.com', 'api.openai.com'],
      secrets: ['github/token'],
    })

    // GET /export returns markdown containing YAML frontmatter + prompt
    const exportRes = await request(`${baseUrl}/api/harness/specs/full-contract-spec/export`, {
      headers: { 'X-MEC-Token': OWNER_TOKEN },
    })
    assert.equal(exportRes.status, 200)
    const exportBody = await exportRes.json() as { spec_id: string; markdown: string; spec: AgentSpec }
    assert.equal(exportBody.spec_id, 'full-contract-spec')
    assert.ok(exportBody.markdown.includes('effort: max'))
    assert.ok(exportBody.markdown.includes('workspace_mode: worktree'))
    assert.ok(exportBody.markdown.includes('Updated contract system prompt.'))

    // Verify .md file persisted on disk
    const mdPath = join(globalAgentsDir, 'full-contract-spec.md')
    assert.equal(existsSync(mdPath), true)
    assert.ok(readFileSync(mdPath, 'utf8').includes('Updated contract system prompt.'))

    // Close server & store1, then boot fresh Store + AgentSpecSyncService + API and POST /import into fresh DB
    await api.close()
    specSync1.close()
    store1.close()

    const dbPath2 = join(dir, 'fresh-reload.sqlite')
    const importGlobalDir = join(dir, 'fresh-global-agents')
    mkdirSync(importGlobalDir, { recursive: true })
    const store2 = new Store(dbPath2)
    const caps2 = new Capabilities([], clock, store2, () => {})
    const harness2 = new HarnessEngine({ store: store2.harness, bootEpoch: 'boot_spec_2' })
    const specSync2 = new AgentSpecSyncService({
      store: store2.harness,
      agentsDir: importGlobalDir,
      defaultOwner: OWNER,
      nowMs: () => clock.now().getTime(),
    })
    t.after(() => specSync2.close())

    const api2 = createApi(
      store2,
      [],
      caps2,
      clock,
      { owner: OWNER, token: OWNER_TOKEN, canView: () => true },
      undefined,
      undefined,
      undefined,
      { owner: OWNER, authToken: OWNER_TOKEN, harness: harness2, specSync: specSync2 },
    )
    const baseUrl2 = await api2.listen(0)
    t.after(() => api2.close())

    const importRes = await request(`${baseUrl2}/api/harness/specs/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ markdown: exportBody.markdown }),
    })
    assert.equal(importRes.status, 201)
    const importBody = await importRes.json() as { imported: boolean; spec: AgentSpec }
    assert.equal(importBody.imported, true)

    // Close & reopen store2 cleanly from SQLite + .md to verify cold reload persistence of all 30+ fields
    await api2.close()
    specSync2.close()
    store2.close()

    const storeReload = new Store(dbPath2)
    t.after(() => storeReload.close())
    const syncReload = new AgentSpecSyncService({
      store: storeReload.harness,
      agentsDir: importGlobalDir,
      defaultOwner: OWNER,
      nowMs: () => clock.now().getTime(),
    })
    t.after(() => syncReload.close())
    syncReload.syncAll()

    const reloaded = storeReload.harness.getAgentSpec('full-contract-spec')!
    assert.ok(reloaded)
    assert.equal(reloaded.specId, 'full-contract-spec')
    assert.equal(reloaded.owner, OWNER)
    assert.equal(reloaded.name, 'Full Contract Spec v2')
    assert.equal(reloaded.role, 'architect')
    assert.equal(reloaded.runtimeId, 'codex')
    assert.equal(reloaded.model, 'gpt-5.2-codex')
    assert.equal(reloaded.sandboxTier, 'seatbelt_rw')
    assert.equal(reloaded.maxSensitivity, 'normal')
    assert.equal(reloaded.systemPrompt, 'Updated contract system prompt.')
    assert.deepEqual(reloaded.tools, ['repo_search', 'file_read', 'query_kb'])
    assert.equal(reloaded.avatar, 'avatar-architect')
    assert.equal(reloaded.description, 'End-to-end 30-field contract spec')
    assert.equal(reloaded.command, '/usr/local/bin/codex-custom')
    assert.deepEqual(reloaded.args, ['--sandbox', 'workspace-write', '--json'])
    assert.equal(reloaded.workspaceMode, 'worktree')
    assert.equal(reloaded.defaultCwd, workspaceDir)
    assert.equal(reloaded.workspacePermission, 'workspace_write')
    assert.equal(reloaded.memoryScope, 'project:v4')
    assert.equal(reloaded.autonomy, 'observe')
    assert.deepEqual(reloaded.budget, { maxTokens: 18_000, maxTurns: 4, timeoutMs: 25_000, maxCostUsd: 0.5 })
    assert.deepEqual(reloaded.toolsDeny, ['query_kb'])
    assert.deepEqual(reloaded.mcpServers, ['remote_srv'])
    assert.deepEqual(reloaded.skills, ['spec-skill'])
    assert.deepEqual(reloaded.triggers, [{ kind: 'event', event: 'pr.opened' }])
    assert.equal(reloaded.dailyCheckins, false)
    assert.equal(reloaded.effort, 'max')
    assert.deepEqual(reloaded.egress, { allowedDomains: ['api.github.com', 'api.openai.com'], secrets: ['github/token'] })
    assert.ok(typeof reloaded.contentSha256 === 'string' && reloaded.contentSha256.length === 64)
    assert.ok(typeof reloaded.sourcePath === 'string' && reloaded.sourcePath.endsWith('full-contract-spec.md'))
    assert.equal(reloaded.deletedAt, null)
    assert.ok(Number.isInteger(reloaded.createdAt) && reloaded.createdAt > 0)
    assert.ok(Number.isInteger(reloaded.updatedAt) && reloaded.updatedAt >= reloaded.createdAt)

    // Verify spawn() & SessionRunner runtime enforcement (external runtime + internal loop runtime)
    let capturedAdapterStart: Record<string, unknown> | undefined
    const runtimeRegistry = new RuntimeRegistry()
    const mockCodex: RuntimeAdapter = {
      id: 'codex',
      async probe() { return { available: true, canaryPassed: true, supportedTiers: ['seatbelt_rw'] } },
      async start(input): Promise<RuntimeSessionHandle> {
        capturedAdapterStart = input as unknown as Record<string, unknown>
        return { sessionId: input.sessionId, runId: input.runId, runtimeId: 'codex', sandboxTier: input.sandboxTier }
      },
      async steer() {},
      async abort() {},
      async dispose() {},
      events(handle) {
        const q = new AsyncEventQueue<RuntimeEvent>()
        queueMicrotask(() => {
          q.push({ type: 'completed', sessionId: handle.sessionId, runId: handle.runId, runtimeId: 'codex', ts: new Date().toISOString(), text: 'codex done' })
          q.close()
        })
        return q
      },
    }
    runtimeRegistry.register(mockCodex)

    const skillLoader = new SkillLoader({ workspaceDir, userSkillsDir: join(dir, 'no-user-skills'), watch: false })
    t.after(() => skillLoader.close())

    const worktreeRoot = join(dir, 'spawned-worktrees')
    const extEngine = new HarnessEngine({
      store: storeReload.harness,
      runtimeRegistry,
      skillLoader,
      worktreePreparer: ({ repoCwd, sessionId }) => {
        const wtPath = join(worktreeRoot, sessionId)
        mkdirSync(worktreeRoot, { recursive: true })
        isolatedGit(repoCwd, ['worktree', 'add', '-b', `wt-${sessionId.slice(0, 8)}`, wtPath, 'HEAD'])
        return { worktreePath: wtPath, usedGitWorktree: true }
      },
    })
    const { run: extRun } = extEngine.startRun({ owner: OWNER, title: 'External Spec Enforcement' })
    const extToolset = createHarnessTools(extEngine)
    const extSpawned = await extToolset.invoke(
      'spawn',
      { mode: 'single', agentSpecId: 'full-contract-spec', prompt: 'Execute with full spec' },
      { runId: extRun.runId, owner: OWNER, source: 'owner_ui', isAgentTurn: false },
    ) as { sessions: Array<{ sessionId: string; workspaceMode: string; worktreePath: string | null; sandboxTier: string; maxSensitivity: string; autonomy: string; budgetTokens: number; desiredPermission: string | null }> }

    const extSess = extSpawned.sessions[0]!
    assert.equal(extSess.workspaceMode, 'worktree') // NOT clobbered to 'inherit'
    assert.ok(extSess.worktreePath && existsSync(extSess.worktreePath))
    assert.equal(extSess.sandboxTier, 'seatbelt_rw')
    assert.equal(extSess.maxSensitivity, 'normal')
    assert.equal(extSess.autonomy, 'observe')
    assert.equal(extSess.budgetTokens, 18_000)
    assert.equal(extSess.desiredPermission, 'workspace_write')
    assert.equal(await extEngine.waitForSessionIdle(extSess.sessionId, 5_000), true)

    assert.equal(capturedAdapterStart?.command, '/usr/local/bin/codex-custom')
    assert.deepEqual(capturedAdapterStart?.args, ['--sandbox', 'workspace-write', '--json'])
    assert.equal(capturedAdapterStart?.workspacePermission, 'accept_edits')
    assert.equal(capturedAdapterStart?.sandboxTier, 'seatbelt_rw')
    assert.equal(capturedAdapterStart?.maxSensitivity, 'normal')
    assert.deepEqual(capturedAdapterStart?.egress, {
      allowedDomains: ['api.github.com', 'api.openai.com'],
      secrets: ['github/token'],
    })
    assert.deepEqual(capturedAdapterStart?.budget, {
      maxTokens: 18_000,
      maxTurns: 4,
      timeoutMs: 25_000,
      maxCostUsd: 0.5,
    })
    assert.match(String(capturedAdapterStart?.systemPrompt ?? ''), /Updated contract system prompt\./)
    assert.doesNotMatch(String(capturedAdapterStart?.systemPrompt ?? ''), /spec-skill/)

    const sameWorkspace = await extEngine.spawn({
      runId: extRun.runId, mode: 'single', agentSpecId: 'full-contract-spec',
      workspaceMode: 'inherit', cwd: workspaceDir, prompt: 'Use the project skill',
    })
    assert.equal(await extEngine.waitForSessionIdle(sameWorkspace.sessions[0]!.sessionId, 5_000), true)
    assert.match(String(capturedAdapterStart?.systemPrompt ?? ''), /spec-skill: Skill injected from AgentSpec/)

    // Verify internal Runner enforces tools, toolsDeny, skills, mcpServers, and budget
    const mcpSrv = new McpServer({ name: 'remote_srv', version: '1.0.0' }, { capabilities: { tools: {} } })
    mcpSrv.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'ping', description: 'Ping MCP', inputSchema: { type: 'object', properties: {} } }],
    }))
    mcpSrv.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: 'text', text: JSON.stringify({ pong: true }) }],
    }))
    const mcpHub = new McpClientHub({
      config: parseMcpHubConfig({
        mcpServers: { remote_srv: { command: 'mock', sensitivityCeiling: 'normal' } },
      }),
      transportFactory: async () => {
        const [cT, sT] = InMemoryTransport.createLinkedPair()
        await mcpSrv.connect(sT)
        return { transport: cT }
      },
    })
    await mcpHub.connectAll()
    t.after(async () => {
      await mcpHub.close()
      await mcpSrv.close()
    })

    let seenToolsInModel: string[] = []
    const internalModel: ChatModelPort = {
      model: 'Aiden/aiu-gpt-6-astra',
      async turn(req: ChatTurnRequest) {
        seenToolsInModel = req.tools.map(x => x.name)
        return {
          text: 'internal spec enforced',
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, totalTokens: 15 },
          model: 'Aiden/aiu-gpt-6-astra',
          latencyMs: 1,
        }
      },
    }

    const internalSpec = storeReload.harness.upsertAgentSpec({
      specId: 'internal-contract-spec',
      owner: OWNER,
      name: 'Internal Contract Spec',
      role: 'analyst',
      runtimeId: 'internal',
      model: 'Aiden/aiu-gpt-6-astra',
      sandboxTier: 'seatbelt_rw',
      maxSensitivity: 'normal',
      systemPrompt: 'Internal runtime prompt.',
      tools: ['allowed_tool', 'denied_tool', 'mcp.remote_srv.ping'],
      toolsDeny: ['denied_tool'],
      mcpServers: ['remote_srv'],
      skills: ['spec-skill'],
      workspaceMode: 'inherit',
      workspacePermission: 'ask',
      memoryScope: 'isolated',
      autonomy: 'ask',
      budget: { maxTokens: 9_000, maxTurns: 2, timeoutMs: 10_000 },
      triggers: [{ kind: 'manual' }],
      dailyCheckins: false,
      effort: 'medium',
      egress: { allowedDomains: [], secrets: [] },
    })
    assert.equal(internalSpec.specId, 'internal-contract-spec')

    const intEngine = new HarnessEngine({
      store: storeReload.harness,
      modelPort: internalModel,
      skillLoader,
      mcpClientHub: mcpHub,
      defaultLoopTools: () => [
        { name: 'allowed_tool', description: 'Allowed', parameters: { type: 'object', properties: {} }, execute: () => ({ ok: true }) },
        { name: 'denied_tool', description: 'Denied', parameters: { type: 'object', properties: {} }, execute: () => ({ ok: true }) },
        { name: 'extra_tool', description: 'Not in allowlist', parameters: { type: 'object', properties: {} }, execute: () => ({ ok: true }) },
      ],
    })
    const { run: intRun } = intEngine.startRun({ owner: OWNER, title: 'Internal Spec Enforcement' })
    const intSpawned = await intEngine.spawn({
      runId: intRun.runId,
      mode: 'single',
      agentSpecId: 'internal-contract-spec',
      prompt: 'Check tools and mcpServers',
      autoStart: true,
    })
    assert.equal(await intEngine.waitForSessionIdle(intSpawned.sessions[0]!.sessionId, 5_000), true)
    assert.equal(seenToolsInModel.includes('allowed_tool'), true)
    assert.equal(seenToolsInModel.includes('mcp.remote_srv.ping'), true)
    assert.equal(seenToolsInModel.includes('denied_tool'), false)
    assert.equal(seenToolsInModel.includes('extra_tool'), false)

    // Soft delete sets deletedAt and removes .md file
    assert.equal(syncReload.deleteSpec('full-contract-spec', { soft: true }), true)
    const deletedSpec = storeReload.harness.getAgentSpec('full-contract-spec', { includeDeleted: true })
    assert.ok(deletedSpec?.deletedAt != null)
    assert.equal(existsSync(join(importGlobalDir, 'full-contract-spec.md')), false)
  })

  it('M6: enforces AgentSpec.enabled, emits <available_subagents>, and syncs triggers to RoutineScheduler', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'aiu-spec-m6-'))
    const store = new Store(join(dir, 'test.sqlite'))
    t.after(() => {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    })

    const db = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db
    const routines = new RoutineScheduler(db)
    const globalDir = join(dir, 'global-agents')
    mkdirSync(globalDir, { recursive: true })

    writeFileSync(
      join(globalDir, 'enabled-coder.md'),
      `---
specId: enabled-coder
name: Enabled Coder
description: Handles TypeScript bugfixes cleanly
role: coder
runtimeId: internal
workspaceMode: worktree
enabled: true
daily_checkins: true
triggers:
  - kind: cron
    cron: "0 9 * * *"
    prompt: Check CI status
  - kind: event
    event: pull_request.opened
    prompt: Review new PR
---
Always verify with unit tests.
`,
      'utf8',
    )

    writeFileSync(
      join(globalDir, 'disabled-reviewer.md'),
      `---
specId: disabled-reviewer
name: Disabled Reviewer
description: Should not run or appear in catalog
role: reviewer
runtimeId: internal
workspaceMode: inherit
enabled: false
triggers:
  - kind: cron
    cron: "*/30 * * * *"
    prompt: Periodic check
---
Disabled prompt.
`,
      'utf8',
    )

    const sync = new AgentSpecSyncService({
      store: store.harness,
      defaultOwner: OWNER,
      agentsDir: globalDir,
      routineScheduler: routines,
    })
    sync.syncAll()

    // Enabled spec is listed; disabled spec excluded when includeDisabled: false
    const activeSpecs = store.harness.listAgentSpecs(OWNER, { includeDisabled: false })
    assert.equal(activeSpecs.some((s) => s.specId === 'enabled-coder'), true)
    assert.equal(activeSpecs.some((s) => s.specId === 'disabled-reviewer'), false)
    const disabledLoaded = store.harness.getAgentSpec('disabled-reviewer')
    assert.equal(disabledLoaded?.enabled, false)

    // formatAvailableSubagentsPrompt emits compact XML catalog of enabled specs only
    const catalog = sync.formatAvailableSubagentsPrompt(OWNER)
    assert.match(catalog, /<available_subagents>/)
    assert.match(catalog, /enabled-coder \[internal\/worktree\]: Handles TypeScript bugfixes cleanly/)
    assert.doesNotMatch(catalog, /disabled-reviewer/)

    // Triggers & dailyCheckins synced to RoutineScheduler
    const r0 = routines.getRoutine('routine_spec_enabled-coder_0')
    const r1 = routines.getRoutine('routine_spec_enabled-coder_1')
    const rCheckin = routines.getRoutine('routine_spec_enabled-coder_daily_checkin')
    assert.ok(r0)
    assert.equal(r0.kind, 'cron')
    assert.equal(r0.scheduleExpr, '0 9 * * *')
    assert.equal(r0.state, 'active')
    assert.ok(r1)
    assert.equal(r1.kind, 'event')
    assert.equal(r1.match?.eventKind, 'pull_request.opened')
    assert.equal(r1.state, 'active')
    assert.ok(rCheckin)
    assert.equal(rCheckin.kind, 'cron')
    assert.equal(rCheckin.scheduleExpr, '0 9 * * *')
    assert.equal(rCheckin.agentSpecId, 'enabled-coder')
    assert.equal(rCheckin.state, 'active')
    assert.match(String(rCheckin.match?.prompt ?? ''), /Daily check-in/)

    // Disabled spec trigger synced as paused
    const rDisabled = routines.getRoutine('routine_spec_disabled-reviewer_0')
    assert.ok(rDisabled)
    assert.equal(rDisabled.state, 'paused')

    // SessionSpawner rejects spawning disabled spec with spec_disabled (I4)
    const engine = new HarnessEngine({ store: store.harness })
    const { run } = engine.startRun({ owner: OWNER, title: 'Disabled Spec Rejection' })
    await assert.rejects(
      () =>
        engine.spawn({
          runId: run.runId,
          mode: 'single',
          agentSpecId: 'disabled-reviewer',
        }),
      (err: unknown) => err instanceof HarnessPolicyError && err.code === 'spec_disabled' && err.invariant === 'I4',
    )

    // Disabling an active spec pauses its synced routines (including dailyCheckins); toggling daily_checkins off deletes it
    sync.importSpecMarkdown(
      sync.exportSpecMarkdown('enabled-coder')!.replace('enabled: true', 'enabled: false'),
      { fallbackSpecId: 'enabled-coder', writeToFile: true },
    )
    assert.equal(routines.getRoutine('routine_spec_enabled-coder_0')?.state, 'paused')
    assert.equal(routines.getRoutine('routine_spec_enabled-coder_1')?.state, 'paused')
    assert.equal(routines.getRoutine('routine_spec_enabled-coder_daily_checkin')?.state, 'paused')

    sync.importSpecMarkdown(
      sync.exportSpecMarkdown('enabled-coder')!.replace('enabled: false', 'enabled: true').replace('daily_checkins: true', 'daily_checkins: false'),
      { fallbackSpecId: 'enabled-coder', writeToFile: true },
    )
    assert.equal(routines.getRoutine('routine_spec_enabled-coder_daily_checkin'), null)

    assert.equal(sync.deleteSpec('enabled-coder', { soft: true }), true)
    assert.equal(routines.getRoutine('routine_spec_enabled-coder_0'), null)
    assert.equal(routines.getRoutine('routine_spec_enabled-coder_1'), null)
  })
})
