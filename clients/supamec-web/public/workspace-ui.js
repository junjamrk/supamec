import { readConnections } from './connection-ui.js'
import { installDocuments } from './document-ui.js'
import { t } from './i18n.js'
import { askPrivately } from './data/chief.js'
import { activeDetail } from './data/active-detail.js'
import { detailView } from './data/session-model.js'
import { worktreePage } from './worktree-ui.js'
import { badge, chiefSetupId, cliIconHtml, frame, group, icon, item, levelControl, levelLabel, levels, localized, pill, scenarioList, sessionHeader, side } from './session-view.js'
import { assistantControls } from './assistant-ui.js'
import { briefingPage, chiefBriefing, sessionResults } from './automation-results.js'
import { brainPage } from './brain-ui.js'
import { conversationPage, reviewFeed } from './conversation-ui.js'
import { reviewDelivery, reviseDelivery, decideCard, settleSend } from './session-delivery.js'
import { firstConnection, openDepth } from './reading-session.js'
import { settingsPage, settingsModal } from './settings-ui.js'
import { readSources } from './source-ui.js'
import { hasAppSurface, mountSessionSurface } from './session-surface.js'
import { readStoreRegistry } from './app-store-ui.js'
import { createChiefAppCards } from './chief-app-cards.js'
import { builtinStructuredPage, isBuiltinStructuredSurface } from './builtin-surfaces.js'
import { createProductionClueCanvas } from './clue-canvas.js'
import { gatedHoldBannerHtml } from './clue-canvas-panels.js'
import {
  cancelChiefStream,
  createChiefStreamState,
  renderChiefFocusBarHtml,
  renderChiefLiveStreamHtml,
  renderHostFactsBadgesHtml,
  resetChiefStreamOnScopeChange,
  streamChiefAsk,
} from './chief-stream.js'
import { outboundModePillHtml, readOutboundControlState, setLiveOutboundMode } from './outbound-mode-ui.js'
import { readWeeklyDecisionReport, resolveSessionCalibration } from './decision-log-ui.js'

const enc = encodeURIComponent
const agentLevels = levels.filter(level => level !== 'draft')

export function resolveLiveOutboundFlag(outboundMode) {
  if (typeof outboundMode?.liveWrites === 'boolean') return outboundMode.liveWrites
  if (typeof outboundMode?.live === 'boolean') return outboundMode.live
  if (outboundMode?.mode === 'live') return true
  return false
}

