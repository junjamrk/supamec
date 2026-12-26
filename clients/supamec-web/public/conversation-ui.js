import { readingControl } from './reading-session.js'
import { bindVisibleCard } from './session-delivery.js'
import { outboundRequest } from './data/outbound.js'
import { isEn, t } from './i18n.js'
import { detailStatus, sessionLinks } from './session-view.js'
import {
  bindSessionAiLabelControl,
  bindShadowCalibrationBanner,
  renderSessionAiLabelControlHtml,
  renderShadowCalibrationBannerHtml,
} from './decision-log-ui.js'
import { gatedHoldBannerHtml } from './clue-canvas-panels.js'

const raw = value => String((Array.isArray(value) ? value[isEn() ? 1 : 0] : value) ?? '')
const twin = ctx => `<span class="sx-twin">${ctx.renderLivingAssistantAvatar(26)}</span>`
const note = html => `<div class="mec-fold-card"><span class="muted">${html}</span></div>`
const canvas = () => `<button type="button" class="btn-link" data-sx-canvas>${t('conv_canvas')}</button>`

function button(cls, action, label, disabled = false) {
  return `<button type="button" class="${cls}" data-conv="${action}"${action === 'source' ? ' data-sx-drawer' : ''}${disabled ? ' disabled' : ''}>${label}</button>`
}

function assistantFor(ctx, s) {
  const { runtime, agents, episodes = [], can } = ctx.ui.data
  if (can?.harness === false) return null
  if (ctx.ws.sessionsAvailable && (!can.sessions || (!s.episodeId && s.streams?.length !== 1))) return null
  const roster = runtime?.runtimes?.length ? runtime.runtimes : agents ?? []
  const available = roster.filter(a => a.id && a.id !== ctx.ws.chief.specId && !a.hidden && (!a.auth || a.auth === 'ok'))
  const task = episodes.find(e => s.episodeId ? e.id === s.episodeId : e.roomId === s.id && e.status === 'pending')
  let preferred = s.foregroundSpecId ?? task?.suggestedAgent
  if (!preferred && s.kind === 'person') {
    const people = new Set(ctx.ws?.sessions?.filter(x => x.kind === 'person').map(x => x.id))
    const suggestions = new Set(episodes.filter(e => people.has(e.roomId) && e.status === 'pending' && e.suggestedAgent).map(e => e.suggestedAgent))
    if (suggestions.size === 1) [preferred] = suggestions
  }
  const assistant = available.find(a => a.id === preferred)
    ?? available.find(a => preferred && (a.cli === preferred || a.preset === preferred))
    ?? available[0]
  if (!assistant) return null
  return { id: assistant.id, name: raw(ctx.assistantName(assistant.id)) }
}

function outboundBlocked(ctx, s) {
  const { meta, can, episodes } = ctx.ui.data
  if (s.delivery) return Boolean(meta?.frozen || !s.canDeliver || s.sessionLevel === 0 || ctx.ui.data.connection?.mode !== 'local')
  if (meta?.frozen || can?.send === false) return true
  if (!s.episodeId || !episodes) return false
  const task = episodes.find(e => e.id === s.episodeId)
  return !task || task.status !== 'pending' || Boolean(task.staleReason)
}

