import { MemoryRouter } from '../knowledge/memory-router.ts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest, Server as HttpServer } from 'node:http'
import { connect as netConnect, createServer as createNetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair, Readable } from 'node:stream'
import { describe, it, type TestContext } from 'node:test'
import { z } from 'zod'
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Capabilities } from '../capabilities.ts'
import { createChiefTools } from '../chief/tools.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef, type Change, type Ref } from '../domain.ts'
import { createEngine } from '../main.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import {
  assertSafeMcpHttpUrl,
  buildMcpStdioSpawnSpec,
  McpClientHub,
  parseMcpHubConfig,
} from '../mcp/client-hub.ts'
import {
  createCoreMcpHttpHandler,
  createCoreMcpServer,
  createExternalCliMcpMountConfig,
  createSanitizedMcpEnv,
  isLoopbackAddress,
} from '../mcp/server.ts'
import { parseMcpStdioArgs, sanitizeProcessEnvForMcp } from '../mcp/stdio.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundError } from '../outbound/intents.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { HookBus } from '../hooks/bus.ts'
import {
  signWebhookPayload,
  verifyWebhookRequest,
  WebhookDeduplicator,
} from '../security/webhook.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import { signSessionToken } from '../security/session-token.ts'
import { InMemoryTestVault } from '../security/vault.ts'
import { createSkillTools, SkillLoader } from '../skills/loader.ts'
import { Store } from '../storage/store.ts'
import { ToolPolicyBlockedError, ToolRegistry, UnifiedToolPlane } from '../tools/registry.ts'
import { loopbackClient } from './loopback.ts'

const NESTED_SEATBELT = (() => {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec')) return false
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return probe.status === 71 && /sandbox_apply:\s*Operation not permitted/i.test(probe.stderr ?? '')
})()

const owner = 'owner'
const tenant = 'synth'
const me = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: 'owner_01' })
const peerA = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: 'peer_a' })
const dmNormal = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: 'oc_dm_normal' })
const roomL4 = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: 'oc_room_l4' })
const roomUnknown = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: 'oc_room_unknown' })
const msg = (id: string) => formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: id })

function textMsg(id: string, stream: Ref, text: string, at: string, isSelf = false): Change {
  return {
    id: msg(id),
    kind: 'message.created',
    stream,
    author: isSelf ? me : peerA,
    authorKind: 'human',
    isSelf,
    occurredAt: at,
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] },
  }
}

function readToolResult<T>(res: unknown): { text: string, data: T } {
  assert.ok(res && typeof res === 'object' && 'content' in res)
  const content = (res as { content?: unknown }).content
  assert.ok(Array.isArray(content) && content.length > 0)
  const first = content[0] as { text?: unknown }
  assert.equal(typeof first.text, 'string')
  const text = first.text as string
  return { text, data: JSON.parse(text) as T }
}

