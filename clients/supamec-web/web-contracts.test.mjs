import test from 'node:test'
import assert from 'node:assert/strict'

import { flattenPermissions, readStoreRegistry } from './public/app-store-ui.js'
import { moneyChoice, packageInstaller, requestedDomains, saveMoneyDomains } from './public/app-approval.js'
import { AppBridge, projectSurface } from './public/app-bridge.js'
import { actionCardHtml, normalizeActionHistoryRow } from './public/session-surface.js'
import { buildPersonPageUrl, deleteSingleOwnerMemory, executeCascadingForget, normalizePersonSlugTail } from './public/brain-ui.js'
import { outboundModePillHtml, readOutboundControlState, setLiveOutboundMode } from './public/outbound-mode-ui.js'
import { resolveLiveOutboundFlag } from './public/workspace-ui.js'
import { createChiefAppCards } from './public/chief-app-cards.js'
import { createChiefStreamState, renderChiefLiveStreamHtml, resetChiefStreamOnScopeChange, streamChiefAsk } from './public/chief-stream.js'
import { buildCanvasActionPayload } from './public/clue-canvas.js'
import { buildLineAdjacency, topologicalOrder } from './public/clue-canvas-layout.js'
import { dispatchPlanDialogHtml, gatedHoldBannerHtml } from './public/clue-canvas-panels.js'
import { readSources } from './public/source-ui.js'
import { normalizeMcpSourceId, parseStaticArgsJson } from './public/mcp-source-wizard.js'
import { extractHostCommands, renderHarnessCockpitHtml, renderVerificationReceiptHtml } from './public/harness-cockpit-ui.js'
import { readWeeklyDecisionReport, renderShadowCalibrationBannerHtml, resolveSessionCalibration } from './public/decision-log-ui.js'
import { normalizeStructuredRows } from './public/builtin-surfaces.js'
import { cliIconHtml, coalesceWorktreeRows, scenarioList } from './public/session-view.js'
import { readFileSync } from 'node:fs'

const esc = s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

test('Store registry unwraps entry wrapper, keeps string snapshotSha256, and flattens full permissions (#1, #13)', async () => {
  const shaV2 = 'a'.repeat(64)
  const shaReg = 'b'.repeat(64)
  const items = await readStoreRegistry(async path => {
    if (path === '/core/apps') return { items: [] }
    if (path === '/core/apps/v2') {
      return {
        items: [{
          id: 'stock-desk',
          version: '2.1.0',
          revision: 7,
          snapshotSha256: shaV2,
          enabled: true,
          approvedPermissions: {
            egressDomains: ['api.alpaca.markets'],
            sourceIdsReadOnly: ['mcp.linear'],
            notifications: true,
            agent: { enabled: true, maxTokensPerHour: 25000, maxDailyCostUsd: 1.5 },
          },
        }],
      }
    }
    if (path === '/core/apps/registry') {
      return {
        items: [{
          registryId: 'official',
          registryName: 'SupaMec Official',
          publisherKeyId: 'pub_ed25519_01',
          entry: {
            id: 'macro-radar',
            kind: 'app',
            name: 'Macro Radar',
            version: '1.2.0',
            description: 'Live macro feed',
            author: 'SupaMec',
            snapshotSha256: shaReg,
            packageUrl: 'https://registry.supamec.dev/macro-radar.supamecpkg',
            permissions: { egressDomains: ['fred.stlouisfed.org'] },
          },
        }],
      }
    }
    throw new Error('Unexpected ' + path)
  })

  assert.equal(items.length, 2)
  const installed = items.find(i => i.id === 'stock-desk')
  assert.equal(installed.digest, shaV2, 'must use string snapshotSha256, never numeric revision')
  assert.equal(typeof installed.digest, 'string')
  assert(installed.permissions.includes('notifications:send'))
  assert(installed.permissions.some(p => p.includes('25000 tok/h') && p.includes('$1.5/day')))

  const regItem = items.find(i => i.id === 'macro-radar')
  assert(regItem, 'wrapped registry entry must not be dropped')
  assert.equal(regItem.registryId, 'official')
  assert.equal(regItem.publisher, 'pub_ed25519_01')
  assert.equal(regItem.digest, shaReg)
  assert.equal(regItem.installed, false)
  assert.deepEqual(flattenPermissions({ notifications: true }), ['notifications:send'])
})