function page(ctx, s, { header, hud, stream, inspector, chips, placeholder, actions }) {
  const bar = ctx.omnibar(chips.map(([label]) => ctx.esc(label)), placeholder)
  const room = ctx.state?.room
  if (room && room.id === s.id && room.owner === s.owner) {
    const reply = room.privateReply
    if (reply) stream += `<article class="us-plan-card mec-focus-card" data-private-reply style="box-shadow:0 0 0 1.5px color-mix(in srgb,var(--pc-warn) 45%,transparent),var(--us-shadow-card)">
      <div class="us-plan-head"><div class="row" style="gap:7px">${twin(ctx)}${ctx.badge('badge-warn', isEn() ? 'Private' : '仅你可见')}<strong>${t('chief_whisper_reply')}</strong></div></div>
      <div class="us-plan-tray">
        <div class="text-xs muted">${ctx.esc(reply.question)}</div>
        <div class="sx-auto-text">${ctx.esc(reply.answer)}</div>
      </div></article>`
    if (room.asking) stream += `<div role="status" class="text-xs muted" data-private-reply>${t('mac_assistant_wait')}</div>`
  }
  return {
    header,
    body: ctx.frame(hud, stream, bar, inspector),
    bind(root) {
      const input = root.querySelector('.mec-omnibar input')
      const editor = root.querySelector('[data-conv-draft]')
      const draft = () => editor?.value ?? raw(s.draft?.text)
      const act = (action, payload = {}) => {
        const outbound = action === 'send' || action === 'approve' || payload.decision === 'approve' || payload.operation === 'approve'
        if (outbound && outboundBlocked(ctx, s)) return ctx.error(t('conv_blocked'))
        if (!ctx.sessionAction) return ctx.error(t('conv_unavailable'))
        return ctx.sessionAction(s, action, payload)
      }
      const choices = root.querySelectorAll('.mec-omnibar .mec-omni-chip')
      const handlers = actions({ input, editor, draft, act, choices, root })
      if (!handlers.submit && room) {
        input.value = room.whisper ?? ''
        input.addEventListener('input', () => { room.whisper = input.value })
      }
      handlers.submit ??= () => {
        const text = input.value.trim()
        return text ? act('ask', { kind: 'question', text }) : ctx.error(t('conv_empty_text'))
      }
      let busy = false
      function invoke(name, el) {
        if (busy || el.disabled || !Object.hasOwn(handlers, name)) return
        return ctx.run(async () => {
          busy = true
          try {
            await handlers[name](el)
          } finally {
            busy = false
          }
        })
      }
      root.querySelectorAll('[data-conv]').forEach(el => {
        el.addEventListener('click', () => invoke(el.dataset.conv, el))
        if (el.getAttribute('role') === 'button') {
          el.addEventListener('keydown', event => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            el.click()
          })
        }
      })
      choices.forEach((el, i) => {
        el.addEventListener('click', () => invoke(chips[i][1], el))
      })
      const send = root.querySelector('.mec-omnibar .send-circle')
      send.setAttribute('aria-label', t('conv_submit'))
      send.addEventListener('click', () => invoke('submit', send))
      input.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.isComposing || event.repeat) return
        event.preventDefault()
        send.click()
      })
      editor?.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.isComposing || event.repeat) return
        event.preventDefault()
        root.querySelector('[data-conv="approve"]')?.click()
      })
      if (s.delivery && s.undo) {
        root.querySelector('.sx-undo-card')?.scrollIntoView({ block: 'nearest' })
        bindVisibleCard(ctx, root, s)
      } else if (s.undo) bindUndo(root, s.undo)
      else if (s.delivery) root.querySelector('.mec-focus-card')?.scrollIntoView({ block: 'nearest' })
      if (!s.undo && (room?.asking || room?.privateReply)) {
        root.querySelector('[data-private-reply]:last-child')?.scrollIntoView({ block: 'nearest' })
      }
      bindSessionAiLabelControl(root, ctx, s)
      bindShadowCalibrationBanner(root, ctx, s)
      root.querySelectorAll('[data-unlink-hold]').forEach(btn => {
        btn.onclick = () => ctx.run?.(async () => {
          btn.disabled = true
          await ctx.apiPost('/core/canvas/actions', {
            action: 'unlink',
            from: btn.dataset.from,
            to: btn.dataset.to,
            kind: btn.dataset.kind || 'wait',
            baseVersion: btn.dataset.ver,
            requestId: crypto.randomUUID(),
          })
          await ctx.refresh?.()
        })
      })
    },
  }
}

function bindUndo(root, undo) {
  const clock = root.querySelector('.sx-undo-card .mono')
  const button = root.querySelector('[data-conv="undo"]')
  if (!clock || !button) return
  const match = /^(\d+):(\d{2})$/.exec(raw(undo.remaining))
  const until = undo.expiresAt ?? (match && Date.now() + (Number(match[1]) * 60 + Number(match[2])) * 1000)
  if (!Number.isFinite(until)) return
  function tick() {
    if (!clock.isConnected) return
    const left = Math.max(0, Math.ceil((until - Date.now()) / 1000))
    clock.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
    if (left) return setTimeout(tick, 1000)
    button.disabled = true
    root.querySelector('.sx-undo-card strong').textContent = t('conv_undo_expired')
  }
  tick()
}