export function createWorkspace(host) {
  const { $, ui, esc, apiGet, apiPost, apiWrite, refresh, renderAll, rtCtrl } = host
  const state = {
    brainTab: 'you',
    skillSrc: 'all',
    settingsTab: 'market',
    collapsed: new Set(),
    setup: null,
    treeDrafts: new Map(),
    savingTrees: new Set(),
  }
  const text = value => esc(localized(value) ?? '')
  const appCards = createChiefAppCards({ esc, apiGet, apiPost, changed: () => { if (ui.route === 'chief') renderAll() } })
  let app
  let lastChiefScope = null
  const detail = activeDetail(async row => {
    const hasDepth = ui.data.connection?.mode === 'local' && ['group','person','connection'].includes(row.kind)
    const [response, depth] = await Promise.all([
      apiGet('/core/sessions/' + enc(row.id)),
      hasDepth ? apiGet('/core/models/reading/depth').catch(() => null) : null,
    ])
    if (response.session.id !== row.id || response.session.owner !== row.owner) throw Error(t('session_missing'))
    return { ...response, readingDepth: depth?.items?.find(item => item.session === row.id) }
  }, id => {
    if (ui.route === 'view:' + id) renderPage()
    else if (ui.route.startsWith('runtime:')) assistantResults()
  })
  const updateSettings = () => {
    if (ui.route === 'settings' || ui.route.startsWith('view:')) renderPage()
  }
  const connections = activeDetail(async ({ id }) => {
    const result = await readConnections(ctx, id)
    if (id === 'assistants' && ui.route === 'settings' && state.settingsTab === id) await refresh()
    return result
  }, updateSettings)
  const sources = activeDetail(() => readSources(apiGet), updateSettings, { keepPrevious: true,
    refreshWhile: rows => rows?.some(s => s.progress && s.progress.total > s.progress.complete + s.progress.waiting),
  })
  const sourceRequest = () => sources.open({ id: 'sources' }, ctx.ws)
  const catalog = activeDetail(async () => {
    const items = await readStoreRegistry(apiGet)
    if (!Array.isArray(items) || items.some(app => typeof app?.id !== 'string' || !app.id || app.id === '.' || app.id === '..' ||
      typeof app.digest !== 'string' || !app.digest || !Array.isArray(app.permissions))) throw Error(t('package_catalog_failed'))
    return items
  }, updateSettings)
  const outboundDetails = activeDetail(() => readOutboundControlState(apiGet), updateSettings)
  const weeklyDecisions = activeDetail(() => readWeeklyDecisionReport(apiGet), updateSettings)
  const chiefStream = createChiefStreamState()
  const clueCanvas = createProductionClueCanvas({
    apiGet,
    apiPost,
    apiWrite,
    esc,
    getAssistants: async () => (ui.data?.runtime?.runtimes ?? [])
      .filter(r => r.auth === 'ok' && !r.hidden)
      .map(r => ({ id: r.specId || r.id, title: assistantName(r.specId || r.id) })),
    onOpenRun: (runId, sessId) => {
      if (sessId) rtCtrl.openSessionStage(sessId)
      else void apiGet('/desk/runs/' + enc(runId)).then(refresh, () => {})
    },
  })
  const ctx = {
    ...host, text, state, icon, pill, item, group, badge, side, frame, levelLabel,
    avatar, omnibar, header: (...args) => sessionHeader(ctx, ...args),
    get ws() { return ui.data.workspace },
    go, brain, settings, assistantName, eagerBar, openSession, openV2App, run,
    sessionAction, sessionTools, muteToggle, patchSession, reloadSession,
    modifyWithChief(focus) {
      chiefStream.focus = focus
      go('chief')
      setTimeout(() => $('pa-input')?.focus(), 30)
    },
    reloadCatalog() { catalog.clear(); updateSettings() },
    reloadConnections() { connections.clear(); updateSettings() },
    reloadSources() { sources.clear(); updateSettings() },
    reloadOutboundControls() { outboundDetails.clear(); updateSettings() },
    sourceRequest, updateSettings,
  }
  ctx.documents = installDocuments(ctx)
  const controls = assistantControls(ctx)
  ctx.newAssistant = controls.newAssistant

  async function run(action) {
    try {
      return await action()
    } catch (error) {
      host.error(error.message || t('session_unsaved'))
    }
  }

  function avatar(s, size = 40) {
    if (s.glyph) return `<span class="sx-glyph" style="width:${size}px;height:${size}px">${icon(s.glyph, Math.round(size * 0.48))}</span>`
    const name = localized(s.name) || ''
    return host.avatarHtml(s.avatar ?? (s.kind === 'group' ? { img: 'group-launch', label: name } : { monogram: Array.from(name)[0] ?? '', color: '#e04f33' }), size)
  }

  function assistantName(id) {
    if (id === chiefSetupId(ctx.ws)) return host.assistantDisplayName()
    const runtime = ui.data.runtime.runtimes.find(r => r.id === id || r.cli === id || r.preset === id)
    return ctx.ws.setups[id]?.name ?? runtime?.name ?? id
  }

  function omnibar(chips, placeholder) {
    return `<div class="mec-omnibar-wrap sx-omnibar-dock"><div class="mec-omnibar us-prompt-card comp-b">
      ${chips.length ? `<div class="row-wrap us-comp-b-chips">${chips.map(label => `<button class="mec-omni-chip">${label}</button>`).join('')}</div>` : ''}
      <div class="composer-row us-prompt-row"><input type="text" class="us-prompt-input" placeholder="${esc(placeholder)}" /><button class="send-circle us-send-btn" aria-label="${t('session_send')}">↑</button></div>
    </div></div>`
  }

  function go(route) {
    controls.closeSetup()
    if (route === 'chief') ui.chiefUnread = false
    else if (!chiefStream.focus?.editAppRequested) {
      // The chief hears about the chat the owner comes from.
      const room = route.startsWith('view:') && ctx.ws.sessions.find(s => s.id === route.slice(5))
      chiefStream.focus = room && ['person', 'group'].includes(room.kind)
        ? { kind: 'session', targetId: room.id, title: String(localized(room.name) || '').slice(0, 240) } : null
    }
    if (route.startsWith('runtime:')) return rtCtrl.openRuntimePanel(route.slice(8))
    if (route.startsWith('session:')) return rtCtrl.openSessionStage(route.slice(8))
    ui.route = route
    renderAll()
  }

  async function openV2App(appId) {
    const entry = () => ctx.ws.sessions.find(s => s.kind === 'app' && s.packId === appId && hasAppSurface(s))
    if (!entry()) await refresh()
    const row = entry()
    if (!row) throw Error(t('session_missing'))
    go('view:' + row.id)
  }

  function openSession(id) {
    const session = ctx.ws.sessions.find(s => s.id === id)
    if (id === 'brain' || session?.kind === 'brain') return go('brain')
    if (session?.kind === 'superagent') return go('chief')
    if (session?.kind === 'assistant') return go('runtime:' + session.specId)
    const foreground = session?.kind === 'worktree' && session.executions?.filter(s => !s.parentSessionId)
      .reduce((a, b) => (!a || b.updatedAt > a.updatedAt ? b : a), null)
    if (foreground) return go('session:' + foreground.id)
    if (ui.data.runtime.sessions.some(tree => tree.id === id)) return go('session:' + id)
    go('view:' + id)
  }

  function brain(tab = 'you') {
    state.brainTab = tab
    go('brain')
  }

  function settings(tab = 'market') {
    if (tab === 'market') catalog.clear()
    connections.clear()
    state.settingsTab = tab
    go('settings')
  }

  function assistantResults() {
    const specId = ui.route.slice('runtime:'.length)
    const row = ctx.ws.sessions.find(s => s.kind === 'assistant' && s.specId === specId)
    const panel = $('stage-body').querySelector('.rt-stage-inner')
    if (!row || !panel) return
    const request = detail.open(row, ctx.ws)
    const results = request.value?.results ?? ctx.ws.automationResults
    const html = sessionResults(ctx, row.id, results) ||
      (!results && !request.loading ? `<div role="alert">${t('auto_results_failed')}</div>` : '')
    panel.querySelector('[data-assistant-results]')?.remove()
    if (!html) return
    const section = document.createElement('div')
    section.dataset.assistantResults = row.id
    section.innerHTML = html
    const runs = panel.querySelector('.between > .rt-sec-head')?.closest('section')
    panel.insertBefore(section, runs ?? panel.querySelector('.panel-card'))
  }

  function sidebar() {
    const currentScope = `${ui.data?.meta?.owner ?? ''}:${ctx.ws?.chief?.scope ?? ''}`
    if (lastChiefScope !== null && currentScope !== lastChiefScope) {
      resetChiefStreamOnScopeChange(chiefStream)
    }
    lastChiefScope = currentScope
    if (state.room && ui.route !== 'view:' + state.room.id) closeRoom()
    if (app && (ui.route !== state.rendered || !app.current())) { app.close(); app = null }
    if (!ui.route.startsWith('view:') && !ui.route.startsWith('runtime:')) detail.clear()
    if (ui.route !== 'settings') { catalog.clear(); sources.clear(); connections.clear(); outboundDetails.clear() }
    if (ui.route !== 'settings' && !ui.route.startsWith('view:')) weeklyDecisions.clear()
    const trees = ctx.ws.sessions.filter(s => s.kind === 'worktree')
    const failed = !ctx.ws.sessionsAvailable
    const assistantIcon = specId => {
      const runtime = ui.data.runtime.runtimes.find(r => r.id === specId)
      return cliIconHtml(runtime?.preset || 'custom', runtime?.name, 15, 'inline-cli-ico')
    }
    return (failed ? `<div class="text-xs muted" role="alert">${t('tree_unavailable')}</div>` : '') +
      scenarioList(ctx, trees, assistantIcon)
  }

  function closeRoom() {
    state.room.review?.close()
    state.room = undefined
    detail.clear()
  }

  function page() {
    switch (ui.route) {
      case 'brain': return brainPage(ctx)
      case 'settings': {
        const local = ui.data.connection?.mode === 'local'
        const entry = local && ['assistants', 'models'].includes(state.settingsTab)
          ? connections.open({ id: state.settingsTab }, ctx.ws.chief.scope) : null
        const outboundReq = local && state.settingsTab === 'eager'
          ? outboundDetails.open({ id: 'outbound' }, ctx.ws) : null
        const weeklyReq = local && state.settingsTab === 'eager'
          ? weeklyDecisions.open({ id: 'weekly' }, ctx.ws) : null
        return settingsPage(ctx, local ? catalog.open({ id: 'apps' }) : null,
          local && !ctx.ws.sources ? sourceRequest() : null, entry, {
            outboundState: outboundReq?.value ?? null,
            outboundError: outboundReq?.error ?? null,
            weeklyReport: weeklyReq?.value ?? null,
            weeklyError: weeklyReq?.error ?? null,
          })
      }
      case 'briefings': return briefingPage(ctx)
    }
    const row = ctx.ws.sessions.find(s => 'view:' + s.id === ui.route)
    const conversation = row?.kind === 'person' || row?.kind === 'group'
    const liveRoom = ctx.ws.sessionsAvailable && (conversation || row?.kind === 'connection')
    if (state.room && (!liveRoom || state.room.id !== row.id || state.room.owner !== row.owner)) closeRoom()
    if (!row) {
      detail.clear()
      return { header: t('session_missing'), body: `<button class="btn-pill" data-home>${t('brief_home')}</button>` }
    }
    if (hasAppSurface(row)) {
      detail.clear()
      return {
        surface: row,
        header: ctx.header(row, t('conv_pack_header'), ctx.eagerBar(row.id, { label: t('conv_pack'), inherit: true }) + ctx.sessionTools(row)),
        body: '<div class="sx-surface" style="width:100%;height:100%;flex:1;display:flex;flex-direction:column" data-session-surface></div>',
      }
    }
    let s = row
    if (ctx.ws.sessionsAvailable) {
      if (liveRoom) state.room ??= { id: row.id, owner: row.owner }
      const request = detail.open(row, row.kind === 'worktree' ? ctx.ws : row.updatedAt)
      const weeklyReq = conversation && ui.data.connection?.mode === 'local'
        ? weeklyDecisions.open({ id: 'weekly' }, ctx.ws) : null
      const content = request.value ? detailView(request.value) : conversation ? { draft: undefined, episodeId: undefined } : {}
      const mergedSession = { ...row, ...content, results: request.value?.results, readingDepth: request.value?.readingDepth, loading: request.loading, failed: Boolean(request.error) }
      mergedSession.calibration = resolveSessionCalibration(mergedSession, weeklyReq?.value ?? null)
      s = mergedSession
      if (liveRoom) {
        if (conversation && s.episodeId) s.replySession = request.value?.session
        state.room.session = s
      }
    }
    if (isBuiltinStructuredSurface(s)) {
      return builtinStructuredPage(ctx, s)
    }
    if (s.kind === 'worktree') {
      const results = sessionResults(ctx, s.id, s.results)
      return worktreePage({ ...ctx, frame: (hud, stream, ...rest) => frame(hud, results + stream, ...rest) }, s)
    }
    return conversation ? conversationPage(ctx, s) : reviewFeed(ctx, s)
  }

  function renderPage() {
    const focused = document.activeElement
    const history = ui.route === 'briefings' && state.rendered === ui.route
      ? new Map([...$('stage-body').querySelectorAll('[data-history-key]')].map(el => [el.dataset.historyKey, el.open])) : null
    const sameSettings = ui.route === 'settings' && $('stage-header').querySelector('[data-sx-settings-tab].active')?.dataset.sxSettingsTab === state.settingsTab
    const scroll = history || sameSettings ? $('stage-body').querySelector('.mec-stream-scroll')?.scrollTop : 0
    const room = state.room
    const restore = state.rendered === ui.route && ui.route.startsWith('view:') && ctx.ws.sessionsAvailable
    const waiting = restore && room && new Map(Array.from($('stage-body').querySelectorAll('[data-waiting-key]'),
      el => [el.dataset.waitingKey, el]))
    const previous = restore && !$('stage-body').querySelector('[data-tree-dispatch]') && $('stage-body').querySelector('.mec-omnibar input')
    const draft = restore && $('stage-body').querySelector('[data-conv-draft]')
    const view = page()
    $('stage-header').innerHTML = view.header
    if (view.surface && state.rendered === ui.route && app?.current()) return
    app?.close()
    state.rendered = ui.route
    $('stage-body').innerHTML = view.body
    if (room === state.room && waiting?.size) {
      for (const menu of $('stage-body').querySelectorAll('[data-waiting-key]')) {
        const key = menu.dataset.waitingKey
        const old = key && waiting.get(key)
        if (!old) continue
        menu.open = old.open
        const card = menu.closest('.mec-fold-card')
        const saved = old.closest('.mec-fold-card')
        if (!card || !saved?.isEqualNode(card)) continue
        const button = menu.querySelector('[data-conv="nudge"]')
        if (!button) continue
        old.querySelector('[data-conv="nudge"]').replaceWith(button)
        card.replaceWith(saved)
        if (focused === old.querySelector('summary')) focused.focus({ preventScroll: true })
      }
    }
    host.drawLivingMecCanvases()
    if (history) {
      for (const el of $('stage-body').querySelectorAll('[data-history-key]')) {
        if (history.has(el.dataset.historyKey)) el.open = history.get(el.dataset.historyKey)
      }
    }
    if (scroll) $('stage-body').querySelector('.mec-stream-scroll').scrollTop = scroll
    app = view.surface && mountSessionSurface($('stage-body').querySelector('[data-session-surface]'), view.surface, ctx)
    view.bind?.($('stage-wrap'))
    if (room !== state.room) return
    const restoreField = (el, selector) => {
      if (!el || (!room && el.value === el.defaultValue)) return
      const field = $('stage-body').querySelector(selector)
      if (!field || field.dataset.episode !== el.dataset.episode) return
      if (!room) field.value = el.value
      if (focused === el) {
        field.focus({ preventScroll: true })
        field.setSelectionRange(el.selectionStart, el.selectionEnd)
      }
    }
    restoreField(previous, '.mec-omnibar input')
    restoreField(draft, '[data-conv-draft]')
  }

  function eagerBar(key, { label, inherit = false }) {
    const row = ctx.ws.sessions.find(s => s.id === key)
    const fallback = ctx.ws.settings.inherited?.[row?.kind] ?? ctx.ws.settings.defaultLevel ?? 2
    const value = key === 'global' ? fallback : key.startsWith('asst:') ? ctx.ws.setups[key.slice(5)]?.level : row?.sessionLevel
    if (ui.data.connection?.mode === 'remote') {
      return `<span class="badge badge-neutral">${esc(label)} · ${levelLabel(value ?? fallback)}${inherit && value == null ? ' · ' + t('level_default') : ''}</span>`
    }
    const spec = key.startsWith('asst:') && ctx.ws.setups[key.slice(5)]?.spec
    return levelControl({ key, label, inherit: inherit && !spec, value, fallback: spec ? 2 : fallback, esc,
      choices: spec ? agentLevels : levels })
  }

  function noticeRecheck(answer) {
    const n = answer?.recheck?.failed?.length ?? 0
    if (n) host.error(t(n === 1 ? 'recheck_failed_one' : 'recheck_failed_many', { n }))
  }

  async function setLevel(key, index) {
    const level = index == null ? null : levels[index]
    if (ui.data.connection?.mode !== 'local') throw Error(t('session_locked'))
    let answer
    if (key === 'global') {
      answer = await apiWrite('PATCH', '/core/policy/dials', { scopeKey: 'sessions', field: 'autonomyLevel', value: level })
    } else if (key.startsWith('asst:')) {
      if (!agentLevels.includes(level)) throw Error(t('session_unsaved'))
      await controls.patch(key.slice(5), { autonomy: level })
    } else {
      await patchSession(key, { level })
    }
    if (key === 'global') {
      await refresh()
      noticeRecheck(answer)
    }
    document.querySelector(`[data-sx-eager="${CSS.escape(key)}"]`)?.focus({ preventScroll: true })
  }

  function toggle(s, field, key) {
    if (!ui.data.can?.sessions) return ''
    return `<button class="btn-pill" data-sx-patch="${field}" data-id="${esc(s.id)}" aria-pressed="${s[field]}">${t(key)}</button>`
  }

  function muteToggle(s) {
    return toggle(s, 'muted', s.muted ? 'conv_unmute' : 'conv_mute')
  }

  function sessionTools(s) {
    if (!ui.data.can?.sessions) return ''
    return ctx.documents.button(s) + muteToggle(s) + toggle(s, 'pinned', s.pinned ? 'tree_unpin' : 'tree_pin')
  }

  async function patchSession(id, patch) {
    if (!ui.data.can?.sessions || ui.data.connection.mode !== 'local') throw Error(t('session_locked'))
    const answer = await apiWrite('PATCH', '/core/sessions/' + enc(id), patch)
    const { session } = answer
    const current = ctx.ws.sessions.find(s => s.id === id)
    if (session.id !== id || !current || current.owner !== session.owner) throw Error(t('session_missing'))
    for (const field of Object.keys(patch)) current[field] = session[field]
    current.sessionLevel = session.level == null ? null : levels.indexOf(session.level)
    await refresh()
    noticeRecheck(answer)
  }

  function showTask(id) {
    ui.selectedId = id
    ui.deskSub = 'queue'
    go('desk')
  }

  async function reloadSession() {
    detail.clear()
    await refresh()
  }

  async function sessionAction(s, action, payload) {
    const room = state.room
    if (ctx.ws.sessionsAvailable && (s.kind === 'person' || s.kind === 'group') && room?.session !== s) {
      throw Error(t('session_missing'))
    }
    if (room) room.settled = undefined
    if (action === 'settle') {
      const { key, refused, putBack } = await settleSend(ctx, s, payload.send, payload.choice)
      if (putBack) {
        room.reply = [putBack, room.reply?.trim()].filter(Boolean).join('\n')
        room.privateMode = false
      }
      if (!refused) room.settled = key
      await reloadSession()
      if (refused) host.error(t(key))
      return
    }
    if (s.delivery) {
      if (action === 'revise') {
        const edit = room.edit
        const revised = await reviseDelivery(ctx, s, payload)
        if (room !== state.room || room.review || edit !== room.edit || edit.text !== payload.text ||
          edit.instruction.trim() !== payload.instruction) throw Error(t('session_draft_changed'))
        edit.text = revised
        edit.instruction = ''
        return renderPage()
      }
      const ask = action === 'ask' && payload.kind === 'first'
      if (['undo', 'ignore', 'mute30'].includes(action) || ask) {
        const result = await decideCard(ctx, s, action === 'mute30' ? 'pause_suggestions' : 'reject')
        if (result.state !== 'denied') throw Error(t('delivery_changed'))
        if (ask) await patchSession(s.id, { level: 'ask' })
        return reloadSession()
      }
      if (action === 'approve' || (action === 'ask' && payload.kind === 'start')) {
        const text = payload.text ?? s.delivery.text
        const existing = text === s.delivery.text ? s.delivery : undefined
        return reviewDelivery(ctx, s, text, reloadSession, existing)
      }
    }
    if (action === 'send' && s.canDeliver) {
      return reviewDelivery(ctx, s, payload.text, async () => {
        if (room.reply?.trim() === payload.text) room.reply = ''
        await reloadSession()
      })
    }
    const ep = ui.data.episodes.find(row => row.id === s.episodeId)
    if (action === 'source' && (payload.episodeId ?? ep)) return showTask(payload.episodeId ?? ep.id)
    if (action === 'dispatch') return rtCtrl.dispatchTo(ep?.id, payload.assistantId, ep ? undefined : s.id)
    if (action === 'revise' && ep && host.reviseDraft) {
      const edit = room.edit
      const instruction = edit?.instruction
      return host.reviseDraft(ep, payload.instruction, {
        text: payload.text,
        current: () => room === state.room && room.edit === edit && edit?.text === payload.text &&
          edit.instruction === instruction && !room.review && room.session.replyRevision === s.replyRevision,
      })
    }
    if (action === 'approve' && ep) return host.triggerApprove(ep, payload.text, s)
    if (action === 'ask' && payload.text && room?.session === s) {
      if (room.asking || ui.privacy) return
      if (!ui.data.meta.owner || ui.data.meta.owner !== s.owner) throw Error(t('session_missing'))
      const current = () => room === state.room && ui.route === 'view:' + s.id
      room.asking = true
      renderPage()
      try {
        const answer = await askPrivately(apiPost, `${localized(s.name)}\n${payload.text}`, s.streams?.length === 1 ? s.streams[0] : undefined)
        if (!current()) return
        room.privateReply = { question: payload.text, answer }
        if (room.whisper?.trim() === payload.text) room.whisper = ''
      } catch (error) {
        if (current()) throw error
      } finally {
        room.asking = false
        if (current()) renderPage()
      }
      return
    }
    host.error(t('conv_unavailable'))
  }

  function toggleInspector() {
    globalThis.__supamecInspectorHidden = !globalThis.__supamecInspectorHidden
    const box = document.querySelector?.('[data-sx-app]')
    if (box?.classList?.toggle) {
      box.classList.toggle('inspector-hidden', Boolean(globalThis.__supamecInspectorHidden))
      box.classList.toggle('inspector-forced', !globalThis.__supamecInspectorHidden)
    }
  }

  document.addEventListener('keydown', event => {
    const mod = event.metaKey || event.ctrlKey
    if (mod && !event.shiftKey && !event.altKey && event.key?.toLowerCase?.() === 'i') {
      if (document.querySelector?.('[data-sx-app] > .sx-inspector')) {
        event.preventDefault()
        toggleInspector()
        return
      }
    }
    const el = event.target?.closest?.('[data-sx-eager]')
    if (!el || event.target !== el) return
    const n = Number(el.getAttribute('aria-valuenow'))
    const buttons = el.querySelectorAll('[data-sx-level]')
    const last = buttons.length - 1
    const next = { Home: 0, End: last, ArrowLeft: n - 1, ArrowDown: n - 1, ArrowRight: n + 1, ArrowUp: n + 1 }
    if (!Object.hasOwn(next, event.key)) return
    event.preventDefault()
    buttons[Math.max(0, Math.min(last, next[event.key]))]?.click()
  })

  document.addEventListener('change', event => {
    const card = event.target.dataset?.moneyDomain && event.target.closest('[data-app-approval]')
    if (card) appCards.markMoney(card.dataset.appApproval, event.target.dataset.moneyDomain, event.target.checked)
  })

  document.addEventListener('click', event => {
    const b = event.target.closest('button')
    if (!b || b.disabled) return
    const d = b.dataset
    if ('usInspectorToggle' in d) toggleInspector()
    else if (d.readingSession) openDepth(ctx, d.readingSession, settingsModal)
    else if (d.openV2App) void run(() => openV2App(d.openV2App))
    else if (d.appDecision) {
      b.disabled = true
      void run(async () => {
        try { await appCards.decide(d.previewUrl, d.appDecision === 'approve') } finally { await refresh() }
      })
    }
    else if (d.sxSession) openSession(d.sxSession)
    else if ('sxRetry' in d) { detail.clear(); renderPage() }
    else if (d.sxPatch === 'muted' || d.sxPatch === 'pinned') {
      const s = ctx.ws.sessions.find(row => row.id === d.id)
      if (s) void run(() => patchSession(s.id, { [d.sxPatch]: !s[d.sxPatch] }))
    }
    else if (d.sxList) {
      void run(async () => {
        await patchSession(d.sxList, { listed: true })
        $('modal-info')?.classList.add('hidden')
      })
    }
    else if ('sxCanvas' in d) { ui.deskSub = 'canvas'; go('desk') }
    else if (d.sxBrainTab || d.sxBrainOpen) brain(d.sxBrainTab || d.sxBrainOpen)
    else if (d.sxSkillSrc) { state.skillSrc = d.sxSkillSrc; renderPage() }
    else if (d.sxSettingsTab || d.sxSettingsOpen) settings(d.sxSettingsTab || d.sxSettingsOpen)
    else if ('sxRealSettings' in d) host.openSettings('appearance')
    else if (d.sxSetup) controls.openSetup(d.sxSetup)
    else if ('sxSetupClose' in d) controls.closeSetup()
    else if (d.sxScope) void run(() => controls.patch(state.setup, { memoryScope: d.sxScope }))
    else if (d.sxEdit) void run(() => controls.edit(d.sxEdit))
    else if ('sxAuto' in d) controls.automation(d.sxAuto, d.autoBy)
    else if (b.id === 'rt-draft-clear' && ui.route.startsWith('runtime:')) assistantResults()
    else if (d.sxLevel) void run(() => setLevel(b.closest('[data-sx-eager]').dataset.sxEager, Number(d.sxLevel)))
    else if (d.sxEagerReset) void run(() => setLevel(d.sxEagerReset, null))
    else if (d.sxCollapse) {
      const closed = state.collapsed
      if (closed.has(d.sxCollapse)) closed.delete(d.sxCollapse)
      else closed.add(d.sxCollapse)
      b.setAttribute('aria-expanded', String(!closed.has(d.sxCollapse)))
      b.classList.toggle('closed', closed.has(d.sxCollapse))
      b.nextElementSibling.classList.toggle('hidden', closed.has(d.sxCollapse))
    } else if ('briefing' in d) go('briefings')
    else if (d.briefTask) showTask(d.briefTask)
    else if ('home' in d) go('chief')
  })
  const isLiveOutbound = () => resolveLiveOutboundFlag(ui.data?.outboundMode)
  return {
    documents: ctx.documents, go, sidebar, brain, settings, renderPage, eagerBar, ...controls, assistantResults,
    chiefBriefing: () => firstConnection(ctx) + chiefBriefing(ctx),
    chiefResults: () => sessionResults(ctx, ctx.ws.chief.sessionId),
    mountClueCanvas: () => clueCanvas.mount($('stage-body'), $('stage-header'), ui.data?.meta?.owner || 'local'),
    unmountClueCanvas: () => clueCanvas.unmount(),
    focusClueCard: id => clueCanvas.focusCard(id),
    unlinkHoldLine: (from, to, ver, kind = 'wait') => clueCanvas.unlinkHoldLine(from, to, ver, kind),
    episodeHoldBannerHtml: (targetIds) => gatedHoldBannerHtml(ui.data?.taskCanvas, targetIds, esc),
    outboundModePillHtml: () => ui.data?.connection?.mode === 'local' && ui.data?.outboundMode
      ? outboundModePillHtml(isLiveOutbound(), esc) : '',
    toggleOutboundMode: () => run(async () => {
      await setLiveOutboundMode(ctx, !isLiveOutbound())
      outboundDetails.clear()
      await refresh()
    }),
    chiefFocusBarHtml: () => renderChiefFocusBarHtml(chiefStream, esc),
    clearChiefFocus: () => { chiefStream.focus = null; renderAll() },
    chiefLiveStreamHtml: (opts) => renderChiefLiveStreamHtml(chiefStream, esc, opts),
    hostFactsBadgesHtml: (msg) => renderHostFactsBadgesHtml(msg, esc),
    chiefAppCards: appCards,
    askChiefStreaming: (question) => host.core?.stream
      ? streamChiefAsk(host.core, chiefStream, {
          question,
          chiefFocus: chiefStream.focus,
          scope: ctx.ws?.chief?.scope ?? null,
          onUpdate: () => { if (ui.route === 'chief') renderAll() },
        })
      : apiPost('/desk/chief/message', { text: question }),
  }
}