test('AppBridge accepts multi-tab ui://app/tab resources and returns direct results for app/* RPC (#14)', async () => {
  const projected = projectSurface({
    appId: 'stock-desk',
    resource: 'ui://stock-desk/positions',
    html: '<html><head></head><body>Positions</body></html>',
    digest: 'c'.repeat(64),
    tabs: [
      { id: 'overview', title: 'Overview', default: true },
      { id: 'positions', title: 'Positions' },
    ],
    actions: [{
      id: 'place_order',
      title: 'Place Order',
      risk: 'money',
      involvesMoney: true,
      spendLimits: { currency: 'USD', maxPerAction: 500, maxDaily: 1000 },
    }],
  }, 'ui://stock-desk')

  assert.equal(projected.appId, 'stock-desk')
  assert.equal(projected.resource, 'ui://stock-desk')
  assert.equal(projected.surfaceResource, 'ui://stock-desk/positions')
  assert.equal(projected.actions[0].monetary.involvesMoney, true)
  assert.equal(projected.actions[0].monetary.maxAmountPerAction, 500)
  assert.equal(projected.actions[0].monetary.maxDailyAmount, 1000)

  // Verify AppBridge returns raw object for `app/*` and wrapped `{ content, structuredContent }` for `tools/call`
  const sent = []
  const listeners = new Map()
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevRO = globalThis.ResizeObserver
  const prevMO = globalThis.MutationObserver
  try {
    const guestWin = { postMessage: msg => sent.push(msg) }
    globalThis.window = {
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      removeEventListener: ev => listeners.delete(ev),
    }
    globalThis.document = { documentElement: { lang: 'en', dataset: { colorScheme: 'dark' } } }
    globalThis.ResizeObserver = class { observe() {} disconnect() {} }
    globalThis.MutationObserver = class { observe() {} disconnect() {} }

    const frame = {
      isConnected: true,
      contentWindow: guestWin,
      getBoundingClientRect: () => ({ width: 960, height: 640 }),
      hasAttribute: name => name === 'src',
      getAttribute: () => 'allow-scripts',
    }
    const bridge = new AppBridge({
      frame,
      active: () => true,
      surface: projected,
      sessionId: 'sess-1',
      onrpc: async (tool, args) => {
        if (tool === 'storage.get') return { key: args.key, value: { ticker: 'NVDA' } }
        if (tool === 'data.latest') return { appId: 'stock-desk', topic: '*', data: { price: 142.5 } }
        return null
      },
      onaction: async ({ requestId }) => ({ actionLogId: 'act_1', outcome: 'executed', requestId }),
    })

    await bridge.receive({ id: undefined, method: 'ui/notifications/sandbox-proxy-ready' })
    await bridge.receive({
      id: 1,
      method: 'ui/initialize',
      params: { protocolVersion: '2026-01-26', appCapabilities: {}, appInfo: { name: 'Stock', version: '2.0' } },
    })
    await bridge.receive({ id: undefined, method: 'ui/notifications/initialized' })

    await bridge.receive({ id: 2, method: 'app/storage.get', params: { key: 'watch' } })
    const appReply = sent.find(m => m.id === 2)
    assert.deepEqual(appReply.result, { key: 'watch', value: { ticker: 'NVDA' } }, 'app/* must resolve msg.result directly')

    await bridge.receive({ id: 3, method: 'tools/call', params: { name: 'data.latest', arguments: {} } })
    const mcpReply = sent.find(m => m.id === 3)
    assert.deepEqual(mcpReply.result.structuredContent, { appId: 'stock-desk', topic: '*', data: { price: 142.5 } })

    await bridge.receive({ id: 10, method: 'app/actions.invoke', params: { actionId: 'place_order', args: { qty: 1 } } })
    bridge.hotReloadSurface(projected)
    await bridge.receive({
      id: 1,
      method: 'ui/initialize',
      params: { protocolVersion: '2026-01-26', appCapabilities: {}, appInfo: { name: 'Stock', version: '2.0' } },
    })
    await bridge.receive({ id: undefined, method: 'ui/notifications/initialized' })
    await bridge.receive({ id: 10, method: 'app/actions.invoke', params: { actionId: 'place_order', args: { qty: 2 } } })
    const reloadedInvoke = sent.filter(m => m.id === 10).at(-1)
    assert(!reloadedInvoke.error, 'request IDs must reset across guest hot-reload generations')
    bridge.close()
  } finally {
    globalThis.window = prevWin
    globalThis.document = prevDoc
    globalThis.ResizeObserver = prevRO
    globalThis.MutationObserver = prevMO
  }
})

test('V2 action history row normalization maps outcomes, args, and timestamps (#4)', () => {
  const pending = normalizeActionHistoryRow({
    actionLogId: 'alog_99',
    actionId: 'wire_funds',
    outcome: 'pending_owner_approval',
    args: { to: 'acct_1' },
    redLines: ['external_money'],
    createdAtMs: 1735000000000,
    amount: 250,
    currency: 'USD',
  })
  assert.equal(pending.id, 'alog_99')
  assert.equal(pending.action, 'wire_funds')
  assert.equal(pending.status, 'pending')
  assert.deepEqual(pending.structuredAmount, { amount: 250, currency: 'USD' })

  const autoUndo = normalizeActionHistoryRow({
    actionLogId: 'alog_100',
    actionId: 'post_update',
    outcome: 'scheduled_auto_undo',
    undoDeadlineMs: 1735000005000,
  })
  assert.equal(autoUndo.status, 'auto_undo')
  assert.equal(autoUndo.rawOutcome, 'scheduled_auto_undo')
})

test('Brain single-row delete stays ID-scoped while Cascading Forget & Person Pages follow Core routes (#3, #19)', async () => {
  const calls = []
  const ctx = {
    ws: { brain: { failed: {} } },
    ui: { data: { can: { memory: true }, me: { memorySentences: [{ id: 'mem_1', text: 'Prefers concise morning briefings', record: { key: 'k1' } }] } } },
    apiPost: async (path, body) => { calls.push({ path, body }); return { deletedClaimIds: ['c1', 'c2'], deletedPages: ['p1'], deletedDocChunks: 4 } },
    refresh: async () => {},
    openInfo: () => {},
  }
  await deleteSingleOwnerMemory(ctx, 'mem_1')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, '/desk/me/memory')
  assert.deepEqual(calls[0].body, { action: 'delete', id: 'mem_1' })

  const purgeRes = await executeCascadingForget(ctx, { query: 'Project Vega', brains: ['work'] })
  assert.equal(calls[1].path, '/core/memory/forget')
  assert.deepEqual(calls[1].body, { query: 'Project Vega', brains: ['work'], reason: 'owner_cascading_forget' })
  assert.equal(purgeRes.deletedClaimIds.length, 2)

  assert.equal(buildPersonPageUrl({ title: 'Alice Chen' }), '/core/memory/pages/work/people/alice-chen')
  assert.equal(buildPersonPageUrl({ slug: 'people/lin-wei' }), '/core/memory/pages/work/people/lin-wei')
})