function ago(at) {
  const minutes = Math.max(1, Math.round((Date.now() - at) / 60_000))
  if (minutes < 60) return t('conv_minutes_ago', { n: minutes })
  const hours = Math.round(minutes / 60)
  return hours < 24 ? t('conv_hours_ago', { n: hours }) : t('conv_days_ago', { n: Math.round(hours / 24) })
}

// A person's open loops come from the card Core derives from traffic; a group shows its subtitle.
function workHud(ctx, s) {
  const { text, pill } = ctx
  const pills = []
  if (s.kind === 'person' && s.card) {
    const { waitingOnMe, waitingOnThem } = s.card
    const last = s.messages?.at(-1)?.at
    if (waitingOnMe || waitingOnThem) {
      pills.push(pill(t('conv_waiting_on_you', { n: `<strong>${text(waitingOnMe)}</strong>` }), 'verm'),
        pill(t('conv_waiting_on_others', { n: text(waitingOnThem) }), 'amber'))
      if (last) pills.push(pill(t('conv_last_contact', { when: ago(last) })))
    } else pills.push(pill(t('conv_nothing_open')))
  } else if (s.sub) pills.push(pill(text(s.sub)))
  pills.push(readingControl(ctx, s))
  const locate = s.kind === 'group' || s.episodeId || s.draft || s.suggestion
  return `<div class="row-wrap">${pills.join('')}</div>${locate ? canvas() : ''}`
}

function workInspector(ctx, s) {
  const { text, side } = ctx
  let result = ''
  if (s.kind === 'person') {
    const fields = [
      ['conv_source', s.source], ['conv_role', s.card?.title], ['person_organization', s.card?.organization],
      ['person_aliases', s.card?.aliases?.filter(a => a !== s.name).join(' · ')],
    ].filter(([, value]) => value).map(([key, value]) => `<dt>${t(key)}</dt><dd>${text(value)}</dd>`).join('')
    result = side(t('conv_card'), `<dl class="sx-kv">${fields}</dl>
      <button type="button" class="btn-link sx-card-link" data-sx-brain-open="knowledge">${t('conv_brain')}</button>`)
    if (s.card?.relationship) {
      const entries = (s.card.evidence ?? []).map(e =>
        `<li><span>${t(e.direction === 'inbound' ? 'person_received' : 'person_sent')}</span><time>${text(e.time)}</time></li>`).join('')
      const history = entries ? `<details><summary>${t('person_evidence', { n: s.card.evidence.length })}</summary>
        <ul class="sx-links">${entries}</ul></details>` : ''
      result += side(t('conv_relationship'), `<p>${text(s.card.relationship)}</p>${history}`)
    }
  }
  const canEditAiLabel = ctx.ui?.data?.connection?.mode === 'local' && Boolean(ctx.ui?.data?.can?.sessions)
  const aiLabelHtml = (s.kind === 'person' || s.kind === 'group') && s.canDeliver
    ? renderSessionAiLabelControlHtml(s, ctx.esc, canEditAiLabel)
    : ''
  return result + aiLabelHtml + sessionLinks(ctx, t('conv_people'), s.people) + sessionLinks(ctx, t('conv_related'), s.related)
}

// What the owner waits on from this person, one row each: the waiting_other to-dos whose counterparty is this person,
// the loops Core counts in the card's "你在等" (packs/work/people-projection.ts openWith).
function waitingRows(ctx, s) {
  if (s.kind !== 'person') return []
  const authors = new Set(s.authors ?? [])
  return (ctx.ui.data.episodes ?? []).filter(ep => ep.coreBucket === 'waiting_other')
    .flatMap(ep => ep.members.filter(m => authors.has(m.counterparty)))
    .map(m => {
      const said = m.history?.[0]
      const when = ago(Date.parse(m.pendingSince ?? said?.occurredAt ?? '') || Date.now())
      const nudge = ctx.apiPost ? `<details class="sx-nudge" data-waiting-key="${ctx.esc(m.id)}"><summary class="text-xs bold">${t('conv_nudge')}</summary>
        <div class="floating-menu sx-nudge-menu"><button type="button" class="btn-link" data-conv="nudge" data-title="${ctx.esc(m.conclusion)}">${t('conv_nudge_draft')}</button></div></details>` : ''
      return `<div class="mec-fold-card"><div class="row"><span class="badge badge-neutral">${t('conv_waiting_badge')}</span><strong class="truncate">${ctx.text(m.conclusion)}</strong><span class="text-xs muted truncate">· ${ctx.esc(said?.reason ? t('conv_waiting_said', { when, what: said.reason }) : when)}</span></div>${nudge}</div>`
    })
}

