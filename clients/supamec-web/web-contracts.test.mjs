import test from 'node:test'
import assert from 'node:assert/strict'

import { moneyChoice, packageInstaller, requestedDomains, saveMoneyDomains } from './public/app-approval.js'
import { AppBridge, projectSurface } from './public/app-bridge.js'
import { actionCardHtml, normalizeActionHistoryRow } from './public/session-surface.js'
import { buildPersonPageUrl, deleteSingleOwnerMemory, executeCascadingForget } from './public/brain-ui.js'
import { readOutboundControlState, setLiveOutboundMode } from './public/outbound-mode-ui.js'
import { resolveLiveOutboundFlag } from './public/workspace-ui.js'
import { createChiefAppCards } from './public/chief-app-cards.js'
import { settleSend } from './public/session-delivery.js'

const esc = s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

test('AppBridge accepts multi-tab ui://app/tab resources and returns direct results for app/* RPC', async () => {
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

test('Brain single-row delete stays ID-scoped while Cascading Forget & Person Pages follow Core routes', async () => {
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

test('Outbound mode honors liveWrites=false, preserves keepAwake when launchd uninstalled, and surfaces errors', async () => {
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

test('a message that may have been sent: the owner reads what happened, and one sent again waits for them to check it', async () => {
  const room = { id: 'work:person:a', sessionLevel: 2 }
  const send = { id: 'k1', text: 'The blue one. 〔AI分身〕', accepted: false }
  const draft = { idempotencyKey: 'k2', draftRevision: 1, op: { kind: 'send', text: 'The blue one.' } }
  const settle = async (choice, answer, latest = {}, session = room) => {
    const calls = []
    const outcome = await settleSend({
      apiGet: async () => latest,
      apiPost: async (path, body) => {
        calls.push([path, body])
        if (path.endsWith('/resolve') && answer.refuse) throw Object.assign(new Error('x'), { body: { code: answer.refuse } })
        return answer
      },
    }, session, send, choice)
    return { ...outcome, calls }
  }
  const sent = await settle('sent', { action: 'mark_sent' })
  assert.deepEqual([sent.key, sent.calls], ['send_settled_sent', [['/core/intents/k1/resolve', { action: 'mark_sent' }]]])
  assert.equal((await settle('drop', { action: 'abandon' })).key, 'send_settled_dropped')
  assert.equal((await settle('again', { action: 'mark_sent' })).key, 'send_settled_arrived')
  assert.equal((await settle('again', { refuse: 'conflict' })).key, 'send_refused_source')
  assert.equal((await settle('drop', { refuse: 'invalid_state' })).key, 'send_refused_settled')
  assert.deepEqual((await settle('again', {}, {}, { ...room, sessionLevel: 0 })).calls, [])

  const again = { action: 'resend', intent: draft }
  const messages = [{ id: 'm1' }, { id: 'm2' }]
  const card = await settle('again', again, { delivery: { id: 'k2', messageId: 'm2' }, messages })
  assert.deepEqual([card.key, card.putBack, card.calls.length], ['send_settled_card', undefined, 1])
  // Core would refuse this draft: it answers a message that is no longer the last one.
  const old = await settle('again', again, { delivery: { id: 'k2', messageId: 'm1' }, messages })
  assert.deepEqual([old.key, old.putBack], ['send_settled_box', 'The blue one.'])
  assert.deepEqual(old.calls[1], ['/core/sessions/work%3Aperson%3Aa/deliveries/k2/decision', { decision: 'reject', version: 1 }])
})