test('Outbound mode honors liveWrites=false, preserves keepAwake when launchd uninstalled, and surfaces errors (#8)', async () => {
  assert.equal(resolveLiveOutboundFlag({ liveWrites: false }), false)
  assert.equal(resolveLiveOutboundFlag(null), false)
  assert.equal(resolveLiveOutboundFlag({ liveWrites: true }), true)

  const seenPaths = []
  const state = await readOutboundControlState(async path => {
    seenPaths.push(path)
    if (path === '/core/outbound/mode') return { liveWrites: false, writerReady: false }
    if (path === '/core/policy/dials?scopeKey=outbound') return { resolved: { extra: { keepAwake: { value: true } } } }
    if (path === '/core/sources/daemon') return { installed: false, keepAwake: false }
    return null
  })
  assert(!seenPaths.includes('/core/daemon/status'))
  assert.equal(state.live, false)
  assert.equal(state.keepAwake, true, 'uninstalled launchd must not wipe keepAwake policy dial')

  await assert.rejects(
    () => setLiveOutboundMode({
      apiPost: async () => { throw new Error('Mode switch blocked') },
      apiWrite: async () => { throw new Error('Must not fall back to policy dials') },
    }, true),
    /Mode switch blocked/,
  )
})

test('Chief streaming sends the app being changed beside the question, processes tool_result, and rejects truncated EOF (#10)', async () => {
  const sentBodies = []
  const state = createChiefStreamState()
  const okCore = {
    async stream(_method, _path, { body, onEvent }) {
      sentBodies.push(body)
      onEvent({ type: 'tool_call', data: { call: { callId: 'tc_1', name: 'search_memory', argumentsJson: '{"q":"NVDA"}' } } })
      onEvent({ type: 'tool_result', data: { callId: 'tc_1', name: 'search_memory', output: 'found', isError: false } })
      onEvent({ type: 'text_delta', data: { delta: 'Updated ' } })
      onEvent({ type: 'done', data: { result: { answer: 'Updated Stock Desk.', verificationBadge: 'verifier_independent' } } })
      return null
    },
  }
  const reply = await streamChiefAsk(okCore, state, {
    question: 'Add stop-loss column',
    chiefFocus: { kind: 'app', targetId: 'stock-desk', title: 'Stock Desk', activeTabId: 'positions' },
  })
  assert.equal(sentBodies[0].question, 'Add stop-loss column')
  assert.deepEqual(sentBodies[0].chiefFocus, { kind: 'app', targetId: 'stock-desk', title: 'Stock Desk', activeTabId: 'positions' })
  assert.equal(reply.reply, 'Updated Stock Desk.')
  assert.equal(state.toolCalls[0].status, 'done')
  assert.equal(state.toolCalls[0].inputPreview, '{"q":"NVDA"}')

  // Truncated stream (text_delta followed by EOF without `done`) MUST reject
  const truncatedCore = {
    async stream(_m, _p, { onEvent }) {
      onEvent({ type: 'text_delta', data: { delta: 'Partial...' } })
      return null
    },
  }
  await assert.rejects(
    () => streamChiefAsk(truncatedCore, createChiefStreamState(), { question: 'Hello' }),
  )
})

test('Clue Canvas action payloads, unchecked dispatch consent, hold banners, and O(V+E) DAG order (#5, #11, #23)', () => {
  assert.deepEqual(
    buildCanvasActionPayload({ action: 'merge_frames', keepFrameId: 'f_keep', dropFrameId: 'f_drop' }, 'v9', 'req_1'),
    { action: 'merge_frames', keepFrameId: 'f_keep', dropFrameId: 'f_drop', baseVersion: 'v9', requestId: 'req_1' },
  )
  assert.deepEqual(
    buildCanvasActionPayload({ action: 'acknowledge_schedule', from: 'c1', to: 'c2', current: '2026-12-25T10:00:00Z' }, 'v9', 'req_2'),
    { action: 'acknowledge_schedule', from: 'c1', to: 'c2', current: '2026-12-25T10:00:00Z', baseVersion: 'v9', requestId: 'req_2' },
  )
  assert.deepEqual(
    buildCanvasActionPayload({ action: 'detach', card: 'c2', frameId: 'f1' }, 'v9', 'req_3'),
    { action: 'detach', card: 'c2', frameId: 'f1', baseVersion: 'v9', requestId: 'req_3' },
  )

  const board = {
    version: 'v9',
    needsOwner: [],
    frames: [{ id: 'f1', title: 'Launch', cards: ['c1', 'c2'] }],
    cards: [
      { id: 'c1', title: 'Spec', readiness: 'ready', source: 'slack', project: 'p1' },
      { id: 'c2', title: 'Ship', readiness: 'waiting', waitingFor: ['c1'], pausedBecause: 'Budget conflict', source: 'github', project: 'p1' },
    ],
    lines: [
      { from: 'c1', to: 'c2', kind: 'wait' },
      { from: 'c1', to: 'c2', kind: 'order' },
    ],
  }
  const plan = dispatchPlanDialogHtml(board, ['c2', 'c1'], [{ id: 'codex', title: 'Codex' }], 'codex', esc)
  assert.deepEqual(plan.cards, ['c1', 'c2'])
  assert(!plan.html.includes('name="ack" checked'), 'red-line acknowledgement must default unchecked')
  assert(plan.html.includes('data-op="send" disabled'), 'dispatch button must be disabled until ack checked')

  const holdHtml = gatedHoldBannerHtml(board, ['c2'], esc)
  assert(holdHtml.includes('data-unlink-hold'), 'must render wait-line remove button')
  assert(holdHtml.includes('Budget conflict'), 'must also render pausedBecause conflict hold')

  const adj = buildLineAdjacency(board.lines)
  assert.equal(adj.offsets.get(0), -14)
  assert.equal(adj.offsets.get(1), 14)
  assert.deepEqual(topologicalOrder(['c2', 'c1'], board.lines), ['c1', 'c2'])
})