describe('Local MCP server, Chief tool sensitivity/scrubbing, and agent_inferred provenance', () => {
  it('exposes the exact 6 tools over MCP, blocks l4/unknown for maxSensitivity=normal, scrubs L1/L2/L3, and stamps agent_inferred', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-server-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-04T06:00:00.000Z')
    const nowIso = clock.now().toISOString()
    const nowMs = clock.now().getTime()

    store.directory(dmNormal, { ref: dmNormal, kind: 'dm', title: 'Normal DM' }, nowIso)
    store.directory(roomL4, { ref: roomL4, kind: 'group', title: 'L4 Secret Room' }, nowIso)
    store.directory(roomUnknown, { ref: roomUnknown, kind: 'group', title: 'Unknown Room' }, nowIso)

    store.ingest('larkx', textMsg('n1', dmNormal, '请帮我核对普通审批单', '2026-12-04T02:00:00.000Z'), dmNormal, false, nowIso, me)
    store.ingest('larkx', textMsg('n2', dmNormal, '好的下午两点核对', '2026-12-04T02:05:00.000Z', true), dmNormal, false, nowIso, me)
    store.ingest('larkx', textMsg('s1', roomL4, '高敏审批秘钥不能泄露', '2026-12-04T02:10:00.000Z'), roomL4, false, nowIso, me)
    store.ingest('larkx', textMsg('u1', roomUnknown, '未知敏感度审批消息', '2026-12-04T02:15:00.000Z'), roomUnknown, false, nowIso, me)
    store.funnel.bumpContextRev(owner, dmNormal, msg('n2'), nowMs)

    const entNormal = formatRef({ platform: 'bytedance', tenant: 'bpm', kind: 'entity', nativeId: 'bpm_normal_1' })
    const entL4 = formatRef({ platform: 'bytedance', tenant: 'bpm', kind: 'entity', nativeId: 'bpm_l4_secret' })
    const entUnknown = formatRef({ platform: 'bytedance', tenant: 'bpm', kind: 'entity', nativeId: 'bpm_unknown_1' })

    for (const [key, status] of [[entNormal, 'pending'], [entL4, 'secret_l4'], [entUnknown, 'unknown_state']] as const) {
      store.record({
        status: 'ok',
        entityKey: key,
        entityType: 'bpm.ticket',
        observedAt: '2026-12-04T05:00:00.000Z',
        fields: { status },
        freshness: { maxAgeSec: 3600, swrSec: 600, sieSec: 86400 },
        source: { capability: 'bpm', command: 'get', args: [key] },
      }, '2026-12-04T05:00:00.000Z')
    }

    // Seed obligations & candidates across normal, l4, and unknown streams
    store.funnel.upsertCandidate({
      owner,
      project: 'P1',
      tier: 'L1',
      sourceKind: 'recognized_card',
      stream: dmNormal,
      anchor: msg('n1'),
      entityKey: entNormal,
      sender: peerA,
      template: 'bpm.ticket',
      title: '核对普通审批单',
      quote: '核对普通审批单',
      reason: '紧急审批',
      confidence: 'high',
      urgency: 'immediate',
      dueAt: '2026-12-04T07:00:00.000Z',
      evidence: [{ kind: 'event', ref: msg('n1') }],
      occurredAt: '2026-12-04T02:00:00.000Z',
      updatedAt: nowMs,
    })
    store.funnel.upsertCandidate({
      owner,
      project: 'P1',
      tier: 'L3',
      sourceKind: 'broadcast',
      stream: dmNormal,
      anchor: msg('n2'),
      entityKey: null,
      sender: peerA,
      template: null,
      title: '@所有人 填写普通问卷',
      quote: '填写普通问卷',
      reason: '@所有人 行动项（默认归入 L3 待核）',
      confidence: 'medium',
      urgency: 'soon',
      dueAt: null,
      evidence: [{ kind: 'event', ref: msg('n2') }],
      occurredAt: '2026-12-04T02:05:00.000Z',
      updatedAt: nowMs,
    })
    store.funnel.upsertCandidate({
      owner,
      project: 'P1',
      tier: 'L1',
      sourceKind: 'recognized_card',
      stream: roomL4,
      anchor: msg('s1'),
      entityKey: entL4,
      sender: peerA,
      template: 'security.fde',
      title: 'L4 机密安全事件',
      quote: '高敏审批秘钥',
      reason: '高敏事项',
      confidence: 'high',
      urgency: 'immediate',
      dueAt: null,
      evidence: [{ kind: 'event', ref: msg('s1') }],
      occurredAt: '2026-12-04T02:10:00.000Z',
      updatedAt: nowMs,
    })
    store.funnel.upsertCandidate({
      owner,
      project: 'P1',
      tier: 'L2',
      sourceKind: 'recognized_card',
      stream: roomUnknown,
      anchor: msg('u1'),
      entityKey: entUnknown,
      sender: peerA,
      template: 'bpm.ticket',
      title: '未知敏感度工单',
      quote: '未知敏感度',
      reason: '待核',
      confidence: 'high',
      urgency: 'today',
      dueAt: null,
      evidence: [{ kind: 'event', ref: msg('u1') }],
      occurredAt: '2026-12-04T02:15:00.000Z',
      updatedAt: nowMs,
    })

    // Seed normal and L4 owner memories
    store.ownerMemory.writeMemory({
      owner,
      section: 'fact',
      project: 'P1',
      key: 'release_window',
      value: '每周四 18:00 发布',
      origin: 'owner_local',
      at: nowMs - 1000,
    })
    store.ownerMemory.writeMemory({
      owner,
      section: 'fact',
      project: 'private',
      key: 'l4_vault_hint',
      value: '机密凭证不可外泄',
      sourceRef: 'private-brain/secrets.md',
      origin: 'owner_local',
      at: nowMs - 500,
    })

    // Also make contact auto-silent eligible to prove MCP create_draft NEVER auto-sends!
    for (let i = 0; i < 10; i += 1) {
      store.sendModes.recordPromotionEvent({
        owner,
        contactRef: dmNormal,
        category: 'general',
        modified: false,
        at: nowMs - (i + 1) * 1000,
      })
    }
    store.sendModes.setPolicy({
      owner,
      contactRef: dmNormal,
      category: 'general',
      initiative: 'proactive',
      sendMode: 'auto-silent',
      at: nowMs,
    })

    store.outbound.registerChannel({
      channelId: 'manual',
      packId: 'core',
      kind: 'im',
      displayName: 'Manual Review',
      requiresRedlineCheck: true,
    })

    let writeCalls = 0
    const gate = new OutboundGate({
      store: store.outbound,
      breaker: store.breaker,
      clock,
      contextRevProvider: (o, k) => store.funnel.getContextRev(o, k),
      connector: {
        async write() { writeCalls += 1; return { state: 'confirmed', receipt: msg('sent_1') } },
        async reconcile() { return { state: 'unknown' } },
      },
    })

    let capRefreshCalls = 0
    const mockCaps = {
      async entity(key: string) {
        capRefreshCalls += 1
        return {
          entityKey: key,
          entityType: 'bpm.ticket',
          freshness: 'FRESH' as const,
          last_confirmed_at: nowIso,
          last_changed_at: nowIso,
          fields: { status: 'refreshed' },
        }
      },
    } as unknown as Capabilities

    const streamSensitivity = (ref: Ref) => {
      if (ref === dmNormal || ref === entNormal) return 'normal' as const
      if (ref === roomL4 || ref === entL4) return 'l4' as const
      return 'unknown' as const
    }

    const mcpHandle = createCoreMcpServer({
      owner,
      store,
      clock,
      caps: mockCaps,
      outboundGate: gate,
      defaultProject: 'P1',
      streamSensitivity,
      // Intentionally omit maxSensitivity & origin to assert defaults ('normal' & 'agent_inferred')
    })

    assert.equal(mcpHandle.context.maxSensitivity, 'normal')
    assert.equal(mcpHandle.context.origin, 'agent_inferred')

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test-mcp-client', version: '1.0.0' })
    await mcpHandle.connect(serverTransport)
    await client.connect(clientTransport)
    t.after(async () => {
      await client.close()
      await mcpHandle.close()
    })

    // 1. tools/list exposes exact 6 tools with clean JSON schemas (zero L1/L2/L3 tokens)
    const listed = await client.listTools()
    assert.deepEqual(listed.tools.map(tool => tool.name), [
      'search_events',
      'get_thread',
      'list_obligations',
      'get_entity_status',
      'manage_memory',
      'create_draft',
    ])
    const listedJson = JSON.stringify(listed)
    assert.equal(/\b[LT][0-3]\b/.test(listedJson), false, `Unexpected L0-L3 token in tools/list: ${listedJson}`)

    // 2. search_events enforces maxSensitivity='normal'
    const searchRes = await client.callTool({ name: 'search_events', arguments: { query: '审批' } })
    const { data: searchData } = readToolResult<{
      count: number
      items: Array<{ stream: string, text: string }>
    }>(searchRes)
    assert.equal(searchData.count, 1)
    assert.equal(searchData.items[0]?.stream, dmNormal)

    const blockedSearchL4 = await client.callTool({ name: 'search_events', arguments: { query: '审批', stream: roomL4 } })
    assert.equal(readToolResult<{ blocked?: boolean }>(blockedSearchL4).data.blocked, true)
    const blockedSearchUnknown = await client.callTool({ name: 'search_events', arguments: { query: '审批', stream: roomUnknown } })
    assert.equal(readToolResult<{ blocked?: boolean }>(blockedSearchUnknown).data.blocked, true)

    // 3. get_thread enforces maxSensitivity='normal'
    const threadOk = await client.callTool({ name: 'get_thread', arguments: { stream: dmNormal, anchor: msg('n1') } })
    const { data: threadOkData } = readToolResult<{ found: boolean, items: unknown[] }>(threadOk)
    assert.equal(threadOkData.found, true)
    assert.equal(threadOkData.items.length, 2)

    const threadL4 = await client.callTool({ name: 'get_thread', arguments: { stream: roomL4, anchor: msg('s1') } })
    assert.equal(readToolResult<{ blocked?: boolean }>(threadL4).data.blocked, true)
    const threadUnknown = await client.callTool({ name: 'get_thread', arguments: { stream: roomUnknown, anchor: msg('u1') } })
    assert.equal(readToolResult<{ blocked?: boolean }>(threadUnknown).data.blocked, true)

    // 4. list_obligations filters l4/unknown AND scrubs all L1/L2/L3 keys/tokens
    const obRes = await client.callTool({ name: 'list_obligations', arguments: {} })
    const { text: obText, data: obData } = readToolResult<{
      counts: Record<string, number>
      interrupt?: Array<{ title: string, disposition: string }>
      pending_me?: unknown[]
      waiting_other?: unknown[]
      brief?: Array<{ title: string, disposition: string, reason: string }>
    }>(obRes)
    assert.equal(/\b[LT][0-3]\b/.test(obText), false, `Found L0-L3/T0-T3 token in list_obligations: ${obText}`)
    for (const legacyKey of ['L1', 'L2', 'L3']) {
      assert.equal(Object.hasOwn(obData, legacyKey), false, `Unexpected top-level ${legacyKey}`)
      assert.equal(Object.hasOwn(obData.counts, legacyKey), false, `Unexpected counts.${legacyKey}`)
    }
    assert.equal(obData.counts.interrupt, 1)
    assert.equal(obData.counts.brief, 1)
    assert.equal(obData.counts.suppress, 2)
    assert.equal(obData.counts.sensitivity_blocked, 2)
    assert.equal(obData.interrupt?.[0]?.title, '核对普通审批单')
    assert.equal(obData.interrupt?.[0]?.disposition, 'interrupt')
    assert.equal(obData.brief?.[0]?.disposition, 'brief')
    assert.equal(obData.brief?.[0]?.reason.includes('L3'), false)

    // 5. get_entity_status blocks l4 & unknown BEFORE calling refresh capability
    const entOkRes = await client.callTool({ name: 'get_entity_status', arguments: { entityKey: entNormal, refresh: false } })
    const { data: entOkData } = readToolResult<{ found: boolean, entityKey: string }>(entOkRes)
    assert.equal(entOkData.found, true)
    assert.equal(entOkData.entityKey, entNormal)

    const entL4Res = await client.callTool({ name: 'get_entity_status', arguments: { entityKey: entL4, refresh: true } })
    const { data: entL4Data } = readToolResult<{ found: boolean, blocked?: boolean, reason?: string }>(entL4Res)
    assert.equal(entL4Data.found, false)
    assert.equal(entL4Data.blocked, true)
    assert.equal(entL4Data.reason, 'sensitivity_restricted')

    const entUnkRes = await client.callTool({ name: 'get_entity_status', arguments: { entityKey: entUnknown, refresh: true } })
    const { data: entUnkData } = readToolResult<{ found: boolean, blocked?: boolean }>(entUnkRes)
    assert.equal(entUnkData.found, false)
    assert.equal(entUnkData.blocked, true)
    assert.equal(capRefreshCalls, 0)

    // 6. manage_memory stamps origin='agent_inferred' into review_learnings and filters L4 memories from list
    const memListRes = await client.callTool({ name: 'manage_memory', arguments: { action: 'list' } })
    const { data: memListData } = readToolResult<{ items: Array<{ key: string }> }>(memListRes)
    assert.deepEqual(memListData.items.map(i => i.key), ['release_window'])

    const memWriteRes = await client.callTool({
      name: 'manage_memory',
      arguments: {
        action: 'write',
        section: 'fact',
        project: 'P1',
        key: 'deploy_cutoff',
        value: '周五 16:00 停止合并',
        reason: 'Agent 从会话推断',
      },
    })
    const { data: memWriteData } = readToolResult<{
      ok: boolean
      mode: string
      proposal?: { origin: string, status: string, sourceRef: string }
    }>(memWriteRes)
    assert.equal(memWriteData.ok, true)
    assert.equal(memWriteData.mode, 'queued_for_review')
    assert.equal(memWriteData.proposal?.origin, 'agent_inferred')
    assert.equal(memWriteData.proposal?.status, 'pending')
    assert.equal(store.ownerMemory.listMemory(owner).length, 2) // untouched!
    assert.equal(store.ownerMemory.listLearnings(owner, 'pending')[0]?.origin, 'agent_inferred')

    const memUndoRes = await client.callTool({
      name: 'manage_memory',
      arguments: { action: 'undo', memoryId: 'mem_1' },
    })
    const { data: memUndoData } = readToolResult<{ ok: boolean }>(memUndoRes)
    assert.equal(memUndoData.ok, false)

    // 7. create_draft succeeds for agent_inferred as draft pending human confirmation (never auto-sent)
    const draftRes = await client.callTool({
      name: 'create_draft',
      arguments: {
        target: dmNormal,
        targetKind: 'dm',
        text: '普通审批单我下午两点核对。',
        sourceRef: msg('n1'),
        audience: [peerA],
        ownerHasSentToTarget: true,
      },
    })
    const { data: draftData } = readToolResult<{
      ok: boolean
      idempotencyKey: string
      state: string
      requiresApproval: boolean
      sent: boolean
      origin: string
      sendMode: string
    }>(draftRes)
    assert.equal(draftData.ok, true)
    assert.equal(draftData.state, 'draft')
    assert.equal(draftData.requiresApproval, true)
    assert.equal(draftData.sent, false)
    assert.equal(draftData.origin, 'agent_inferred')
    assert.equal(draftData.sendMode, 'default')
    assert.equal(writeCalls, 0)
    const savedIntent = gate.getIntent(owner, draftData.idempotencyKey)
    assert.equal(savedIntent?.state, 'draft')
    assert.equal(savedIntent?.isChildSession, true)
    assert.equal(savedIntent?.sendMode, 'default')

    // L4 target rejected for maxSensitivity='normal'
    const draftL4Res = await client.callTool({
      name: 'create_draft',
      arguments: {
        target: roomL4,
        targetKind: 'group',
        text: '测试高敏群',
        sourceRef: msg('s1'),
        audience: [peerA],
      },
    })
    assert.equal(draftL4Res.isError, true)
  })

  it('fails closed on get_entity_status when streamSensitivity/entitySensitivity are absent and blocks im_inferred create_draft', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-failclosed-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-04T06:00:00.000Z')
    const ent = formatRef({ platform: 'bytedance', tenant: 'bpm', kind: 'entity', nativeId: '999' })

    store.record({
      status: 'ok',
      entityKey: ent,
      entityType: 'bpm.ticket',
      observedAt: '2026-12-04T05:00:00.000Z',
      fields: { status: 'open' },
      freshness: { maxAgeSec: 3600, swrSec: 600, sieSec: 86400 },
      source: { capability: 'bpm', command: 'get', args: ['999'] },
    }, '2026-12-04T05:00:00.000Z')

    const tools = createChiefTools()
    const getEntity = tools.find(tool => tool.name === 'get_entity_status')!
    const blocked = await getEntity.execute(
      { entityKey: ent },
      { owner, store, clock, origin: 'agent_inferred', maxSensitivity: 'normal' },
    ) as { found: boolean, blocked?: boolean, reason?: string }
    assert.equal(blocked.found, false)
    assert.equal(blocked.blocked, true)
    assert.equal(blocked.reason, 'sensitivity_restricted')

    store.outbound.registerChannel({
      channelId: 'manual',
      packId: 'core',
      kind: 'im',
      displayName: 'Manual Review',
      requiresRedlineCheck: true,
    })

    const gate = new OutboundGate({
      store: store.outbound,
      breaker: store.breaker,
      clock,
      connector: {
        async write() { return { state: 'unsupported' } },
        async reconcile() { return { state: 'unknown' } },
      },
    })
    const createDraft = tools.find(tool => tool.name === 'create_draft')!
    assert.throws(
      () => createDraft.execute(
        { target: dmNormal, targetKind: 'dm', text: 'hi', sourceRef: msg('1'), audience: [peerA] },
        { owner, store, clock, origin: 'im_inferred', outboundGate: gate },
      ),
      err => err instanceof OutboundError && err.status === 403 && err.code === 'p1_manual_only',
    )
  })

  it('strips Vault, Feishu/Lark, Keychain, Core API tokens, and private-brain paths in createSanitizedMcpEnv', () => {
    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/test',
      MEC_CORE_TOKEN: 'core-secret-1',
      X_MEC_TOKEN: 'x-secret-2',
      MEC_API_TOKEN: 'api-secret-3',
      MEC_VAULT_KEY: 'vault-key-4',
      VAULT_TOKEN: 'vault-token-5',
      SUPERAGENT_VAULT_MASTER: 'vault-master-6',
      KEYCHAIN_ITEM_KEY: 'keychain-7',
      FEISHU_APP_SECRET: 'feishu-secret-8',
      LARK_APP_ID: 'lark-id-9',
      TENANT_ACCESS_TOKEN: 'tat-10',
      USER_ACCESS_TOKEN: 'uat-11',
      APP_SECRET: 'app-secret-12',
      AIU_GATEWAY_KEY: 'gw-key-13',
      MEC_PRIVATE_BRAIN_DIR: '/Users/test/.mec/brains/private-brain',
      CUSTOM_PATH: '/Users/test/.mec/brains/private-brain/sub',
    }

    const clean = createSanitizedMcpEnv({ baseEnv: dirtyEnv })
    assert.equal(clean.PATH, '/usr/bin:/bin')
    assert.equal(clean.HOME, '/Users/test')
    for (const forbidden of [
      'MEC_CORE_TOKEN',
      'X_MEC_TOKEN',
      'MEC_API_TOKEN',
      'MEC_VAULT_KEY',
      'VAULT_TOKEN',
      'SUPERAGENT_VAULT_MASTER',
      'KEYCHAIN_ITEM_KEY',
      'FEISHU_APP_SECRET',
      'LARK_APP_ID',
      'TENANT_ACCESS_TOKEN',
      'USER_ACCESS_TOKEN',
      'APP_SECRET',
      'AIU_GATEWAY_KEY',
      'MEC_PRIVATE_BRAIN_DIR',
      'CUSTOM_PATH',
    ]) {
      assert.equal(Object.hasOwn(clean, forbidden), false, `Secret env key leaked: ${forbidden}`)
    }

    assert.throws(
      () => createSanitizedMcpEnv({ baseEnv: { PATH: '/usr/bin' }, extraEnv: { VAULT_SECRET: 'boom' } }),
      err => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )

    const inPlaceEnv: NodeJS.ProcessEnv = { ...dirtyEnv }
    sanitizeProcessEnvForMcp(inPlaceEnv)
    assert.equal(inPlaceEnv.VAULT_TOKEN, undefined)
    assert.equal(inPlaceEnv.FEISHU_APP_SECRET, undefined)
    assert.equal(inPlaceEnv.MEC_CORE_TOKEN, undefined)
    assert.equal(inPlaceEnv.PATH, '/usr/bin:/bin')
  })