function undoCard(ctx, undo) {
  return `<article class="us-plan-card mec-focus-card sx-undo-card" style="box-shadow:0 0 0 1.5px color-mix(in srgb,var(--pc-warn) 50%,transparent),var(--us-shadow-card)">
    <div class="us-plan-head">
      <div class="between">
        <div class="row" style="gap:7px">${twin(ctx)}${ctx.badge('badge-warn', t('conv_auto_badge'))}<strong>${t('conv_undo_window')}</strong></div>
        <span class="mono text-xs bold us-tabular" style="color:var(--pc-warn);font-size:13px">${ctx.text(undo.remaining)}</span>
      </div>
    </div>
    <div class="us-plan-tray">
      ${undo.text ? `<div class="mec-draft-box us-plan-draft m-pre">${ctx.text(undo.text)}</div>` : ''}
      <div class="sx-undo-bar"><span></span></div>
      <div class="text-xs muted">${t('conv_always_ask')}</div>
    </div>
    <div class="us-plan-actions">
      <div class="row-wrap">${button('btn-ink-sm', 'undo', t('conv_undo'))}${button('btn-pill', 'first', t('conv_ask_first'))}</div>
    </div>
  </article>`
}

function suggestionCard(ctx, suggestion, actions) {
  return `<article class="us-plan-card mec-focus-card sx-suggest">
    <div class="us-plan-head"><div class="between"><div class="row" style="gap:7px">${twin(ctx)}${ctx.badge('badge-green', t('conv_suggest'))}<strong>${ctx.text(suggestion.title)}</strong></div></div></div>
    ${suggestion.desc ? `<div class="us-plan-tray"><div class="text-xs muted" style="line-height:1.55">${ctx.text(suggestion.desc)}</div></div>` : ''}
    <div class="us-plan-actions">${actions}</div>
  </article>`
}

/** A message in the owner's name that may or may not have arrived. Only the owner can say, so the choices sit on it. */
function unsureCard(ctx, { id, text, accepted }) {
  const choice = (cls, name) => `<button type="button" class="${cls}" data-conv="settle" data-send="${ctx.esc(id)}" data-choice="${name}">${t('send_unsure_' + name)}</button>`
  return `<article class="mec-focus-card">
    <div class="between"><div class="row">${twin(ctx)}<strong>${t('send_unsure_title')}</strong></div></div>
    <div class="mec-draft-box m-pre">${ctx.esc(text)}</div>
    <div class="text-xs muted">${t(accepted ? 'send_unsure_accepted' : 'send_unsure_stopped')}${isEn() ? ' ' : ''}${t('send_unsure_hint')}</div>
    ${ctx.ui.data.connection?.mode === 'local' ? `<div class="row-wrap">${choice('btn-pill', 'sent')}${choice('btn-pill', 'drop')}${choice('btn-pill', 'again')}</div>` : ''}
  </article>`
}

const unsureSends = s => (s.results ?? []).flatMap(row => row.unconfirmedSend ?? [])

/** Why this reply waits for the owner. A reason this client does not know yet is left out. */
function askLine(s) {
  const reasons = (s.askReasons ?? []).map(code => ['ask_' + code, t('ask_' + code)]).filter(([key, label]) => label !== key).map(([, label]) => label)
  return reasons.length ? `<div class="text-xs" style="color:var(--pc-warn)">${t('ask_because', { reasons: reasons.join(isEn() ? ', ' : '、') })}</div>` : ''
}