test('Declarative sources, MCP wizard validation, Cockpit receipts, Shadow Calibration & Builtin Surfaces (#12, #15, #18, #20)', async () => {
  const rows = await readSources(async path => {
    if (path === '/core/sources') return { items: [] }
    if (path === '/core/sources/declarations') {
      return {
        builtin: [],
        registered: [{
          id: 'mcp.linear',
          platform: 'mcp',
          name: 'Linear Issues',
          origin: 'mcp',
          trusted: false,
          localOnly: true,
          enabled: true,
          risk: { level: 'low', note: 'Read-only MCP' },
        }],
      }
    }
    return null
  })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, 'mcp.linear')
  assert.equal(rows[0].localOnly, true)
  assert.equal(rows[0].trusted, false)

  assert.equal(normalizeMcpSourceId('Linear'), 'mcp.linear')
  assert.throws(() => normalizeMcpSourceId('x'.repeat(70)))
  assert.throws(() => parseStaticArgsJson('{bad json'))

  const receiptTask = {
    taskId: 'tk_1',
    title: 'Verify tests',
    verificationReceipt: {
      commandOutputs: [{ command: 'npm test', o: 'fail' }],
    },
  }
  const cmds = extractHostCommands(receiptTask)
  assert.equal(cmds[0].exitCode, null, 'missing exitCode must not default to 0')
  const receiptHtml = renderVerificationReceiptHtml(receiptTask, [], [], id => id, esc)
  assert(receiptHtml.includes('exit=—'))
  assert(receiptHtml.includes('badge-warn'), 'missing passed flag must not default to pass')

  const cockpitHtml = renderHarnessCockpitHtml(
    { esc, assistantName: id => id },
    {
      runs: [{ runId: 'run_1', title: 'Audit', state: 'waiting' }],
      sessions: [],
      tasks: [],
      cockpits: new Map([['run_1', {
        paused: true,
        stage: 'verifying',
        activeHelpers: [{ sessionId: 's1' }],
        queuedHelpers: [{ sessionId: 's2' }, { sessionId: 's3' }],
        cost: { actualCostUsd: 0.125, projectedCostUsd: null, unpricedTokens: 4200, unpricedTokenLimit: 790875, budgetCeilingUsd: 2.5, usedTokens: 4200, budgetTokens: 50000 },
      }]]),
    },
  )
  assert(cockpitHtml.includes('data-cockpit-op="resume"'))
  assert(cockpitHtml.includes('$0.1250'))
  assert(cockpitHtml.includes('$2.50'))
  assert(cockpitHtml.includes('790875'), 'a run without prices shows the token limit it stops at')

  let weeklyPath = ''
  await readWeeklyDecisionReport(async p => { weeklyPath = p; return { wakeCount: 3 } })
  assert.equal(weeklyPath, '/core/sources/decisions/weekly?days=7')

  const session = { id: 'work:person:alice', level: 'ask' }
  const cal = resolveSessionCalibration(session, {
    calibrations: [{
      calibrationId: 'cal_42',
      sessionId: 'work:person:alice',
      kind: 'suggest_one_click_upgrade',
      currentLevel: 'ask',
      recommendedLevel: 'auto_undo',
      comparedSampleCount: 6,
      shadowMatchRate: 0.92,
    }],
  })
  const calHtml = renderShadowCalibrationBannerHtml(session, cal, esc)
  assert(calHtml.includes('data-calibration-id="cal_42"'))

  const structured = normalizeStructuredRows(
    { ui: { data: { episodes: [] } } },
    { id: 's_mcp', messages: [{ id: 'm1', text: 'Closed issue', status: 'resolved' }, { id: 'm2', text: '[in_progress] Working' }] },
  )
  assert.equal(structured[0].lane, 'resolved')
  assert.equal(structured[1].lane, 'progress')
})