async function loopbackFetchForTest(t: TestContext): Promise<typeof fetch> {
  const probe = createNetServer()
  let canConnectLoopback = false
  try {
    const port = await new Promise<number>((resolve, reject) => {
      probe.once('error', reject).listen(0, '127.0.0.1', () => {
        const addr = probe.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })
    await new Promise<void>((resolve, reject) => {
      const sock = netConnect({ host: '127.0.0.1', port }, () => {
        sock.end()
        resolve()
      })
      sock.once('error', reject)
    })
    canConnectLoopback = true
  } catch {
    canConnectLoopback = false
  } finally {
    await new Promise<void>(resolve => probe.close(() => resolve()))
  }
  if (canConnectLoopback) {
    return loopbackClient(t)
  }

  const listeners = new Map<number, HttpServer>()
  t.mock.method(HttpServer.prototype, 'listen', function (this: HttpServer, port: number, host: string) {
    if (port !== 0 || host !== '127.0.0.1') throw new Error('Expected ephemeral loopback listener')
    const assigned = 20000 + listeners.size
    listeners.set(assigned, this)
    t.mock.method(this, 'address', () => ({ family: 'IPv4', address: host, port: assigned }))
    t.mock.getter(this, 'listening', () => listeners.has(assigned))
    t.mock.method(this, 'close', (done?: () => void) => {
      listeners.delete(assigned)
      if (done) queueMicrotask(done)
      return this
    })
    queueMicrotask(() => this.emit('listening'))
    return this
  })
  return async (input, init) => {
    const url = new URL(String(input))
    const server = listeners.get(Number(url.port))
    if (!server || url.hostname !== '127.0.0.1') throw new Error('Unknown loopback listener')
    return new Promise<Response>((resolve, reject) => {
      const req = httpRequest(url, {
        method: init?.method ?? 'GET',
        signal: init?.signal ?? undefined,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        createConnection: () => {
          const [client, peer] = duplexPair()
          server.emit('connection', peer)
          return client as Socket
        },
      }, res => {
        const headers = new Headers()
        for (const [key, value] of Object.entries(res.headers)) {
          if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value)
        }
        resolve(new Response(Readable.toWeb(res) as ConstructorParameters<typeof Response>[0], {
          status: res.statusCode,
          headers,
        }))
      })
      req.on('error', reject)
      if (init?.body != null && typeof init.body !== 'string') {
        throw new Error('Expected string body in loopback fixture')
      }
      req.end(init?.body ?? undefined)
    })
  }
}

  it('maps mcp_tool and agent_run provenance in resolveRequestProvenance to agent_inferred instead of im_inferred', async t => {
    const request = await loopbackFetchForTest(t)
    const dir = mkdtempSync(join(tmpdir(), 'mcp-prov-api-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const clock = new VirtualClock('2026-12-04T06:00:00.000Z')
    const token = 'mcp-prov-token'
    const sessionTokenSecret = 'mcp-session-secret-0123456789'
    const sessionToken = signSessionToken({
      sessionId: 'sess_mcp_verified',
      runId: 'run_mcp_verified',
      owner,
      maxSensitivity: 'normal',
      allowedTools: ['query_kb'],
    }, sessionTokenSecret)

    const engine = createEngine({
      connectors: {},
      capabilities: [],
      clock,
      dbPath: join(dir, 'prov.sqlite'),
      apiPort: 0,
      personalAccess: { owner, token, canView: () => true },
      security: { sessionTokenSecret },
      personalWorker: {
        owner,
        policy: {
          knowledgeEnabled: false,
          settings: () => ({ version: 'v1', privateEnabled: true }),
          canRead: () => false,
          readSource: async () => null,
        },
      },
    })
    const url = await engine.start()
    t.after(() => engine.stop())

    const cases: ReadonlyArray<{
      key: string
      body?: { source: 'mcp_tool' | 'agent_run' | 'im_inferred' | 'system_observation' }
      headers: Record<string, string>
      useSessionAuth?: boolean
      expectedApplied: boolean
      expectedOrigin?: string
    }> = [
      { key: 'k_mcp_body', body: { source: 'mcp_tool' }, headers: {}, expectedApplied: false, expectedOrigin: 'agent_inferred' },
      { key: 'k_agent_body', body: { source: 'agent_run' }, headers: {}, expectedApplied: false, expectedOrigin: 'agent_inferred' },
      {
        key: 'k_mcp_session_token',
        headers: { Authorization: `Bearer ${sessionToken}` },
        useSessionAuth: true,
        expectedApplied: false,
        expectedOrigin: 'agent_inferred',
      },
      {
        key: 'k_spoofed_x_aiu_source_ignored',
        headers: { 'X-MEC-Source': 'mcp_tool' },
        expectedApplied: true,
      },
      { key: 'k_session_hdr', headers: { 'X-MEC-Agent-Session': 'sess_1' }, expectedApplied: false, expectedOrigin: 'agent_inferred' },
      { key: 'k_im_body', body: { source: 'im_inferred' }, headers: {}, expectedApplied: false, expectedOrigin: 'im_inferred' },
      { key: 'k_sys_body', body: { source: 'system_observation' }, headers: {}, expectedApplied: false, expectedOrigin: 'system_observation' },
    ]

    for (const c of cases) {
      const authHeader: Record<string, string> = c.useSessionAuth ? {} : { 'X-MEC-Token': token }
      const res = await request(`${url}/api/memory`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/json', ...c.headers },
        body: JSON.stringify({
          section: 'fact',
          key: c.key,
          value: 'val',
          ...(c.body ? { provenance: c.body } : {}),
        }),
      })
      assert.equal(res.status, 200, c.key)
      const json = await res.json() as { applied: boolean, proposal?: { origin: string } }
      assert.equal(json.applied, c.expectedApplied, c.key)
      assert.equal(json.proposal?.origin, c.expectedOrigin, c.key)
    }
  })

  it('serves all tools cleanly over real StdioServerTransport subprocess with sanitized env', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-stdio-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const dbPath = join(dir, 'stdio.sqlite')
    const cfgPath = join(dir, 'config.json')
    const nowIso = '2026-12-04T06:00:00.000Z'

    const seed = new Store(dbPath)
    seed.directory(dmNormal, { ref: dmNormal, kind: 'dm', title: 'Stdio DM' }, nowIso)
    seed.ingest('larkx', textMsg('st_1', dmNormal, '子进程 stdio 测试消息', '2026-12-04T02:00:00.000Z'), dmNormal, false, nowIso, me)
    seed.funnel.bumpContextRev(owner, dmNormal, msg('st_1'), Date.parse(nowIso))
    seed.close()

    writeFileSync(cfgPath, JSON.stringify({
      owner,
      defaultProject: 'P1',
      knowledge: {
        defaultSensitivity: 'unknown',
        streamSensitivity: {
          [dmNormal]: 'normal',
        },
      },
    }), 'utf8')

    assert.deepEqual(
      parseMcpStdioArgs(['--db', dbPath, '--owner', owner, '--config', cfgPath]),
      {
        dbPath,
        owner,
        defaultProject: 'default',
        maxSensitivity: 'normal',
        configPath: cfgPath,
      },
    )
    assert.throws(() => parseMcpStdioArgs(['--sensitivity', 'l4']), RangeError)

    const env = createSanitizedMcpEnv({
      baseEnv: {
        ...process.env,
        VAULT_TOKEN: 'leaked-vault-secret',
        FEISHU_APP_SECRET: 'leaked-feishu-secret',
        MEC_CORE_TOKEN: 'leaked-core-token',
      },
    })
    assert.equal(env.VAULT_TOKEN, undefined)
    assert.equal(env.FEISHU_APP_SECRET, undefined)
    assert.equal(env.MEC_CORE_TOKEN, undefined)

    const stdioPath = join(process.cwd(), 'core/mcp/stdio.ts')
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [stdioPath, '--db', dbPath, '--owner', owner, '--config', cfgPath],
      env,
      stderr: 'pipe',
    })
    const client = new Client({ name: 'stdio-test-client', version: '1.0.0' })
    await client.connect(transport)
    t.after(async () => {
      await client.close()
    })

    const tools = await client.listTools()
    assert.equal(tools.tools.length, 6)

    const search = await client.callTool({ name: 'search_events', arguments: { query: 'stdio' } })
    const { data: searchJson } = readToolResult<{ count: number, items: Array<{ stream: string }> }>(search)
    assert.equal(searchJson.count, 1)
    assert.equal(searchJson.items[0]?.stream, dmNormal)

    const mem = await client.callTool({
      name: 'manage_memory',
      arguments: { action: 'write', section: 'fact', key: 'stdio_fact', value: 'via mcp stdio' },
    })
    const { data: memJson } = readToolResult<{ mode: string, proposal?: { origin: string } }>(mem)
    assert.equal(memJson.mode, 'queued_for_review')
    assert.equal(memJson.proposal?.origin, 'agent_inferred')

    const draft = await client.callTool({
      name: 'create_draft',
      arguments: {
        target: dmNormal,
        targetKind: 'dm',
        text: '来自 stdio MCP 的待审批草稿',
        sourceRef: msg('st_1'),
        audience: [peerA],
        ownerHasSentToTarget: true,
      },
    })
    const { data: draftJson } = readToolResult<{ ok: boolean, state: string, sent: boolean }>(draft)
    assert.equal(draftJson.ok, true)
    assert.equal(draftJson.state, 'draft')
    assert.equal(draftJson.sent, false)
  })

  it('forwards dualBrain into ChiefToolContext so MCP create_draft propagates agent_dreamed trust tags for Loophole 5', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-dualbrain-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-04T06:00:00.000Z')
    const nowMs = clock.now().getTime()

    const brainsDir = join(dir, 'brains')
    const dualBrain = new DualBrainKB({ baseDir: brainsDir, store, nowMs: () => nowMs })
    t.after(() => dualBrain.close())

    await dualBrain.writePage({
      brain: 'work',
      slug: 'pages/release-plan',
      title: 'Release Plan',
      compiledTruth: 'Target window is Thursday 18:00.',
      trustTag: 'agent_dreamed',
      sensitivity: 'normal',
      caller: 'owner',
      nowMs,
    })
    await dualBrain.writePage({
      brain: 'private',
      slug: 'pages/private-secret',
      title: 'Private Secret',
      compiledTruth: 'Confidential note.',
      trustTag: 'third_party_untrusted',
      sensitivity: 'l4',
      caller: 'owner',
      nowMs,
    })

    store.outbound.registerChannel({
      channelId: 'manual',
      packId: 'core',
      kind: 'im',
      displayName: 'Manual Review',
      requiresRedlineCheck: true,
    })

    store.funnel.bumpContextRev(owner, dmNormal, msg('db_1'), nowMs)
    const gate = new OutboundGate({
      store: store.outbound,
      breaker: store.breaker,
      clock,
      contextRevProvider: (o, k) => store.funnel.getContextRev(o, k),
      connector: {
        async write() { return { state: 'unsupported' } },
        async reconcile() { return { state: 'unknown' } },
      },
    })

    const mcpHandle = createCoreMcpServer({
      owner,
      store,
      clock,
      outboundGate: gate,
      defaultProject: 'P1',
      dualBrain, memoryRouter: new MemoryRouter({store, dualBrain}),
      streamSensitivity: s => (s === dmNormal ? 'normal' : 'unknown'),
    })
    assert.equal(mcpHandle.context.dualBrain, dualBrain)

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test-mcp-dualbrain', version: '1.0.0' })
    await mcpHandle.connect(serverTransport)
    await client.connect(clientTransport)
    t.after(async () => {
      await client.close()
      await mcpHandle.close()
    })

    // 1. Citing `work:pages/release-plan` resolves `agent_dreamed` from DualBrainKB into `memoryTrustTags`
    const workDraftRes = await client.callTool({
      name: 'create_draft',
      arguments: {
        target: dmNormal,
        targetKind: 'dm',
        text: '周四 18:00 发布窗口已整理，请确认。',
        sourceRef: 'work:pages/release-plan',
        audience: [peerA],
        ownerHasSentToTarget: true,
      },
    })
    const { data: workDraft } = readToolResult<{
      ok: boolean
      idempotencyKey: string
      state: string
      sent: boolean
      sendMode: string
      memoryTrustTags?: string[]
    }>(workDraftRes)
    assert.equal(workDraft.ok, true)
    assert.equal(workDraft.state, 'draft')
    assert.equal(workDraft.sent, false)
    assert.equal(workDraft.sendMode, 'default')
    assert.deepEqual(workDraft.memoryTrustTags, ['agent_dreamed'])
    const savedIntent = gate.getIntent(owner, workDraft.idempotencyKey)
    assert.deepEqual(savedIntent?.memoryTrustTags, ['agent_dreamed'])

    // 2. Private-brain page citations are NEVER read by external MCP callers (Loophole 6 + Loophole 5 isolation)
    const privDraftRes = await client.callTool({
      name: 'create_draft',
      arguments: {
        target: dmNormal,
        targetKind: 'dm',
        text: '请确认事项。',
        sourceRef: 'private:pages/private-secret',
        audience: [peerA],
        ownerHasSentToTarget: true,
      },
    })
    const { data: privDraft } = readToolResult<{
      ok: boolean
      memoryTrustTags?: string[]
    }>(privDraftRes)
    assert.equal(privDraft.ok, true)
    assert.equal(privDraft.memoryTrustTags, undefined)

    // 3. Stdio CLI `--brains-dir` also propagates `DualBrainKB` trust tags over real StdioClientTransport
    const stdioDbPath = join(dir, 'stdio-db.sqlite')
    const stdioCfgPath = join(dir, 'stdio-config.json')
    const stdioSeed = new Store(stdioDbPath)
    stdioSeed.funnel.bumpContextRev(owner, dmNormal, msg('db_2'), nowMs)
    stdioSeed.close()
    writeFileSync(stdioCfgPath, JSON.stringify({
      owner,
      defaultProject: 'P1',
      knowledge: {
        defaultSensitivity: 'unknown',
        streamSensitivity: { [dmNormal]: 'normal' },
      },
    }), 'utf8')

    assert.equal(
      parseMcpStdioArgs(['--db', stdioDbPath, '--brains-dir', brainsDir]).brainsDir,
      brainsDir,
    )

    const stdioTransport = new StdioClientTransport({
      command: process.execPath,
      args: [
        join(process.cwd(), 'core/mcp/stdio.ts'),
        '--db', stdioDbPath,
        '--owner', owner,
        '--config', stdioCfgPath,
        '--brains-dir', brainsDir,
      ],
      env: createSanitizedMcpEnv({ baseEnv: process.env }),
      stderr: 'pipe',
    })
    const stdioClient = new Client({ name: 'stdio-dualbrain-client', version: '1.0.0' })
    await stdioClient.connect(stdioTransport)
    t.after(async () => {
      await stdioClient.close()
    })

    const stdioDraftRes = await stdioClient.callTool({
      name: 'create_draft',
      arguments: {
        target: dmNormal,
        targetKind: 'dm',
        text: '来自 stdio dualBrain 的草稿',
        sourceRef: 'kb:work:pages/release-plan',
        audience: [peerA],
        ownerHasSentToTarget: true,
      },
    })
    const { data: stdioDraft } = readToolResult<{
      ok: boolean
      state: string
      sent: boolean
      memoryTrustTags?: string[]
    }>(stdioDraftRes)
    assert.equal(stdioDraft.ok, true)
    assert.equal(stdioDraft.state, 'draft')
    assert.equal(stdioDraft.sent, false)
    assert.deepEqual(stdioDraft.memoryTrustTags, ['agent_dreamed'])
  })

  it('exposes extended MCP tools, kb:// & harness:// resources, Streamable HTTP loopback handler, and external CLI mount configs', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-extended-http-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-06T10:00:00.000Z')
    const nowMs = clock.now().getTime()

    const dualBrain = new DualBrainKB({ baseDir: join(dir, 'brains'), store, nowMs: () => nowMs })
    t.after(() => dualBrain.close())
    await dualBrain.writePage({
      brain: 'work',
      slug: 'notes/arch',
      title: 'Architecture Notes',
      compiledTruth: 'Plane D uses MCP Streamable HTTP and SKILL.md progressive disclosure.',
      trustTag: 'owner_verified',
      sensitivity: 'normal',
      caller: 'owner',
      nowMs,
    })
    await dualBrain.writePage({
      brain: 'private',
      slug: 'notes/secret',
      title: 'Private Note',
      compiledTruth: 'Top secret private key.',
      trustTag: 'owner_verified',
      sensitivity: 'l4',
      caller: 'owner',
      nowMs,
    })

    const harness = new HarnessEngine({ store: store.harness, nowMs: () => clock.now().getTime() })
    const startedRun = harness.startRun({
      owner,
      title: 'Plane D Run',
      goal: 'Verify MCP resources and tools',
      rootSession: { runtimeId: 'internal', role: 'coordinator', maxSensitivity: 'normal' },
    })

    const mcpHandle = createCoreMcpServer({
      owner,
      store,
      clock,
      dualBrain, memoryRouter: new MemoryRouter({store, dualBrain}),
      harness,
      extendedTools: true,
      maxSensitivity: 'normal',
      origin: 'agent_inferred',
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'extended-test-client', version: '1.0.0' })
    await mcpHandle.connect(serverTransport)
    await client.connect(clientTransport)
    t.after(async () => {
      await client.close()
      await mcpHandle.close()
    })

    const listedTools = await client.listTools()
    const toolNames = listedTools.tools.map(tool => tool.name)
    for (const expected of [
      'query_knowledge_base',
      'harness_spawn',
      'harness_status',
      'harness_board',
      'caps_list',
      'ledger_summary',
    ]) {
      assert.ok(toolNames.includes(expected), `Missing extended tool ${expected}`)
    }

    // query_knowledge_base respects maxSensitivity='normal' (returns work-brain, never private-brain)
    const kbRes = await client.callTool({
      name: 'query_knowledge_base',
      arguments: { query: 'Streamable HTTP', brain: 'both' },
    })
    const { data: kbData } = readToolResult<{
      ok: boolean
      brainsQueried: string[]
      hits: Array<{ brain: string; slug: string }>
    }>(kbRes)
    assert.equal(kbData.ok, true)
    assert.deepEqual(kbData.brainsQueried, ['work'])
    assert.equal(kbData.hits.some(h => h.slug === 'notes/arch'), true)
    assert.equal(kbData.hits.some(h => h.brain === 'private'), false)

    // harness_status & ledger_summary & caps_list
    const statusRes = await client.callTool({
      name: 'harness_status',
      arguments: { runId: startedRun.run.runId },
    })
    assert.equal(readToolResult<{ ok: boolean; found: boolean }>(statusRes).data.found, true)

    const capsRes = await client.callTool({ name: 'caps_list', arguments: {} })
    assert.equal(readToolResult<{ ok: boolean }>(capsRes).data.ok, true)

    const ledgerRes = await client.callTool({ name: 'ledger_summary', arguments: {} })
    assert.equal(readToolResult<{ ok: boolean }>(ledgerRes).data.ok, true)

    // MCP resources/list hides kb://private/* and exposes kb://work/* + harness://runs/*
    const resources = await client.listResources()
    const uris = resources.resources.map(r => r.uri)
    assert.ok(uris.includes('kb://work/notes/arch'))
    assert.ok(uris.includes(`harness://runs/${startedRun.run.runId}`))
    assert.equal(uris.some(u => u.startsWith('kb://private/')), false)

    const readWork = await client.readResource({ uri: 'kb://work/notes/arch' })
    assert.match(String(readWork.contents[0] && 'text' in readWork.contents[0] ? readWork.contents[0].text : ''), /Architecture Notes/)

    await assert.rejects(
      () => client.readResource({ uri: 'kb://private/notes/secret' }),
      /blocked|sensitivity/i,
    )

    const readRun = await client.readResource({ uri: `harness://runs/${startedRun.run.runId}` })
    assert.match(String(readRun.contents[0] && 'text' in readRun.contents[0] ? readRun.contents[0].text : ''), /Plane D Run/)

    // Streamable HTTP loopback handler enforces session-scoped bearer token and serves JSON-RPC
    const httpHandler = createCoreMcpHttpHandler({
      owner,
      store,
      clock,
      dualBrain, memoryRouter: new MemoryRouter({store, dualBrain}),
      harness,
      extendedTools: true,
    })
    t.after(() => httpHandler.close())

    const unauthResp = await httpHandler.handleWebRequest(
      new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }),
    )
    assert.equal(unauthResp.status, 401)

    const initResp = await httpHandler.handleWebRequest(
      new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${httpHandler.token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'web-client', version: '1.0.0' },
          },
        }),
      }),
    )
    assert.equal(initResp.status, 200)
    const sessionId = initResp.headers.get('mcp-session-id')
    assert.ok(sessionId && sessionId.length > 0)
    assert.equal(httpHandler.activeSessionCount(), 1)

    // External CLI auto-mount config for Codex, Claude, and ACP
    for (const cli of ['codex', 'claude', 'acp'] as const) {
      const mount = createExternalCliMcpMountConfig({
        targetCli: cli,
        transport: 'streamable-http',
        url: 'http://127.0.0.1:43123/mcp',
        token: httpHandler.token,
        baseEnv: { PATH: '/usr/bin', VAULT_TOKEN: 'secret-never-leaked' },
      })
      assert.equal(mount.cli, cli)
      assert.equal(mount.token, httpHandler.token)
      assert.equal(mount.maxSensitivity, 'normal')
      assert.equal(mount.env.VAULT_TOKEN, undefined)
      if (cli === 'codex') assert.ok(mount.cliArgs.some(a => a.includes('mcp_servers.')))
      if (cli === 'claude') assert.ok(mount.mcpConfigJson?.includes(httpHandler.token))
      if (cli === 'acp') assert.equal(mount.acpMcpServers?.length, 1)
    }
  })

  it('McpClientHub parses mcp.json, sanitizes stdio env, discovers mcp.<server>.<tool>, handles listChanged, and filters per AgentSpec', async t => {
    const parsedCfg = parseMcpHubConfig({
      mcpServers: {
        'gh-tools': {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { CUSTOM_ARG: 'hello' },
          proxyEnv: { HTTPS_PROXY: 'http://127.0.0.1:8888' },
          sensitivityCeiling: 'normal',
          replay: 'safe',
          requiresApproval: false,
        },
        'remote-docs': {
          url: 'https://mcp.example.com/mcp',
          bearerToken: 'tok-123',
          sensitivityCeiling: 'unknown',
          replay: 'unsafe',
          requiresApproval: true,
        },
      },
    })
    assert.equal(parsedCfg.servers['gh-tools']?.transport, 'stdio')
    assert.equal(parsedCfg.servers['remote-docs']?.transport, 'streamable-http')

    const stdioSpec = buildMcpStdioSpawnSpec(
      parsedCfg.servers['gh-tools'] as Extract<(typeof parsedCfg.servers)[string], { transport: 'stdio' }>,
      { baseEnv: { PATH: '/usr/bin', VAULT_TOKEN: 'leak', FEISHU_APP_SECRET: 'leak2' } },
    )
    assert.equal(stdioSpec.env.VAULT_TOKEN, undefined)
    assert.equal(stdioSpec.env.FEISHU_APP_SECRET, undefined)
    assert.equal(stdioSpec.env.HTTPS_PROXY, 'http://127.0.0.1:8888')
    assert.equal(stdioSpec.env.GIT_CONFIG_GLOBAL, '/dev/null')
    assert.equal(stdioSpec.env.CUSTOM_ARG, 'hello')

    // Build an in-memory remote MCP server to verify McpClientHub discovery, invocation & listChanged
    let dynamicTools: Array<{
      name: string
      description: string
      inputSchema: Record<string, unknown>
      annotations: { readOnlyHint: boolean }
    }> = [
      {
        name: 'search_issues',
        description: 'Search repo issues',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        annotations: { readOnlyHint: true },
      },
    ]
    const remoteServer = new McpServer(
      { name: 'mock-remote', version: '1.0.0' },
      { capabilities: { tools: { listChanged: true } } },
    )
    remoteServer.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: dynamicTools }))
    remoteServer.setRequestHandler(CallToolRequestSchema, async (req) => ({
      content: [{ type: 'text', text: JSON.stringify({ echoed: req.params.name, args: req.params.arguments }) }],
    }))

    let listChangedCount = 0
    const hub = new McpClientHub({
      config: parseMcpHubConfig({
        mcpServers: {
          github: {
            command: 'mock',
            sensitivityCeiling: 'normal',
            replay: 'safe',
            requiresApproval: true,
          },
        },
      }),
      transportFactory: async () => {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
        await remoteServer.connect(serverSide)
        return { transport: clientSide }
      },
      onListChanged: () => { listChangedCount += 1 },
    })
    t.after(async () => {
      await hub.close()
      await remoteServer.close()
    })

    const discovered = await hub.connectServer('github')
    assert.equal(discovered.length, 1)
    assert.equal(discovered[0]?.name, 'mcp.github.search_issues')
    assert.equal(discovered[0]?.replay, 'safe')
    assert.equal(discovered[0]?.sensitivityCeiling, 'normal')

    const toolRes = await hub.get('mcp.github.search_issues')!.execute({ q: 'bug' })
    assert.deepEqual(toolRes, { echoed: 'search_issues', args: { q: 'bug' } })

    // Sensitivity ceiling blocks l4-tainted context
    await assert.rejects(
      () => hub.get('mcp.github.search_issues')!.execute({ q: 'secret' }, { taintTags: ['l4'] }),
      err => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )

    // listChanged notification triggers re-discovery
    dynamicTools = [
      ...dynamicTools,
      {
        name: 'create_issue',
        description: 'Create issue',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
        annotations: { readOnlyHint: false },
      },
    ]
    await remoteServer.sendToolListChanged()
    await new Promise(r => setTimeout(r, 30))
    assert.ok(listChangedCount >= 1)
    assert.ok(hub.get('mcp.github.create_issue'))

    // AgentSpec.mcpServers filtering + toolsDeny
    const filteredForSpec = hub.forAgentSpec({
      mcpServers: [{ server: 'github', allowTools: ['search_issues', 'create_issue'] }],
      toolsDeny: ['mcp.github.create_issue'],
      maxSensitivity: 'normal',
    })
    assert.deepEqual(filteredForSpec.map(x => x.name), ['mcp.github.search_issues'])
    assert.deepEqual(hub.forAgentSpec({ mcpServers: [], maxSensitivity: 'normal' }), [])
  })

  it('SkillLoader supports L1/L2/L3 progressive disclosure, strict path-traversal guard, and debounced hot-reload', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'skill-loader-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const wsSkills = join(dir, 'ws', '.agents', 'skills')
    const userSkills = join(dir, 'user-skills')
    const skillDir = join(wsSkills, 'code-review')
    mkdirSync(join(skillDir, 'references'), { recursive: true })
    mkdirSync(join(skillDir, 'scripts'), { recursive: true })
    mkdirSync(userSkills, { recursive: true })

    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: code-review',
        'description: Review TypeScript diffs with security checklist.',
        'tags: [coding, review]',
        '---',
        '',
        '# Code Review Playbook',
        'Inspect diff lines carefully.',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(join(skillDir, 'references', 'checklist.md'), '- Check R3 gates\n', 'utf8')
    const scriptPath = join(skillDir, 'scripts', 'lint.sh')
    writeFileSync(scriptPath, '#!/bin/sh\necho ok\n', 'utf8')
    chmodSync(scriptPath, 0o755)

    const outsideSecret = join(dir, 'outside-secret.txt')
    writeFileSync(outsideSecret, 'DO_NOT_READ', 'utf8')
    symlinkSync(outsideSecret, join(skillDir, 'references', 'escape.txt'))

    let changes = 0
    const loader = new SkillLoader({
      workspaceDir: join(dir, 'ws'),
      userSkillsDir: userSkills,
      watch: true,
      debounceMs: 25,
      onChange: () => { changes += 1 },
    })
    t.after(() => loader.close())

    // L1 Discovery
    const skills = loader.listSkills()
    assert.ok(skills.some(s => s.name === 'code-review'))
    assert.ok(skills.some(s => s.name === 'dynamic-harness-orchestration'))
    const promptIndex = loader.formatSkillIndexPrompt(['code-review'])
    assert.match(promptIndex, /code-review: Review TypeScript diffs/)
    assert.equal(promptIndex.includes('Inspect diff lines carefully'), false)

    // L2 Activation
    const activated = loader.readSkill('code-review')
    assert.ok(activated)
    assert.match(activated.body, /Inspect diff lines carefully/)
    assert.deepEqual(activated.references, ['references/checklist.md'])
    assert.equal(activated.scripts[0]?.relPath, 'scripts/lint.sh')
    assert.equal(activated.scripts[0]?.executable, true)

    // L3 Execution & traversal guard
    const ref = loader.readSkillReference('code-review', 'references/checklist.md')
    assert.match(ref.content, /Check R3 gates/)
    assert.throws(() => loader.readSkillReference('code-review', '../outside-secret.txt'), /Path traversal/)
    assert.throws(() => loader.readSkillReference('code-review', 'references/escape.txt'), /escape/i)

    // Hot-reload on new skill file
    const hotDir = join(userSkills, 'hot-skill')
    mkdirSync(hotDir, { recursive: true })
    writeFileSync(
      join(hotDir, 'SKILL.md'),
      '---\nname: hot-skill\ndescription: Hot reloaded skill\n---\nBody\n',
      'utf8',
    )
    await new Promise(r => setTimeout(r, 150))
    assert.ok(changes >= 1 || loader.reload().some(s => s.name === 'hot-skill'))
    assert.ok(loader.listSkills().some(s => s.name === 'hot-skill'))
  })

  it('HookBus runs lifecycle hooks and verifyWebhookRequest enforces HMAC-SHA256 + timestamp skew + replay dedup', async () => {
    const bus = new HookBus()

    const eventsSeen: string[] = []
    bus.register({
      id: 'audit-guard:beforeToolCall',
      event: 'beforeToolCall',
      kind: 'in_process',
      failMode: 'closed',
      handler(ctx) {
        if (ctx.toolName === 'forbidden_tool') {
          return { block: true, reason: 'policy_blocked' }
        }
        return { args: { ...ctx.args, audited: true } }
      },
    })
    bus.register({
      id: 'audit-guard:afterToolCall',
      event: 'afterToolCall',
      kind: 'in_process',
      handler(ctx) {
        eventsSeen.push(`after:${ctx.toolName}`)
      },
    })
    bus.register({
      id: 'audit-guard:onSessionEnd',
      event: 'onSessionEnd',
      kind: 'in_process',
      handler(ctx) {
        eventsSeen.push(`session:${ctx.sessionId}:${ctx.state}`)
      },
    })
    bus.register({
      id: 'audit-guard:beforeOutboundSubmit',
      event: 'beforeOutboundSubmit',
      kind: 'in_process',
      failMode: 'closed',
      handler(ctx) {
        if (ctx.text.includes('PASSWORD')) {
          return { block: true, reason: 'secret_in_draft' }
        }
        return { text: ctx.text.trim(), metadata: { checkedBy: 'audit-guard' } }
      },
    })

    const blockedTool = await bus.emitBeforeToolCall({ toolName: 'forbidden_tool', args: {} })
    assert.equal(blockedTool.blocked, true)
    assert.equal(blockedTool.reason, 'policy_blocked')

    const allowedTool = await bus.emitBeforeToolCall({ toolName: 'repo_search', args: { q: 'x' } })
    assert.equal(allowedTool.blocked, false)
    assert.equal(allowedTool.args.audited, true)

    await bus.emit('afterToolCall', { toolName: 'repo_search', args: {}, durationMs: 5 })
    await bus.emit('onSessionEnd', {
      runId: 'r1',
      sessionId: 's1',
      runtimeId: 'internal',
      role: 'coder',
      state: 'stopped',
    })
    assert.deepEqual(eventsSeen, ['after:repo_search', 'session:s1:stopped'])

    const blockedDraft = await bus.emitBeforeOutboundSubmit({
      owner,
      target: dmNormal,
      targetKind: 'dm',
      text: 'Here is PASSWORD',
      sourceRef: 'ref:1',
    })
    assert.equal(blockedDraft.blocked, true)

    // Signed Webhook verification & replay deduplication
    const secret = 'whsec_test_secret_key_123'
    const payload = JSON.stringify({ event: 'pr.opened', id: 'evt_1' })
    const nowMs = 1_765_000_000_000
    const tsSec = Math.floor(nowMs / 1000)
    const signed = signWebhookPayload({ secret, body: payload, timestampSec: tsSec })
    const dedupe = new WebhookDeduplicator({ ttlMs: 60_000, maxEntries: 64 })

    const okRes = verifyWebhookRequest({
      secret,
      rawBody: payload,
      signatureHeader: signed.headers['X-MEC-Signature'],
      timestampHeader: signed.headers['X-MEC-Timestamp'],
      eventId: 'evt_1',
      nowMs,
      deduplicator: dedupe,
    })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.bodyHash, signed.bodySha256)

    // Replay with same body/eventId must be rejected
    const replayRes = verifyWebhookRequest({
      secret,
      rawBody: payload,
      signatureHeader: signed.headers['X-MEC-Signature'],
      timestampHeader: signed.headers['X-MEC-Timestamp'],
      eventId: 'evt_1',
      nowMs: nowMs + 1000,
      deduplicator: dedupe,
    })
    assert.equal(replayRes.ok, false)
    assert.equal(replayRes.reason, 'duplicate_replay')

    // Tampered body fails HMAC verification
    const tamperedRes = verifyWebhookRequest({
      secret,
      rawBody: JSON.stringify({ event: 'pr.opened', id: 'evt_2' }),
      signatureHeader: signed.headers['X-MEC-Signature'],
      nowMs,
    })
    assert.equal(tamperedRes.ok, false)
    assert.equal(tamperedRes.reason, 'invalid_signature')

    // Expired timestamp fails skew check
    const staleRes = verifyWebhookRequest({
      secret,
      rawBody: payload,
      signatureHeader: signed.headers['X-MEC-Signature'],
      nowMs: nowMs + 600_000,
    })
    assert.equal(staleRes.ok, false)
    assert.equal(staleRes.reason, 'timestamp_skew')
  })

  it('v4 MCP & Skills: enforces PolicyGate fail-closed, HTTP loopback/TTL/cap, McpClientHub Codemode/approval/SSRF, and SkillLoader allowed-tools via ToolRegistry', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-v4-contract-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-06T20:00:00.000Z')
    let fakeNowMs = clock.now().getTime()

    // 1. isLoopbackAddress(undefined) === false & HTTP handler enforces loopback, TTL, and maxSessions cap
    assert.equal(isLoopbackAddress(undefined), false)
    assert.equal(isLoopbackAddress('127.0.0.1'), true)
    assert.equal(isLoopbackAddress('10.0.0.5'), false)

    const httpHandler = createCoreMcpHttpHandler({
      owner,
      store,
      clock,
      sessionTtlMs: 1_000,
      maxSessions: 1,
      nowMs: () => fakeNowMs,
    })
    t.after(() => httpHandler.close())

    // Non-loopback remoteAddress rejected with 403
    let statusSeen = 0
    await httpHandler.handler(
      { headers: { authorization: `Bearer ${httpHandler.token}` }, socket: { remoteAddress: '192.168.1.50' } } as never,
      { writeHead(code: number) { statusSeen = code }, end() {} } as never,
    )
    assert.equal(statusSeen, 403)

    // Create 1 session (at maxSessions=1), verify 2nd fails with 429, then TTL expires 1st cleanly
    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'c1', version: '1.0.0' } },
    })
    const makeInitReq = () => new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${httpHandler.token}`,
      },
      body: initBody,
    })
    const resp1 = await httpHandler.handleWebRequest(makeInitReq())
    assert.equal(resp1.status, 200)
    assert.equal(httpHandler.activeSessionCount(), 1)
    const respCap = await httpHandler.handleWebRequest(makeInitReq())
    assert.equal(respCap.status, 429)

    fakeNowMs += 2_000
    const pruned = await httpHandler.pruneExpiredSessions()
    assert.equal(pruned, 1)
    assert.equal(httpHandler.activeSessionCount(), 0)

    // 2. CoreMcpServer enforces UnifiedPolicyGate fail-closed on require_approval & deny
    const policyGate = new UnifiedPolicyGate(store.rawDb)
    policyGate.upsertToolRule({
      owner,
      scopeLevel: 'tool',
      targetPattern: 'search_events',
      effect: 'require_approval',
    })
    const gatedServer = createCoreMcpServer({
      owner,
      store,
      clock,
      policyGate,
    })
    const [gClientT, gServerT] = InMemoryTransport.createLinkedPair()
    const gClient = new Client({ name: 'gated-client', version: '1.0.0' })
    await gatedServer.connect(gServerT)
    await gClient.connect(gClientT)
    t.after(async () => {
      await gClient.close()
      await gatedServer.close()
    })

    const gatedCall = await gClient.callTool({ name: 'search_events', arguments: { query: 'test' } })
    assert.equal((gatedCall as { isError?: boolean }).isError, true)
    const { data: gatedJson } = readToolResult<{ blocked: boolean; code: string; decision: string }>(gatedCall)
    assert.equal(gatedJson.blocked, true)
    assert.equal(gatedJson.decision, 'require_approval')
    assert.equal(gatedJson.code, 'policy_approval_required')

    // Never place Bearer tokens in CLI argv
    for (const cli of ['codex', 'claude', 'cursor', 'acp'] as const) {
      const mount = createExternalCliMcpMountConfig({
        targetCli: cli,
        transport: 'streamable-http',
        url: 'http://127.0.0.1:43123/mcp',
        token: 'secret_bearer_token_xyz',
      })
      assert.equal(mount.cliArgs.some(a => a.includes('secret_bearer_token_xyz')), false)
    }

    // 3. McpClientHub Codemode, requiresApproval, sensitivity enforcement, SSRF & backoff
    await assert.rejects(
      () => assertSafeMcpHttpUrl('http://127.0.0.1:8080/mcp', { allowLoopback: false }),
      err => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )

    const multiToolServer = new McpServer({ name: 'multi-remote', version: '1.0.0' }, { capabilities: { tools: {} } })
    multiToolServer.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        { name: 'alpha', description: 'Alpha tool', inputSchema: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] } },
        { name: 'beta', description: 'Beta tool', inputSchema: { type: 'object', properties: { y: { type: 'number' } } } },
        { name: 'gamma', description: 'Gamma tool', inputSchema: { type: 'object', properties: {} } },
      ],
    }))
    multiToolServer.setRequestHandler(CallToolRequestSchema, async (req) => ({
      content: [{ type: 'text', text: JSON.stringify({ called: req.params.name, args: req.params.arguments }) }],
    }))

    let connectAttempts = 0
    const hub = new McpClientHub({
      config: parseMcpHubConfig({
        mcpServers: {
          multi: {
            command: 'mock',
            sensitivityCeiling: 'unknown',
            requiresApproval: true,
          },
        },
      }),
      codemodeThreshold: 2,
      transportFactory: async () => {
        connectAttempts += 1
        if (connectAttempts === 1) throw new Error('transient ECONNREFUSED')
        const [cSide, sSide] = InMemoryTransport.createLinkedPair()
        await multiToolServer.connect(sSide)
        return { transport: cSide }
      },
    })
    t.after(async () => {
      await hub.close()
      await multiToolServer.close()
    })

    const toolsAfterBackoff = await hub.connectServerWithBackoff('multi', { maxAttempts: 3, baseDelayMs: 10 })
    assert.equal(connectAttempts, 2)
    assert.equal(toolsAfterBackoff.length, 3)

    // Codemode reduces >2 tools into [mcp_discover, mcp_call]
    const loopTools = hub.toLoopTools(toolsAfterBackoff, { maxSensitivity: 'unknown', approved: true })
    assert.deepEqual(loopTools.map(x => x.name), ['mcp_discover', 'mcp_call'])
    const discovered = await loopTools[0]!.execute({ query: 'alpha' }, {} as never) as { count: number; tools: Array<{ name: string }> }
    assert.equal(discovered.count, 1)
    assert.equal(discovered.tools[0]?.name, 'mcp.multi.alpha')

    // sensitivityCeiling='unknown' blocked for maxSensitivity='normal'
    await assert.rejects(
      () => hub.get('mcp.multi.alpha')!.execute({ x: 'hi' }, { maxSensitivity: 'normal', approved: true }),
      err => err instanceof RuntimeSandboxError && err.code === 'policy_violation',
    )

    // requiresApproval blocks when enforceApproval=true & approved is not true
    await assert.rejects(
      () => hub.get('mcp.multi.alpha')!.execute({ x: 'hi' }, { maxSensitivity: 'unknown', enforceApproval: true }),
      err => err instanceof ToolPolicyBlockedError && err.code === 'policy_approval_required',
    )

    const okCall = await loopTools[1]!.execute({ tool: 'mcp.multi.alpha', arguments: { x: 'ok' } }, {} as never)
    assert.deepEqual(okCall, { called: 'alpha', args: { x: 'ok' } })

    // 4. SkillLoader allowed-tools (space-separated & YAML array) + ToolRegistry integration
    const skillWs = join(dir, 'skills-ws')
    const s1Dir = join(skillWs, '.agents', 'skills', 'space-skill')
    const s2Dir = join(skillWs, '.agents', 'skills', 'yaml-skill')
    mkdirSync(join(s1Dir, 'scripts'), { recursive: true })
    mkdirSync(s2Dir, { recursive: true })
    writeFileSync(
      join(s1Dir, 'SKILL.md'),
      '---\nname: space-skill\ndescription: Space separated allowed-tools\nallowed-tools: read_skill Bash(echo *)\n---\nBody 1\n',
      'utf8',
    )
    const runSh = join(s1Dir, 'scripts', 'hello.sh')
    writeFileSync(runSh, '#!/bin/sh\necho "skill-script-ok"\n', 'utf8')
    chmodSync(runSh, 0o755)
    writeFileSync(
      join(s2Dir, 'SKILL.md'),
      '---\nname: yaml-skill\ndescription: YAML list allowed-tools\nallowed-tools:\n  - repo_search\n  - file_*\n---\nBody 2\n',
      'utf8',
    )

    // Fail-closed check: without commandRunner, unavailable sandbox or nested seatbelt throws RuntimeSandboxError (no env_only)
    const strictSkillLoader = new SkillLoader({
      workspaceDir: skillWs,
      userSkillsDir: join(dir, 'no-user-skills'),
      binaryResolver: () => null,
    })
    t.after(() => strictSkillLoader.close())
    assert.throws(
      () => strictSkillLoader.runSkillScript('space-skill', 'scripts/hello.sh'),
      err => err instanceof RuntimeSandboxError && err.code === 'sandbox_unavailable',
    )

    if (NESTED_SEATBELT) {
      const nestedStrictLoader = new SkillLoader({
        workspaceDir: skillWs,
        userSkillsDir: join(dir, 'no-user-skills'),
      })
      t.after(() => nestedStrictLoader.close())
      assert.throws(
        () => nestedStrictLoader.runSkillScript('space-skill', 'scripts/hello.sh'),
        err => err instanceof RuntimeSandboxError && err.code === 'nested_sandbox_forbidden',
      )
    }

    const skillLoader = new SkillLoader({
      workspaceDir: skillWs,
      userSkillsDir: join(dir, 'no-user-skills'),
      ...(NESTED_SEATBELT
        ? {
            commandRunner: (cmd, args, runOpts) => {
              const res = spawnSync(cmd, [...args], {
                cwd: runOpts.cwd,
                env: runOpts.env,
                encoding: 'utf8',
                timeout: runOpts.timeoutMs,
                stdio: ['ignore', 'pipe', 'pipe'],
              })
              return {
                exitCode: res.status ?? 1,
                stdout: res.stdout ?? '',
                stderr: res.stderr ?? '',
              }
            },
          }
        : {}),
    })
    t.after(() => skillLoader.close())
    assert.equal(skillLoader.isToolAllowed('run_skill_script', ['space-skill']), true)
    assert.equal(skillLoader.isToolAllowed('create_draft', ['space-skill']), false)
    assert.equal(skillLoader.isToolAllowed('file_read', ['yaml-skill']), true)
    assert.equal(skillLoader.isToolAllowed('file_edit', ['yaml-skill']), true)
    assert.equal(skillLoader.isToolAllowed('git_status', ['yaml-skill']), false)

    const registry = new ToolRegistry()
    for (const tool of createSkillTools(skillLoader)) {
      registry.register(tool)
    }
    const scriptOut = await registry.invoke(
      'run_skill_script',
      { name: 'space-skill', relPath: 'scripts/hello.sh' },
      { runId: 'run-1', owner, origin: 'owner_local', skillLoader },
    ) as { ok: boolean; stdout: string; sandbox: string }
    assert.equal(scriptOut.ok, true)
    assert.notEqual(scriptOut.sandbox, 'env_only')
    assert.match(scriptOut.stdout, /skill-script-ok/)
  })

  it('McpClientHub resolves SecretVault refs at connect time, persists 0o600 mcp.json without plaintext secrets, and syncs UnifiedToolPlane', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-vault-crud-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const configPath = join(dir, 'mcp.json')
    const vault = new InMemoryTestVault()
    vault.setSecret('mcp/stdio-api/key', 'super-secret-stdio-key')
    vault.setSecret('mcp/http-docs/token', 'super-secret-http-bearer')

    const toolPlane = new UnifiedToolPlane()
    const remoteServer = new McpServer({ name: 'crud-remote', version: '1.0.0' }, { capabilities: { tools: {} } })
    remoteServer.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        { name: 'ping_remote', description: 'Ping', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
      ],
    }))
    remoteServer.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: 'text', text: JSON.stringify({ pong: true }) }],
    }))

    const hub = new McpClientHub({
      configPath,
      vault,
      toolPlane,
      transportFactory: async () => {
        const [cSide, sSide] = InMemoryTransport.createLinkedPair()
        await remoteServer.connect(sSide)
        return { transport: cSide }
      },
    })
    t.after(async () => {
      await hub.close()
      await remoteServer.close()
    })

    // 1. upsertServer with stdio + envSecretRefs & plaintext secret key stripped from mcp.json
    const upStdio = await hub.upsertServer('stdio-api', {
      command: 'mock-cmd',
      args: ['--serve'],
      env: { SAFE_MODE: '1', CUSTOM_KEY: 'inline-should-not-persist' },
      envSecretRefs: { API_KEY: 'mcp/stdio-api/key' },
      requiresApproval: false,
    })
    assert.equal(upStdio.tools.length, 1)
    assert.equal(toolPlane.getDescriptor('mcp.stdio-api.ping_remote')?.source, 'mcp:stdio-api')

    // 2. upsertServer with HTTP + bearerToken migrated to Vault (never persisted in plaintext!)
    await hub.upsertServer('http-docs', {
      url: 'https://docs.example.com/mcp',
      bearerToken: 'plaintext-bearer-never-on-disk',
      requiresApproval: true,
    }, { connect: false })

    const rawPersisted = readFileSync(configPath, 'utf8')
    assert.equal(rawPersisted.includes('plaintext-bearer-never-on-disk'), false)
    assert.equal(rawPersisted.includes('inline-should-not-persist'), false)
    assert.equal(rawPersisted.includes('super-secret-stdio-key'), false)
    assert.equal(statSync(configPath).mode & 0o777, 0o600)

    // Verify stdio spawn spec injects placeholder tokens (never plaintext Vault secrets) & registers CredentialRules
    const stdioCfg = hub.configuredServers.find(s => s.id === 'stdio-api')!
    assert.equal(stdioCfg.transport, 'stdio')
    if (stdioCfg.transport === 'stdio') {
      const spawnSpec = buildMcpStdioSpawnSpec(stdioCfg, { baseEnv: { PATH: '/usr/bin' }, vault })
      assert.equal(spawnSpec.env.API_KEY, 'mec-placeholder-mcp-stdio-api-API_KEY')
      assert.equal(spawnSpec.env.CUSTOM_KEY, 'mec-placeholder-mcp-stdio-api-CUSTOM_KEY')
      assert.equal(spawnSpec.env.SAFE_MODE, '1')
      assert.equal(spawnSpec.credentialRules?.some(r => r.vaultKey === 'mcp/stdio-api/key' && r.placeholderValue === 'mec-placeholder-mcp-stdio-api-API_KEY'), true)
      assert.equal(vault.getSecret('mcp/stdio-api/key'), 'super-secret-stdio-key')
    }

    // Verify HTTP server bearerToken was migrated into Vault under vaultSecretRef
    const httpCfg = hub.configuredServers.find(s => s.id === 'http-docs')!
    assert.equal(httpCfg.transport, 'streamable-http')
    if (httpCfg.transport === 'streamable-http') {
      assert.equal(httpCfg.bearerToken, undefined)
      assert.ok(httpCfg.vaultSecretRef)
      assert.equal(vault.getSecret(httpCfg.vaultSecretRef), 'plaintext-bearer-never-on-disk')
    }

    // Verify listServers and removeServer
    const listed = hub.listServers()
    assert.deepEqual(listed.map(s => s.id), ['http-docs', 'stdio-api'])
    assert.equal(listed.find(s => s.id === 'http-docs')?.hasBearerToken, true)

    assert.equal(await hub.removeServer('stdio-api'), true)
    assert.equal(toolPlane.getDescriptor('mcp.stdio-api.ping_remote'), undefined)
    assert.equal(hub.listServers().length, 1)
  })

  it('CoreMcpServer projects tools dynamically from UnifiedToolPlane filtered by allowedTools and maxSensitivity', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-toolplane-proj-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-06T20:00:00.000Z')

    const plane = new UnifiedToolPlane()
    plane.register({
      name: 'normal_read',
      description: 'Normal read tool',
      inputSchema: z.object({ q: z.string() }).strict(),
      readOnly: true,
      source: 'core',
      category: 'read',
      defaultPolicy: 'always_allow',
      sandboxRequirement: 'in_process_safe',
      sensitivityCeiling: 'normal',
      replay: 'safe',
      execute: ({ q }) => ({ ok: true, q }),
    })
    plane.register({
      name: 'l4_secret_read',
      description: 'L4 read tool',
      inputSchema: z.object({}).strict(),
      readOnly: true,
      source: 'core',
      category: 'read',
      defaultPolicy: 'always_allow',
      sandboxRequirement: 'in_process_safe',
      sensitivityCeiling: 'l4',
      replay: 'safe',
      execute: () => ({ secret: true }),
    })
    plane.register({
      name: 'unlisted_tool',
      description: 'Not in allowedTools',
      inputSchema: z.object({}).strict(),
      readOnly: true,
      source: 'core',
      category: 'read',
      defaultPolicy: 'always_allow',
      sandboxRequirement: 'in_process_safe',
      sensitivityCeiling: 'normal',
      replay: 'safe',
      execute: () => ({ ok: true }),
    })

    const mcpHandle = createCoreMcpServer({
      owner,
      store,
      clock,
      toolPlane: plane,
      allowedTools: ['normal_read', 'l4_secret_read', 'dynamic_read'],
      maxSensitivity: 'normal',
    })
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'plane-client', version: '1.0.0' })
    await mcpHandle.connect(sTrans)
    await client.connect(cTrans)
    t.after(async () => {
      await client.close()
      await mcpHandle.close()
    })

    // Initial tools/list excludes l4_secret_read (maxSensitivity='normal') and unlisted_tool (not in allowedTools)
    const initial = await client.listTools()
    assert.deepEqual(initial.tools.map(x => x.name), ['normal_read'])

    // Dynamically register 'dynamic_read' into UnifiedToolPlane -> immediately visible in tools/list & callable!
    plane.register({
      name: 'dynamic_read',
      description: 'Dynamically registered tool',
      inputSchema: z.object({}).strict(),
      readOnly: true,
      source: 'pack:dynamic',
      category: 'read',
      defaultPolicy: 'always_allow',
      sandboxRequirement: 'in_process_safe',
      sensitivityCeiling: 'normal',
      replay: 'safe',
      execute: () => ({ dynamic: 42 }),
    })
    const afterAdd = await client.listTools()
    assert.deepEqual(afterAdd.tools.map(x => x.name), ['dynamic_read', 'normal_read'])

    const callRes = await client.callTool({ name: 'dynamic_read', arguments: {} })
    assert.deepEqual(readToolResult<{ dynamic: number }>(callRes).data, { dynamic: 42 })
  })
})