function draftCard(ctx, s, assistant) {
  const { text, badge } = ctx
  const { title, sources, text: content } = s.draft
  const editable = (s.delivery || s.episodeId) && ctx.apiPost
  const unavailable = !s.delivery && s.episodeId && !outboundRequest(ctx.ui.data.episodes?.find(ep => ep.id === s.episodeId), ctx.ui.data, s)
  return `<article class="us-plan-card mec-focus-card">
    <div class="us-plan-head">
      <div class="between" style="gap:8px;flex-wrap:wrap">
        <div class="row" style="gap:7px">${twin(ctx)}${badge('badge-purple', t('conv_needs'))}<strong class="us-plan-title">${text(title) || t('conv_draft')}</strong></div>
        ${sources && content ? badge('badge-green', t('conv_sources', { n: sources })) : ''}
      </div>
      ${s.delivery ? askLine(s) : ''}
    </div>
    <div class="mec-draft-box us-plan-tray">
      <div class="between"><span class="text-xs bold" style="color:var(--pc-agent)">${t('conv_to')} · ${text(s.name)}</span><span class="text-xs muted">${t('conv_edit_hint')}</span></div>
      <div class="us-plan-draft">
        ${editable ? `<textarea data-conv-draft data-episode="${ctx.esc(s.delivery?.id ?? s.episodeId)}" class="sx-draft-text" aria-label="${t('conv_draft')}" placeholder="${t('desk_no_draft')}">${text(content)}</textarea>` : `<div>${text(content)}</div>`}
      </div>
    </div>
    <div class="us-plan-actions">
      <div class="row-wrap">${assistant ? button('btn-purple', 'dispatch', ctx.esc(t('conv_dispatch', assistant))) : ''}${!s.delivery && (ctx.reviseDraft || !ctx.ws.sessionsAvailable) ? button('btn-pill', 'softer', t('conv_softer')) : ''}${s.delivery ? button('btn-pill', 'ignore', t('conv_ignore')) : button('btn-pill', 'source', t('conv_context'))}</div>
      ${button('btn-ink-sm', 'approve', t(unavailable ? 'desk_action_unavailable' : 'conv_send'), unavailable || outboundBlocked(ctx, s))}
    </div>
  </article>`
}

const PART_KINDS = ['image', 'file', 'card', 'quote']

function workStream(ctx, s, assistant) {
  const { text } = ctx
  const parts = (s.messages ?? []).map(m => {
    const mine = m.mine ?? m.me
    const sender = text(m.sender) || (mine ? t('conv_you') : text(s.name))
    const meta = [sender, text(m.time)].filter(Boolean).join(' · ')
    // What arrived besides text (Core's messages[].parts), named in order; nothing is loaded.
    const kinds = (m.parts ?? []).filter(kind => PART_KINDS.includes(kind)).map(kind => t('conv_part_' + kind)).join(' · ')
    const body = text(m.text).replace(/\r?\n/g, '<br>')
    return `<div class="sx-msg${mine ? ' me' : ''}"><div class="sx-msg-meta">${meta}</div><div class="sx-bubble" style="box-shadow:var(--us-shadow-hairline)">${body}${kinds ? `${body ? '<br>' : ''}<span class="text-xs muted" data-parts>${kinds}</span>` : ''}</div></div>`
  })
  const holdIds = [...new Set([s.episodeId, ...(s.episodeIds ?? [])].filter(Boolean))]
  const holdHtml = gatedHoldBannerHtml(ctx.ui?.data?.taskCanvas, holdIds, ctx.esc)
  const calibrationHtml = renderShadowCalibrationBannerHtml(s, s.calibration, ctx.esc)
  if (holdHtml) parts.push(holdHtml)
  if (calibrationHtml) parts.push(calibrationHtml)
  for (const send of unsureSends(s)) parts.push(unsureCard(ctx, send))
  if (ctx.state.room?.settled) parts.push(`<div role="status">${note(t(ctx.state.room.settled))}</div>`)
  for (const line of s.readingNotices ?? []) parts.push(note(text(line)))
  if (s.undo) parts.push(undoCard(ctx, s.undo))
  if (!s.delivery && s.replyStatusKey) parts.push(note(t(s.replyStatusKey)))
  if (s.draft) parts.push(draftCard(ctx, s, assistant))
  parts.push(...waitingRows(ctx, s))
  if (s.suggestion) parts.push(suggestionCard(ctx, s.suggestion,
    `<div class="row-wrap">${button('btn-ink-sm', 'start', s.delivery ? t('conv_send') : t('conv_start'), s.delivery && outboundBlocked(ctx, s))}${button('btn-pill', 'ignore', t('conv_ignore'))}${button('btn-pill', 'mute30', t('conv_mute_30'))}</div>`))
  return detailStatus(s) + (parts.join('') || (s.loading || s.failed ? '' : note(t('conv_empty'))))
}

