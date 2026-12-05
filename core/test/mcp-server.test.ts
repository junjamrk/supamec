import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { Capabilities } from '../capabilities.ts'
import { createChiefTools } from '../chief/tools.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef, type Change, type Ref } from '../domain.ts'
import { createEngine } from '../engine.ts'
import { DualBrainKB } from '../knowledge/dual-brain.ts'
import { createCoreMcpServer, createSanitizedMcpEnv } from '../mcp/server.ts'
import { parseMcpStdioArgs, sanitizeProcessEnvForMcp } from '../mcp/stdio.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundError } from '../outbound/intents.ts'
import { RuntimeSandboxError } from '../runtime/sandbox-error.ts'
import { Store } from '../storage/store.ts'
import { loopbackClient } from './loopback.ts'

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
    store.superAgent.bumpContextRev(owner, dmNormal, msg('n2'), nowMs)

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
    store.superAgent.upsertCandidate({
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
    store.superAgent.upsertCandidate({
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
    store.superAgent.upsertCandidate({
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
    store.superAgent.upsertCandidate({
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
    store.superAgent.writeMemory({
      owner,
      section: 'fact',
      project: 'P1',
      key: 'release_window',
      value: '每周四 18:00 发布',
      origin: 'owner_local',
      at: nowMs - 1000,
    })
    store.superAgent.writeMemory({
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

    let writeCalls = 0
    const gate = new OutboundGate({
      store: store.outbound,
      breaker: store.breaker,
      clock,
      contextRevProvider: (o, k) => store.superAgent.getContextRev(o, k),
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
    assert.equal(store.superAgent.listMemory(owner).length, 2) // untouched!
    assert.equal(store.superAgent.listLearnings(owner, 'pending')[0]?.origin, 'agent_inferred')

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
      AIU_CORE_TOKEN: 'core-secret-1',
      X_AIU_TOKEN: 'x-secret-2',
      AIU_API_TOKEN: 'api-secret-3',
      AIU_VAULT_KEY: 'vault-key-4',
      VAULT_TOKEN: 'vault-token-5',
      SUPERAGENT_VAULT_MASTER: 'vault-master-6',
      KEYCHAIN_ITEM_KEY: 'keychain-7',
      FEISHU_APP_SECRET: 'feishu-secret-8',
      LARK_APP_ID: 'lark-id-9',
      TENANT_ACCESS_TOKEN: 'tat-10',
      USER_ACCESS_TOKEN: 'uat-11',
      APP_SECRET: 'app-secret-12',
      AIU_GATEWAY_KEY: 'gw-key-13',
      AIU_PRIVATE_BRAIN_DIR: '/Users/test/.aiu-spy/brains/private-brain',
      CUSTOM_PATH: '/Users/test/.aiu-spy/brains/private-brain/sub',
    }

    const clean = createSanitizedMcpEnv({ baseEnv: dirtyEnv })
    assert.equal(clean.PATH, '/usr/bin:/bin')
    assert.equal(clean.HOME, '/Users/test')
    for (const forbidden of [
      'AIU_CORE_TOKEN',
      'X_AIU_TOKEN',
      'AIU_API_TOKEN',
      'AIU_VAULT_KEY',
      'VAULT_TOKEN',
      'SUPERAGENT_VAULT_MASTER',
      'KEYCHAIN_ITEM_KEY',
      'FEISHU_APP_SECRET',
      'LARK_APP_ID',
      'TENANT_ACCESS_TOKEN',
      'USER_ACCESS_TOKEN',
      'APP_SECRET',
      'AIU_GATEWAY_KEY',
      'AIU_PRIVATE_BRAIN_DIR',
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
    assert.equal(inPlaceEnv.AIU_CORE_TOKEN, undefined)
    assert.equal(inPlaceEnv.PATH, '/usr/bin:/bin')
  })

  it('maps mcp_tool and agent_run provenance in resolveRequestProvenance to agent_inferred instead of im_inferred', async t => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'mcp-prov-api-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const clock = new VirtualClock('2026-12-04T06:00:00.000Z')
    const token = 'mcp-prov-token'

    const engine = createEngine({
      connectors: {},
      capabilities: [],
      clock,
      dbPath: join(dir, 'prov.sqlite'),
      apiPort: 0,
      personalAccess: { owner, token, canView: () => true },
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

    const cases = [
      { key: 'k_mcp_body', body: { source: 'mcp_tool' }, headers: {}, expectedOrigin: 'agent_inferred' },
      { key: 'k_agent_body', body: { source: 'agent_run' }, headers: {}, expectedOrigin: 'agent_inferred' },
      { key: 'k_mcp_header', body: undefined, headers: { 'X-AIU-Source': 'mcp_tool' }, expectedOrigin: 'agent_inferred' },
      { key: 'k_session_hdr', body: undefined, headers: { 'X-AIU-Agent-Session': 'sess_1' }, expectedOrigin: 'agent_inferred' },
      { key: 'k_im_body', body: { source: 'im_inferred' }, headers: {}, expectedOrigin: 'im_inferred' },
      { key: 'k_sys_body', body: { source: 'system_observation' }, headers: {}, expectedOrigin: 'system_observation' },
    ] as const

    for (const c of cases) {
      const res = await request(`${url}/api/memory`, {
        method: 'POST',
        headers: { 'X-AIU-Token': token, 'Content-Type': 'application/json', ...c.headers },
        body: JSON.stringify({
          section: 'fact',
          key: c.key,
          value: 'val',
          ...(c.body ? { provenance: c.body } : {}),
        }),
      })
      assert.equal(res.status, 200)
      const json = await res.json() as { applied: boolean, proposal?: { origin: string } }
      assert.equal(json.applied, false)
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
    seed.superAgent.bumpContextRev(owner, dmNormal, msg('st_1'), Date.parse(nowIso))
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
        AIU_CORE_TOKEN: 'leaked-core-token',
      },
    })
    assert.equal(env.VAULT_TOKEN, undefined)
    assert.equal(env.FEISHU_APP_SECRET, undefined)
    assert.equal(env.AIU_CORE_TOKEN, undefined)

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

    store.superAgent.bumpContextRev(owner, dmNormal, msg('db_1'), nowMs)
    const gate = new OutboundGate({
      store: store.outbound,
      breaker: store.breaker,
      clock,
      contextRevProvider: (o, k) => store.superAgent.getContextRev(o, k),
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
      dualBrain,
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
    stdioSeed.superAgent.bumpContextRev(owner, dmNormal, msg('db_2'), nowMs)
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
})