test('Round-3 P1/P2 regressions: V1 vs V2 detection, 4 MiB HTML, guest generation RPC gating, single SSE data frame, redLines/executing, registry updates, person slugs & shadow-promote (#104)', async () => {
  // 1. Canonical V1 ui://<id>/index.html surface must NOT be misclassified as V2 (#104.8)
  const v1Surface = projectSurface({
    resource: 'ui://legacy-pack/index.html',
    html: '<html><body>Legacy V1</body></html>',
    digest: '1'.repeat(64),
    actions: [{ id: 'ping', title: 'Ping' }],
  }, 'ui://legacy-pack')
  assert.equal(v1Surface.isV2, false, 'V1 ui://<id>/index.html must stay isV2=false')

  // 2. 2.6 MiB bundled V2 HTML (within 4 MiB cap) must succeed (#104.8)
  const bigHtml = '<html><head></head><body>' + 'a'.repeat(2_600_000) + '</body></html>'
  const bigV2 = projectSurface({
    appId: 'stock-desk',
    resource: 'ui://stock-desk/overview',
    html: bigHtml,
    digest: '2'.repeat(64),
    tabs: [{ id: 'overview', title: 'Overview', default: true }],
    actions: [],
  }, 'ui://stock-desk')
  assert.equal(bigV2.isV2, true)

  // 3. Single canonical SSE data notification + stale async RPC dropped across hot-reload (#104.3, #104.8)
  const sent = []
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevRO = globalThis.ResizeObserver
  const prevMO = globalThis.MutationObserver
  try {
    globalThis.window = { addEventListener() {}, removeEventListener() {} }
    globalThis.document = { documentElement: { lang: 'en', dataset: { colorScheme: 'light' } } }
    globalThis.ResizeObserver = class { observe() {} disconnect() {} }
    globalThis.MutationObserver = class { observe() {} disconnect() {} }
    let releaseSlowRpc
    const slowRpcGate = new Promise(resolve => { releaseSlowRpc = resolve })
    const bridge = new AppBridge({
      frame: {
        isConnected: true,
        contentWindow: { postMessage: msg => sent.push(msg) },
        getBoundingClientRect: () => ({ width: 800, height: 600 }),
        hasAttribute: name => name === 'src',
        getAttribute: () => 'allow-scripts',
      },
      active: () => true,
      surface: bigV2,
      sessionId: 'sess-v2',
      onrpc: async () => {
        await slowRpcGate
        return { stale: true }
      },
      onaction: async () => ({ outcome: 'executed' }),
    })
    await bridge.receive({ id: undefined, method: 'ui/notifications/sandbox-proxy-ready' })
    await bridge.receive({
      id: 1,
      method: 'ui/initialize',
      params: { protocolVersion: '2026-01-26', appCapabilities: {}, appInfo: { name: 'Stock', version: '2.0' } },
    })
    await bridge.receive({ id: undefined, method: 'ui/notifications/initialized' })

    const beforeDataCount = sent.length
    bridge.pushDataFrame({ appId: 'stock-desk', topic: 'quotes', payload: { symbol: 'AAPL' } })
    const pushedFrames = sent.slice(beforeDataCount)
    assert.equal(pushedFrames.length, 1, 'pushDataFrame must emit exactly one notification')
    assert.equal(pushedFrames[0].method, 'app/notifications/data')

    const inflightRpc = bridge.receive({ id: 77, method: 'app/storage.get', params: { key: 'k' } })
    bridge.hotReloadSurface(bigV2)
    await bridge.receive({
      id: 1,
      method: 'ui/initialize',
      params: { protocolVersion: '2026-01-26', appCapabilities: {}, appInfo: { name: 'Stock', version: '2.0' } },
    })
    await bridge.receive({ id: undefined, method: 'ui/notifications/initialized' })
    releaseSlowRpc()
    await inflightRpc
    assert.equal(sent.some(m => m.id === 77), false, 'stale RPC from previous guest generation must be dropped')
    bridge.close()
  } finally {
    globalThis.window = prevWin
    globalThis.document = prevDoc
    globalThis.ResizeObserver = prevRO
    globalThis.MutationObserver = prevMO
  }

  // 4. V2 action history reads raw.result.redLines and maps executing (#104.5)
  const nestedRedLinesRow = normalizeActionHistoryRow({
    actionLogId: 'alog_nested',
    actionId: 'send_mail',
    outcome: 'pending_owner_approval',
    result: { redLines: ['external_commitment'], reason: 'Needs confirmation' },
  })
  assert.deepEqual(nestedRedLinesRow.redLines, ['external_commitment'])
  assert.equal(nestedRedLinesRow.reason, 'Needs confirmation')
  const execRow = normalizeActionHistoryRow({ actionLogId: 'alog_exec', actionId: 'sync', outcome: 'executing' })
  assert.equal(execRow.status, 'executing')

  // 5. Store maxCostUsdPerDay, V2 registry update detection, permissionsSummary & error propagation (#104.4, #104.13)
  const flatCost = flattenPermissions({ agent: { enabled: true, maxTokensPerHour: 10000, maxCostUsdPerDay: 2.25 } })
  assert(flatCost[0].includes('$2.25/day'))
  const storeItems = await readStoreRegistry(async p => {
    if (p === '/core/apps') return { items: [] }
    if (p === '/core/apps/v2') return { items: [{ id: 'stock-desk', version: '1.0.0', snapshotSha256: 'a'.repeat(64), enabled: true, approvedPermissions: {} }] }
    if (p === '/core/apps/registry') {
      return {
        items: [
          { registryId: 'official', entry: { id: 'stock-desk', kind: 'app', version: '1.2.0', snapshotSha256: 'b'.repeat(64) } },
          { registryId: 'official', entry: { id: 'offline-tool', kind: 'app', version: '1.0.0', snapshotSha256: 'c'.repeat(64), permissionsSummary: ['egress:api.example.com'], monetaryRisk: 'paper_simulation' } },
        ],
      }
    }
    throw new Error('unexpected')
  })
  const updatedStock = storeItems.find(i => i.id === 'stock-desk')
  assert.equal(updatedStock.updateAvailable, true)
  assert.equal(updatedStock.availableVersion, '1.2.0')
  const offlineTool = storeItems.find(i => i.id === 'offline-tool')
  assert.deepEqual(offlineTool.permissions, ['egress:api.example.com'])
  await assert.rejects(() => readStoreRegistry(async () => { throw new Error('Core unreachable') }), /Core unreachable/)

  // 6. Person slug punctuation normalization & Chief scope reset + inline previewHtml (#104.7, #104.9)
  assert.equal(normalizePersonSlugTail('Jane.Doe'), 'jane-doe')
  assert.equal(buildPersonPageUrl({ title: 'Jane.Doe' }), '/core/memory/pages/work/people/jane-doe')
  assert.equal(buildPersonPageUrl({ subjectId: 'person:Bob.Smith_Jr' }), '/core/memory/pages/work/people/bob-smith_jr')

  const chiefSt = createChiefStreamState()
  chiefSt.focus = { kind: 'app', targetId: 'stock-desk', title: 'Stock Desk' }
  chiefSt.appPreviews.push({ appId: 'stock-desk', title: 'Stock Desk', tabs: [], summary: 'Live', previewHtml: '<div>Preview</div>' })
  const previewCardHtml = renderChiefLiveStreamHtml(chiefSt, esc, {
    ownerAv: () => '', assistantAv: () => '', ownerName: 'Me', agentName: 'Chief', sessions: [],
  })
  assert(previewCardHtml.includes('data-chief-inline-preview-frame'), 'must render inline previewHtml iframe (H5)')
  resetChiefStreamOnScopeChange(chiefSt)
  assert.equal(chiefSt.focus, null)
  assert.equal(chiefSt.appPreviews.length, 0)

  // 7. Shadow-promote/<calId> extraction without fabricated 5/90%, conflict hold unlink & outbound error (#104.10, #104.11, #104.13)
  const sessWithSuggestion = {
    id: 'work:person:bob',
    level: 'ask',
    results: [{
      kind: 'suggestion',
      id: 'shadow-promote/cal_real_88',
      sessionId: 'work:person:bob',
      title: '建议调高主动程度至 auto_undo',
      text: '最近 12 条影子草稿与你的实际回复匹配率达 95%，可一键提升。',
    }],
  }
  const resolvedCal = resolveSessionCalibration(sessWithSuggestion, null)
  assert.equal(resolvedCal.calibrationId, 'cal_real_88')
  const shadowBanner = renderShadowCalibrationBannerHtml(sessWithSuggestion, resolvedCal, esc)
  assert(shadowBanner.includes('data-calibration-id="cal_real_88"'))
  assert(shadowBanner.includes('12'), 'must render Core suggestion text without fabricating 5 samples / 90%')

  const conflictOnlyBoard = {
    version: 'v12',
    needsOwner: ['c_conf'],
    frames: [],
    cards: [
      { id: 'c_conf', title: 'Task A', readiness: 'ready' },
      { id: 'c_other', title: 'Task B', readiness: 'ready' },
    ],
    lines: [{ from: 'c_conf', to: 'c_other', kind: 'conflict' }],
  }
  const conflictBanner = gatedHoldBannerHtml(conflictOnlyBoard, ['c_conf'], esc)
  assert(conflictBanner.includes('data-kind="conflict"'), 'conflict-only hold must expose one-click conflict unlink')

  assert.equal(outboundModePillHtml(null, esc), '')
  await assert.rejects(() => readOutboundControlState(async p => {
    if (p === '/core/outbound/mode') throw new Error('Outbound endpoint 500')
    return null
  }), /Outbound endpoint 500/)

  // 8. Round-4 regressions (#114): preview.previewHtml capture via /app-sandbox.html, activeTabId sync on hotReloadSurface, non-zeroed failed breaker/declarations
  const chiefModifySt = createChiefStreamState()
  await streamChiefAsk({
    async stream(_m, _p, { onEvent }) {
      onEvent({
        type: 'tool_result',
        data: {
          name: 'modify_app',
          result: { appId: 'stock-desk', preview: { name: 'Stock Desk', previewHtml: '<div>Modified V2</div>', tabs: [{ id: 'positions', title: 'Positions' }] } },
        },
      })
      onEvent({ type: 'done', data: { result: { answer: 'Modified app.' } } })
      return null
    },
  }, chiefModifySt, { question: 'Modify app' })
  assert.equal(chiefModifySt.appPreviews[0]?.previewHtml, '<div>Modified V2</div>', 'must capture preview.previewHtml from modify_app/create_app (#114.9)')
  const modPreviewHtml = renderChiefLiveStreamHtml(chiefModifySt, esc, {
    ownerAv: () => '', assistantAv: () => '', ownerName: 'Me', agentName: 'Chief', sessions: [],
  })
  assert(modPreviewHtml.includes('src="/app-sandbox.html"'), 'must host inline preview via /app-sandbox.html (#114.9)')

  const brokenSubState = await readOutboundControlState(async p => {
    if (p === '/core/outbound/mode') return { liveWrites: false, writerReady: true }
    if (p === '/core/outbound/breaker') throw new Error('Breaker DB busy')
    if (p === '/core/sources/daemon') throw new Error('Launchctl failed')
    return null
  })
  assert.equal(brokenSubState.breaker, null, 'failed breaker read must not fake 0/0 healthy breaker (#114.6)')
  assert.equal(brokenSubState.breakerError, 'Breaker DB busy')
  assert.equal(brokenSubState.daemonError, 'Launchctl failed')

  await assert.rejects(() => readSources(async p => {
    if (p === '/core/sources') return { items: [] }
    if (p === '/core/sources/declarations') throw new Error('Declarations 500')
    return null
  }), /Declarations 500/)

  // 9. E2E screenshot visual regressions (#125.9): [hidden] + dialog:not([open]), compact CJK CLI glyph, and duplicate DAG worktree coalescing
  const stylesCss = readFileSync(new URL('./public/styles.css', import.meta.url), 'utf8')
  assert.match(stylesCss, /\[hidden\],\s*dialog:not\(\[open\]\)\s*\{\s*display:\s*none\s*!important/u)
  const smallCjkGlyph = cliIconHtml('custom', '工程', 15, 'inline-cli-ico')
  assert(smallCjkGlyph.includes('>工<'), 'compact inline CJK badge must render single glyph without vertical wrap')
  const coalesced = coalesceWorktreeRows([
    { id: 'code:worktree:wt1', repository: 'workspace', remote: false, name: '画布派工', runIds: ['run_1'], updatedAt: 10, executions: [{ id: 'sess_1' }] },
    { id: 'code:worktree:wt2', repository: 'workspace', remote: false, name: '画布派工', runIds: ['run_1'], updatedAt: 20, executions: [{ id: 'sess_1' }, { id: 'sess_2' }] },
    { id: 'code:worktree:wt3', repository: 'workspace', remote: false, name: '独立任务', runIds: ['run_2'], updatedAt: 15, executions: [{ id: 'sess_3' }] },
  ], 'view:code:worktree:wt1')
  assert.equal(coalesced.length, 2, 'worktree rows for the same dispatched DAG run must coalesce into one sidebar row')
  assert.equal(coalesced[0].id, 'code:worktree:wt1', 'active route row wins when coalescing')
  assert.equal(coalesced[0].executions.length, 2, 'distinct executions from coalesced worktrees are preserved')

  // 10. Full-branch review regressions (#137.4): paper-trade simulatedPaperExecution preservation & coalesced Code badge count
  const paperHistoryRow = normalizeActionHistoryRow({
    actionLogId: 'alog_paper_1',
    actionId: 'paper_buy',
    outcome: 'executed',
    simulatedPaperExecution: true,
    structuredAmount: { currency: 'USD', amount: 1850 },
  })
  assert.equal(paperHistoryRow.simulatedPaper, true, 'must preserve simulatedPaperExecution on action history rows (#137.4)')
  const paperCardHtml = actionCardHtml(esc, paperHistoryRow, {
    id: 'paper_buy',
    title: '模拟盘下单',
    monetary: { involvesMoney: false, tradingMode: 'paper_simulation' },
  })
  assert(paperCardHtml.includes('badge-green'), 'paper trade card must show green paper simulation badge (#137.4)')
  assert(!paperCardHtml.includes('badge-warn'), 'paper trade card must not show live real-money warning badge (#137.4)')

  // 11. Broker handoff action history rows (#145.4): never render unexecuted broker handoff as green Executed
  const handoffNested = normalizeActionHistoryRow({
    actionLogId: 'alog_live_1',
    actionId: 'place_live_order',
    outcome: 'executed',
    simulatedPaperExecution: false,
    structuredAmount: { currency: 'USD', amount: 1850 },
    result: { data: { mode: 'broker_handoff_pending', executedAtBroker: false, message: 'Execute manually at broker' } },
  })
  assert.equal(handoffNested.status, 'handoff')
  assert.equal(handoffNested.handoffPending, true)
  assert.equal(handoffNested.reason, 'Execute manually at broker')
  const handoffDirect = normalizeActionHistoryRow({
    actionLogId: 'alog_live_2',
    actionId: 'place_live_order',
    outcome: 'executed',
    simulatedPaperExecution: false,
    result: { ok: true, mode: 'broker_handoff_pending', executedAtBroker: false, note: 'No live brokerage connector is bound' },
  })
  assert.equal(handoffDirect.status, 'handoff')
  assert.equal(handoffDirect.reason, 'No live brokerage connector is bound')
  const handoffCard = actionCardHtml(esc, handoffNested, {
    id: 'place_live_order',
    title: '实盘门控下单',
    monetary: { involvesMoney: true, tradingMode: 'live_ask_every_time' },
  })
  assert(handoffCard.includes('badge-warn warn'), 'broker_handoff_pending must render warning badge, not green executed (#145.4)')
  assert(!handoffCard.includes('badge-green mint'), 'broker_handoff_pending must never render green executed badge (#145.4)')
  assert(handoffCard.includes('Execute manually at broker'))

  const dupTrees = [
    { id: 'code:worktree:wt1', kind: 'worktree', scenario: 'code', repository: 'workspace', remote: false, name: '画布派工', attention: 'needs', count: 1, runIds: ['run_1'], executions: [] },
    { id: 'code:worktree:wt2', kind: 'worktree', scenario: 'code', repository: 'workspace', remote: false, name: '画布派工', attention: 'needs', count: 1, runIds: ['run_1'], executions: [] },
  ]
  const sidebarHtml = scenarioList({
    ui: { route: 'chief' },
    ws: { sessions: dupTrees, brain: { summary: { tidied: 0 } } },
    state: { collapsed: new Set() },
    esc,
    text: x => esc(x),
    avatar: () => '',
  }, dupTrees, () => '')
  assert(sidebarHtml.includes('data-sx-collapse="code"'))
  assert(sidebarHtml.includes('<span class="count-pill sx-sec-count">1</span>'), 'Code section attention badge must count coalesced worktree row once, not 2 (#135.7/#137.4)')
})

test('a finished app build shows its page and what it asks for under the chief message, and approval names the exact snapshot', async () => {
  const digest = 'c'.repeat(64)
  const appPreview = {
    appId: 'stock-watch', name: 'Stock Watch', description: 'Quotes', tabs: [{ id: 'watch', title: 'Watchlist' }],
    snapshotSha256: digest, previewUrl: '/api/apps/v2/stock-watch/preview?tab=watch',
  }
  const approval = {
    kind: 'install', snapshotSha256: digest, grantId: 'g1', actions: [{ id: 'buy', title: 'Buy', monetary: { risk: 'money', currency: 'USD', maxAmountPerAction: 100 } }],
    permissions: { egressDomains: ['quotes.example.com', 'broker.example.com'], sourceIdsReadOnly: [], agent: { enabled: false }, notifications: false },
  }
  let current = { appId: 'stock-watch', previewHtml: '<h1>Watchlist</h1>', approval }
  const approved = { egressDomains: ['quotes.example.com', 'broker.example.com', 'bank.example.com'], moneyDomains: ['bank.example.com'] }
  const posted = []
  let changes = 0
  const cards = createChiefAppCards({
    esc, changed: () => { changes++ },
    apiGet: async path => {
      if (path === '/core/apps/v2/stock-watch/permissions') return { approved, requests: [{ grantId: 'g1', reason: 'buy: limit per action 100 -> 9000' }] }
      assert.equal(path, '/core/apps/v2/stock-watch/preview?tab=watch')
      return current
    },
    apiPost: async (path, body) => { posted.push([path, body]); return { approvedPermissions: approved } },
  })
  const message = { id: 'm2', appPreview }
  const shows = cards.newestOnly([{ id: 'm1', appPreview }, message, { id: 'm3' }])
  assert.deepEqual([shows({ id: 'm1', appPreview }), shows(message), shows({ id: 'm3' })], [false, true, false])

  const settled = async () => { cards.html(message); await new Promise(done => setImmediate(done)); return cards.html(message) }
  const pending = await settled()
  assert.equal(changes, 1)
  for (const part of ['/app-sandbox.html', 'quotes.example.com', 'max=100/act', digest, 'data-app-decision="approve"', 'data-app-decision="decline"']) assert(pending.includes(part), part)
  cards.markMoney(appPreview.previewUrl, 'broker.example.com', true)
  assert.match(cards.html(message), /data-money-domain="broker.example.com" checked/, 'a tick survives a redraw')
  await cards.decide(appPreview.previewUrl, true)
  assert.deepEqual(posted, [['/core/apps/v2/stock-watch/lifecycle', { action: 'enable', approvedDigest: digest, moneyDomains: ['broker.example.com'] }]])
  current = { ...current, approval: { ...approval, kind: 'update' } }
  assert((await settled()).includes('limit per action 100 -&gt; 9000'), 'an update says what its actions may do beyond the approved version')
  await cards.decide(appPreview.previewUrl, false)
  assert.deepEqual(posted.slice(1), [['/core/apps/v2/stock-watch/permissions/decide', { grantId: 'g1', approve: false }]])
  await settled()
  cards.markMoney(appPreview.previewUrl, 'broker.example.com', true)
  await cards.decide(appPreview.previewUrl, true)
  assert.deepEqual(posted.slice(2), [
    ['/core/apps/v2/stock-watch/permissions/decide', { grantId: 'g1', approve: true }],
    ['/core/apps/v2/stock-watch/permissions/money-domains', { domains: ['broker.example.com', 'bank.example.com'] }],
  ], 'a mark on a domain the update does not mention stays')
  current = { ...current, approval: null }
  assert(!(await settled()).includes('data-app-decision'))
})

test('money marks: what the app lists is locked, earlier marks start ticked, and Core is asked only when something changed', async () => {
  const requested = { egressDomains: ['*.broker.com', 'bank.com', 'news.com'], moneyDomains: ['api.broker.com'] }
  const choice = moneyChoice(requested, { egressDomains: ['bank.com', 'old.com'], moneyDomains: ['bank.com', 'old.com'] })
  assert.deepEqual(choice, {
    domains: [
      { name: '*.broker.com', locked: true, ticked: true }, { name: 'bank.com', locked: false, ticked: true }, { name: 'news.com', locked: false, ticked: false },
    ],
    kept: ['old.com'],
  })
  assert.deepEqual(requestedDomains(['network:api.example.com', 'agent:scoped', 'action:buy:money:ask']), ['api.example.com'])

  const posted = []
  const apiPost = async (path, body) => { posted.push([path, body]) }
  const approved = { egressDomains: ['bank.com', '*.broker.com', 'news.com'], moneyDomains: ['api.broker.com', 'bank.com'] }
  await saveMoneyDomains(apiPost, 'desk', choice, approved)
  assert.deepEqual(posted, [])
  choice.domains[1].ticked = false
  await saveMoneyDomains(apiPost, 'desk', choice, approved)
  assert.deepEqual(posted, [['/core/apps/v2/desk/permissions/money-domains', { domains: ['*.broker.com'] }]], 'only domains the app may reach are sent')
})

test('a package by another publisher installs only on a second submit that names its key, and never over the owner\'s own app', async () => {
  const choice = moneyChoice({ egressDomains: [] })
  const attempt = knownKeyId => {
    const posted = [], slot = {}, button = {}, alert = {}, keep = { checked: false }
    const form = {
      querySelectorAll: () => [],
      querySelector: q => ({ 'button[type="submit"]': button, '[role="alert"]': alert, '[data-publisher-change]': slot, '[data-keep-publisher-data]': keep })[q],
    }
    const install = packageInstaller({
      esc, apiPost: async (path, body) => {
        posted.push([path, body])
        if (body.acceptedPublisher) return { install: { appId: 'ledger', approvedPermissions: { egressDomains: [] } } }
        throw Object.assign(new Error('came from a different publisher'), { status: 409, body: { code: 'publisher_changed', knownKeyId, publisherKeyId: 'new-key' } })
      },
    }, form, choice)
    return { posted, slot, button, keep, install: () => install({ entryId: 'ledger' }) }
  }
  const other = attempt('old-key')
  assert.equal(await other.install(), false)
  assert.match(other.slot.innerHTML, /different publisher.*data-keep-publisher-data/su)
  assert.doesNotMatch(other.slot.innerHTML, /checked/, 'data is not handed over by default')
  assert.equal(await other.install(), true)
  assert.deepEqual(other.posted[1], ['/core/apps/registry/install', { entryId: 'ledger', moneyDomains: [], acceptedPublisher: { publisherKeyId: 'new-key', keepData: false } }])

  const mine = attempt(null)
  assert.equal(await mine.install(), false)
  assert.equal(mine.button.disabled, true)
  assert.doesNotMatch(mine.slot.innerHTML, /data-keep-publisher-data/)
})

test('an action with an unknown outcome names the request and asks what happened, even when the app no longer declares it', () => {
  const row = normalizeActionHistoryRow({
    actionLogId: 'alog_u', actionId: 'pay', outcome: 'unknown', args: {},
    result: { error: 'The request was sent and no answer came back.', _sentWrite: { method: 'POST', host: 'api.bank.com', path: '/transfers' } },
  })
  assert.equal(row.status, 'unknown')
  const html = actionCardHtml(esc, row)
  for (const part of ['POST api.bank.com/transfers', 'no answer came back', 'data-settle="happened"', 'data-settle="did_not_happen"']) assert(html.includes(part), part)
  assert(!html.includes('data-approve') && !html.includes('data-reject'))
})