export function conversationPage(ctx, s) {
  const group = s.kind === 'group'
  const live = ctx.ws.sessionsAvailable
  const assistant = live || !group || s.draft ? assistantFor(ctx, s) : null
  const sub = group ? t('conv_audience') : [ctx.text(s.card?.title), t('conv_separate')].filter(Boolean).join(' · ')
  const level = ctx.eagerBar(s.id, { label: t(group ? 'conv_group' : 'conv_person'), inherit: true })
  const room = ctx.state.room ?? {}
  if (!s.loading) {
    room.canCompose = s.canDeliver && ctx.ui.data.connection?.mode === 'local' && s.sessionLevel !== 0
      && !s.undo && s.delivery?.level !== 'auto_undo' && !s.failed
  }
  const askOnly = live && !room.canCompose
  const chips = askOnly ? [] : [[t('conv_whisper'), 'whisper']]
  if (!group && assistant) chips.unshift([t('conv_help', assistant), 'dispatch'])
  chips.push(group ? [t('conv_summary'), 'summary'] : [t('conv_auto'), 'auto'])
  const placeholder = askOnly ? t('tree_ask') : s.delivery && s.draft ? t('conv_edit_hint')
    : group ? t('conv_post') : t('conv_reply', { name: raw(s.name) })
  return page(ctx, s, {
    header: ctx.header(s, sub, level + ctx.muteToggle(s)),
    hud: workHud(ctx, s),
    stream: workStream(ctx, s, assistant),
    inspector: workInspector(ctx, s),
    chips, placeholder,
    actions({ input, editor, draft, act, choices, root }) {
      const key = s.draft && JSON.stringify([s.episodeId, s.draftVersion, s.delivery?.id, s.delivery?.version, draft()])
      if (!s.loading && !s.failed && key !== room.edit?.key) {
        room.edit = key && { key, text: draft(), instruction: '' }
      }
      const edit = room.edit
      const save = async () => {
        await ctx.apiPost('/desk/draft', { episodeId: s.episodeId, draftVersion: s.draftVersion, text: draft() })
        await ctx.refresh()
      }
      if (editor && edit) {
        editor.value = edit.text
        editor.addEventListener('input', () => { edit.text = editor.value })
        // An edited draft is kept when the owner leaves the field, bound to this task's version (no separate button).
        if (!s.delivery) editor.addEventListener('change', () => ctx.run(save))
      }
      const chip = choices[chips.findIndex(([, action]) => action === 'whisper')]
      const privateInput = () => askOnly || room.privateMode
      function showInput() {
        const whisper = Boolean(privateInput())
        input.value = whisper ? room.whisper ?? '' : edit ? edit.instruction : room.reply ?? ''
        input.placeholder = whisper && chip ? t('conv_whisper') : placeholder
        if (chip) {
          chip.setAttribute('aria-pressed', String(whisper))
          chip.textContent = t(whisper ? 'conv_exit_whisper' : 'conv_whisper')
        }
        root.querySelector('.mec-omnibar')?.classList?.toggle?.('is-whisper', whisper)
      }
      input.addEventListener('input', () => {
        if (privateInput()) {
          room.privateMode = true
          room.whisper = input.value
        } else if (edit) edit.instruction = input.value
        else room.reply = input.value
      })
      showInput()
      return {
        save,
        undo: () => act('undo'),
        first: () => act('ask', { kind: 'first' }),
        start: () => act('ask', { kind: 'start' }),
        ignore: () => act('ignore'),
        mute30: () => act('mute30'),
        settle: el => act('settle', { send: unsureSends(s).find(send => send.id === el.dataset.send), choice: el.dataset.choice }),
        approve: () => {
          const text = draft()
          return text.trim() ? act('approve', { text }) : ctx.error(t('conv_empty_text'))
        },
        softer: () => act('revise', { text: draft(), instruction: t('conv_softer') }),
        dispatch: () => act('dispatch', { assistantId: assistant.id, text: draft() }),
        source: () => act('source'),
        auto: () => ctx.openInfo(t('conv_auto'), `<p>${t('conv_auto_hint')}</p><p>${t('conv_always_ask')}</p>`),
        summary: () => act('ask', { kind: 'whisper', text: t('conv_summary') }),
        nudge: el => {
          el.closest('details').open = false
          return act('ask', { kind: 'whisper', text: t('conv_nudge_ask', { title: el.dataset.title }) })
        },
        whisper: () => {
          room.privateMode = !room.privateMode
          showInput()
          input.focus()
        },
        submit: () => {
          const text = input.value.trim()
          if (!text) return ctx.error(t('conv_empty_text'))
          if (privateInput()) return act('ask', { kind: 'whisper', text })
          if (s.loading) return ctx.error(t('tree_loading'))
          if (s.draft) return act('revise', { text: draft(), instruction: text })
          return act('send', { text })
        },
      }
    },
  })
}

// A pull request waiting on you: one pending ledger item of this connection. GitHub conversation refs end in
// `owner%2Frepo%23number`, so the repository and number come from the item's stream.
function pullRequest(ep) {
  let key = ''
  try { key = decodeURIComponent(ep.originStream?.split('/conversation/')[1] ?? '') } catch {}
  const [, repo = '', number = ''] = /([^/]+)#(\d+)$/.exec(key) ?? []
  const label = number && '#' + number
  const title = ep.members[0].conclusion.replace(number ? new RegExp(`^PR #${number}\\s*`) : '', '')
  const wait = ep.ageHours < 24 ? t('conv_wait_hours', { n: ep.ageHours }) : t('conv_wait_days', { n: Math.round(ep.ageHours / 24) })
  return { id: ep.id, number: label, title, meta: [repo, ep.person, wait].filter(Boolean) }
}

export function reviewFeed(ctx, s) {
  const { text, pill, badge } = ctx
  const reviews = (ctx.ui.data.episodes ?? []).filter(ep => ep.roomId === s.id && ep.status === 'pending').map(pullRequest)
  const [first, ...rest] = reviews
  const assistant = assistantFor(ctx, s)
  const stream = first ? `
    <article class="us-plan-card mec-focus-card">
      <div class="us-plan-head"><div class="between"><div class="row" style="gap:7px">${twin(ctx)}${first.number ? badge('badge-purple', `${t('conv_first')} ${text(first.number)}`) : ''}<strong class="us-plan-title">${text(first.title)}</strong></div></div></div>
      <div class="us-plan-tray"><div class="text-xs muted">${[...first.meta, t('conv_pr_hint')].map(text).join(' · ')}</div></div>
      <div class="us-plan-actions"><div class="row-wrap">${assistant ? button('btn-purple', 'dispatch', ctx.esc(t('conv_pre_review', assistant))) : ''}${button('btn-pill', 'source', t('conv_context'))}</div></div>
    </article>
    ${rest.map((review, i) => `<div class="mec-fold-card" role="button" tabindex="0" data-conv="review" data-index="${i}">
      <div class="row">${review.number ? badge('badge-neutral', text(review.number)) : ''}<strong class="truncate">${text(review.title)}</strong><span class="text-xs muted truncate">· ${review.meta.map(text).join(' · ')}</span></div></div>`).join('')}`
    : detailStatus(s) || note(t('conv_no_reviews'))
  const pills = reviews.length ? pill(t(reviews.length === 1 ? 'conv_review' : 'conv_reviews', { n: `<strong>${reviews.length}</strong>` }), 'verm') : ''
  return page(ctx, s, {
    header: ctx.header(s, t('conv_connection'), ctx.eagerBar(s.id, { label: t('conv_github'), inherit: true })),
    hud: `<div class="row-wrap">${pills}${readingControl(ctx, s)}</div>${first ? canvas() : ''}`,
    stream, chips: [], placeholder: t('conv_handoff'),
    actions: ({ act }) => ({
      dispatch: () => act('dispatch', { assistantId: assistant.id }),
      source: () => act('source', { episodeId: first.id }),
      review: el => act('source', { episodeId: rest[el.dataset.index].id }),
    }),
  })
}
