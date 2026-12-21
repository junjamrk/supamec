import { builtinCopy, t } from './i18n.js'
import { group, icon } from './session-view.js'
import { settingsModal } from './settings-ui.js'
import { automationAgents, canManageAutomations, chatBlock, chatTargets, clockSchedule, runTargets } from './automation-model.js'
import { routineUsage, runDetails, waitText } from './reading-notes.js'

const chiefOrder = ['briefing', 'look_around', 'dream']
function priority(row) {
  const index = row.plan?.origin === 'builtin' ? chiefOrder.indexOf(row.match?.builtin) : -1
  return index < 0 ? chiefOrder.length : index
}

const builtinOf = row => row.plan?.origin === 'builtin' && row.match?.builtin

function trigger(expr) {
  if (expr?.includes(':')) return t('auto_daily') + ' ' + expr.split(',').map(time => time.trim()).join(' · ')
  const clock = clockSchedule(expr)
  if (clock) return t('auto_' + clock.frequency) + ' ' + clock.time
  const hourly = /^0 \*\/(\d{1,2}) \* \* (\*|1-5)$/.exec(expr)
  if (hourly) return t(hourly[2] === '*' ? 'auto_every_hours' : 'auto_weekdays_every', { n: Number(hourly[1]) })
  return expr
}

// A schedule runs on its own zone's clock; name the zone only when it is not the viewer's.
function when(row) {
  const zone = row.match?.timeZone
  return [trigger(row.scheduleExpr) || row.match?.eventKind || t('auto_trigger_' + row.kind),
    zone !== Intl.DateTimeFormat().resolvedOptions().timeZone && zone].filter(Boolean).join(' · ')
}

function chatName(s) {
  return [s.source, t('auto_' + s.kind), s.name].filter(Boolean).join(' · ')
}

// Chinese running text quotes a Chinese title (「模拟交易」会话) and spaces a Latin one (GitHub 会话).
function sessionName(name) {
  return t(/[\u3400-\u9fff]/.test(name) ? 'auto_session_quoted' : 'auto_session_named', { name })
}

function destinations(ws, row) {
  if (!row.plan) return t('auto_no_plan')
  const { session, briefing, chat } = row.plan.resultsTo
  const targets = []
  if (session) {
    const target = row.plan.runsIn.sessionId
    const builtin = builtinOf(row)
    const name = target && ws.sessions.find(s => s.id === target)?.name
    if (builtin === 'look_around') targets.push(t('auto_suggestions_lane'))
    else if (builtin === 'dream') targets.push(t('auto_brain_learning'))
    else if (builtin === 'briefing') targets.push(t('auto_chief_home'))
    else targets.push(target ? name ? sessionName(name) : t('auto_target_missing') : t('auto_here'))
  }
  if (briefing) targets.push(t('auto_brief_line'))
  if (chat) {
    const target = chatTargets(ws).find(s => s.id === chat)
    targets.push(target ? chatName(target) : t('auto_target_missing'))
  }
  return targets.join(' + ') || t('auto_none')
}

// Look around only reads and Brain upkeep only makes undoable changes (07 §16.5); that is what the owner needs to know.
const builtinNotes = { look_around: 'auto_readonly', dream: 'auto_undoable' }

function notes(row) {
  const parts = []
  if (row.state !== 'active') parts.push(t('auto_state_' + row.state))
  if (builtinNotes[builtinOf(row)]) parts.push(t(builtinNotes[builtinOf(row)]))
  else {
    if (row.plan?.origin === 'pack') parts.push(t('auto_from_pack'))
    if (row.plan?.silentWhenIdle) parts.push(t('auto_silent'))
  }
  return parts.join(' · ') || t('auto_state_' + row.state)
}

export function automationControls(ctx) {
  const { esc, ui, assistantName } = ctx
  const writable = () => canManageAutomations(ui.data)
  const option = (id, label, current) => `<option value="${esc(id)}"${id === current ? ' selected' : ''}>${esc(label)}</option>`
  const field = (key, body) => `<label class="stack-sm text-xs"><strong>${t(key)}</strong>${body}</label>`
  const check = (name, label, checked) => `<label class="row"><input type="checkbox" name="${name}"${checked ? ' checked' : ''}>${t(label)}</label>`
  const nameOf = row => row.agentSpecId ? assistantName(row.agentSpecId) : t('setup_unbound')

  function list(specId) {
    const rows = ctx.ws.automations
    if (!Array.isArray(rows) || rows.some(row => !row?.routineId || !row.kind || !row.state)) {
      return `<span class="text-xs muted" role="alert">${t('auto_list_failed')}</span>`
    }
    const mine = specId ? rows.filter(row => row.agentSpecId === specId) : rows
    return mine.toSorted((a, b) => priority(a) - priority(b)).map(row => {
      const by = specId ? '' : ' · ' + nameOf(row)
      const schedule = when(row) + by
      const to = destinations(ctx.ws, row) + ' · ' + notes(row)
      const usage = row.averageUsage && routineUsage(row.averageUsage)
      const waiting = row.readingWait && waitText(row.readingWait)
      const info = [waiting, usage, '→ ' + to].filter(Boolean)
      return `<button type="button" class="mec-fold-card sx-auto-row" data-sx-auto="${esc(row.routineId)}">
        <span class="row">${icon('clock', 15)}<strong class="truncate">${esc(builtinCopy(row))}</strong><span class="text-xs muted truncate">· ${esc(schedule)}</span></span>
        ${info.length === 1 ? `<span class="text-xs muted truncate">${esc(info[0])}</span>`
          : `<span class="text-xs muted">${info.map(esc).join('<br>')}</span>`}
      </button>`
    }).join('') || `<div class="text-xs muted">${t('setup_empty')}</div>`
  }

  function addButton(specId) {
    if (!writable() || !automationAgents(ctx.ws).some(row => !specId || row.specId === specId)) return ''
    return specId
      ? `<button type="button" class="btn-link" data-sx-auto="" data-auto-by="${esc(specId)}">${t('setup_new')}</button>`
      : `<button type="button" class="sx-add" data-sx-auto="">${icon('plus', 14)} ${t('auto_create')}</button>`
  }

  function automations() {
    return `<section class="sx-autos">
      ${group(t('auto_title'), t('auto_note'))}
      ${list()}
      ${addButton()}
    </section>`
  }

  function runOptions(specId, selected = '') {
    const targets = runTargets(ctx.ws, specId)
    const missing = selected && !targets.some(s => s.id === selected)
    return option('', t('auto_new_session'), selected) +
      (missing ? option(selected, t('auto_target_missing'), selected) : '') +
      targets.map(s => option(s.id, s.kind === 'worktree' ? [s.parent, s.name].filter(Boolean).join(' / ') : assistantName(specId), selected)).join('')
  }

  function scheduleFields(row) {
    if (row && row.kind !== 'cron') return field('auto_trigger', esc(when(row)))
    const expr = row?.scheduleExpr ?? '0 9 * * 1-5'
    const clock = clockSchedule(expr)
    const current = clock?.frequency ?? 'custom'
    const timeZone = row ? row.match?.timeZone : ui.data.me.profile.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone
    return `<div class="sx-auto-pair">
      ${field('auto_trigger', `<select class="inline-input" name="frequency">${['daily', 'weekdays', 'custom']
        .map(key => option(key, t('auto_' + key), current)).join('')}</select>`)}
      ${field('auto_clock', `<input type="time" class="inline-input" name="time" required value="${clock?.time ?? '09:00'}">`)}
      ${field('auto_when', `<input class="inline-input mono" name="scheduleExpr" required maxlength="120" value="${esc(expr)}">`)}
    </div>
    ${field('auto_zone', `<input class="inline-input" name="timeZone" ${timeZone ? 'required' : ''} maxlength="80" value="${esc(timeZone)}" placeholder="${t('auto_zone_default')}">`)}`
  }

  function editor(row, specId) {
    const plan = row?.plan
    const agent = row?.agentSpecId ?? specId ?? ctx.ws.chief.specId
    const agents = automationAgents(ctx.ws)
    const choices = agents.map(s => option(s.specId, assistantName(s.specId), agent)).join('')
    const missing = !agents.some(s => s.specId === agent)
    const to = plan?.resultsTo ?? { session: true, briefing: true }
    const chats = chatTargets(ctx.ws)
    const chatMissing = to.chat && !chats.some(s => s.id === to.chat)
    return `
      <div class="sx-auto-pair">
        ${field('setup_name', `<input class="inline-input" name="title" required maxlength="240" value="${esc(builtinCopy(row) ?? '')}" autofocus>`)}
        ${field('auto_who', plan && plan.origin !== 'owner' ? esc(nameOf(row)) :
          `<select name="agentSpecId" class="inline-input" required>${missing ? option('', t('auto_choose_agent'), '') : ''}${choices}</select>`)}
      </div>
      ${scheduleFields(row)}
      ${field('auto_instructions', `<textarea class="composer-textarea" name="instructions" rows="3" required>${esc(builtinCopy(row, 'body') ?? '')}</textarea>`)}
      ${field('auto_run_in', `<select name="runsIn" class="inline-input">${runOptions(agent, plan?.runsIn.sessionId)}</select>`)}
      <fieldset class="stack-sm sx-auto-targets">
        <legend>${t('auto_destinations')}</legend>
        <div class="row-wrap">
          ${check('session', 'auto_here', to.session)}
          ${check('briefing', 'auto_brief_line', to.briefing)}
        </div>
        ${field('auto_chat', `<select name="chat" class="inline-input">${option('', t('auto_no_chat'), to.chat ?? '')}
          ${chatMissing ? option(to.chat, t('auto_target_missing'), to.chat) : ''}
          ${chats.map(s => option(s.id, chatName(s), to.chat)).join('')}</select>`)}
        <span class="text-xs muted" data-auto-routing></span>
      </fieldset>
      ${check('silentWhenIdle', 'auto_silent', plan?.silentWhenIdle ?? true)}
      <div class="modal-foot"><button type="submit" class="btn-ink">${t('setup_save')}</button></div>`
  }

  function bindEditor(form, row, specId) {
    const fields = form.elements
    const update = () => {
      if (fields.frequency) {
        const custom = fields.frequency.value === 'custom'
        fields.time.disabled = fields.time.parentElement.hidden = custom
        fields.scheduleExpr.disabled = fields.scheduleExpr.parentElement.hidden = !custom
      }
      const note = form.querySelector('[data-auto-routing]')
      const block = chatBlock(ctx.ws, fields.agentSpecId?.value ?? row?.agentSpecId ?? specId ?? ctx.ws.chief.specId, row)
      fields.chat.disabled = Boolean(block) && !fields.chat.value
      note.textContent = block || (fields.chat.value ? t('auto_chat_notice') :
        fields.session.checked || fields.briefing.checked ? '' : t('auto_none'))
    }
    form.onchange = event => {
      if (event.target === fields.agentSpecId) {
        const id = fields.agentSpecId.value
        const selected = runTargets(ctx.ws, id).some(s => s.id === fields.runsIn.value) ? fields.runsIn.value : ''
        fields.runsIn.innerHTML = runOptions(id, selected)
      }
      update()
    }
    update()
  }

  function readingDetails(row) {
    if (!row.averageUsage && !row.readingWait) return ''
    return `<div class="stack-sm">
      ${row.readingWait ? `<strong data-auto-wait>${esc(waitText(row.readingWait))}</strong>` : ''}
      ${row.averageUsage ? `<div class="text-xs" data-auto-average>${esc(routineUsage(row.averageUsage, true))}</div>` : ''}
      ${writable() ? `<div class="row"><button type="button" class="btn-link" data-routine="receipt">${t('reading_open')}</button></div>
        <details class="sx-brief-history" data-auto-history>
          <summary>${t('auto_history')}</summary>
          <div class="stack-sm" data-auto-runs></div>
        </details>` : ''}
    </div>`
  }

  function bindHistory(form, row, open = false) {
    if (!writable() || (!row.averageUsage && !row.readingWait)) return
    const history = form.querySelector('[data-auto-history]')
    const runs = history.querySelector('[data-auto-runs]')
    history.ontoggle = async () => {
      if (!history.open || runs.ariaBusy === 'true' || !writable()) return
      runs.ariaBusy = 'true'
      runs.textContent = t('desk_detail_loading')
      try {
        const { items } = await ctx.apiGet('/core/routines/' + encodeURIComponent(row.routineId) + '/runs')
        if (!history.isConnected || !writable()) return
        runs.innerHTML = items.map(run => {
          const { time, state, usage } = runDetails(run)
          return `<div class="sx-item" data-auto-run="${esc(run.state)}">
            <div class="sx-item-title">${esc(state)}<time class="text-xs muted">${esc(time)}</time></div>
            ${usage ? `<span class="text-xs muted">${esc(usage)}</span>` : ''}
          </div>`
        }).join('') || t('auto_history_empty')
      } catch {
        runs.textContent = t('auto_history_failed')
      } finally {
        runs.ariaBusy = 'false'
      }
    }
    if (open) history.open = true
  }

  function details(row) {
    const action = (name, label, cls = 'btn-pill') => `<button type="button" class="${cls}" data-routine="${name}">${t(label)}</button>`
    const controls = writable() ? `<div class="row-wrap">
        ${row.plan && row.plan.origin !== 'pack' ? action('edit', 'setup_edit') : ''}
        ${row.state === 'active' ? action('pause', 'auto_pause') : action('resume', 'auto_resume')}
        ${row.plan ? action('run', 'auto_run', 'btn-ink') : ''}
        ${row.plan?.origin === 'owner' ? action('confirm', 'auto_delete', 'btn-link sx-auto-delete') : ''}
      </div>` : `<span class="text-xs muted">${t('auto_local_only')}</span>`
    const target = row.plan?.runsIn.sessionId
    return `<div class="text-xs muted">${esc(nameOf(row))} · ${esc(when(row))} · ${t('auto_state_' + row.state)}</div>
      ${row.plan ? `<div class="sx-auto-text">${esc(builtinCopy(row, 'body'))}</div>
        <div class="text-xs">${t('auto_run_in')} · ${target ? esc(ctx.ws.sessions.find(s => s.id === target)?.name ?? t('auto_target_missing')) : t('auto_new_session')}</div>` : ''}
      <div class="text-xs">→ ${esc(destinations(ctx.ws, row))}${row.plan?.silentWhenIdle ? ' · ' + t('auto_silent') : ''}</div>
      <div data-auto-reading ${row.readingWait || row.averageUsage ? '' : 'hidden'}>${readingDetails(row)}</div>
      ${controls}`
  }

  function automation(id, specId) {
    let row = id ? ctx.ws.automations?.find(r => r.routineId === id) : null
    if (id && !row) return ctx.error(t('auto_unavailable'))
    if (!row && !writable()) return ctx.error(t('auto_local_only'))
    const modal = settingsModal(esc(builtinCopy(row) ?? t('auto_create')), '')
    modal.dataset.automation = ''
    const form = modal.querySelector('form')
    let mode
    function render(next) {
      mode = next
      let body
      if (mode === 'view') body = details(row)
      else if (mode === 'confirm') {
        body = `<p>${t('auto_delete_confirm')}</p>
          <div class="modal-foot"><button type="button" class="btn-pill" data-routine="view">${t('btn_cancel')}</button>
          <button type="button" class="btn-ink" data-routine="delete">${t('auto_delete')}</button></div>`
      } else body = editor(row, specId)
      form.innerHTML = `<fieldset class="stack-md sx-auto-fields">${body}</fieldset>
        <div role="alert"></div><div role="status" class="sx-auto-text"></div>`
      if (mode === 'edit' || mode === 'create') bindEditor(form, row, specId)
      if (mode === 'view') bindHistory(form, row)
      form.querySelector('[autofocus], button')?.focus()
    }
    async function submit(action) {
      if (form.ariaBusy === 'true') return
      const values = Object.fromEntries(new FormData(form))
      if (row?.plan?.origin === 'builtin') {
        if (values.title === builtinCopy(row)) values.title = row.title
        if (values.instructions === builtinCopy(row, 'body')) values.instructions = row.plan.instructions
      }
      const fields = form.querySelector('fieldset')
      const status = form.querySelector('[role=status]')
      const error = form.querySelector('[role=alert]')
      fields.disabled = true
      form.ariaBusy = 'true'
      error.textContent = ''
      status.textContent = t(action === 'run' ? 'auto_running' : 'auto_saving')
      try {
        const outcome = await ctx.apiPost('/desk/routines', { action, id, values })
        if (action === 'run') {
          status.textContent = outcome.state === 'waiting' ? waitText(outcome.readingWait)
            : outcome.state === 'idle' ? t('auto_idle') : outcome.result || t('auto_completed')
        } else modal.close()
        await ctx.refresh()
        if (action === 'run' && modal.open) {
          row = ctx.ws.automations?.find(r => r.routineId === id) ?? row
          const wasOpen = form.querySelector('[data-auto-history]')?.open
          const reading = form.querySelector('[data-auto-reading]')
          reading.hidden = !row.readingWait && !row.averageUsage
          reading.innerHTML = readingDetails(row)
          bindHistory(form, row, wasOpen)
          if (outcome.state === 'waiting' && row.readingWait) status.textContent = ''
        }
        if (action === 'run' && outcome.state === 'completed' && modal.open) {
          const reply = ctx.ws.automationResults?.find(r => r.routineId === id && r.session && r.at >= outcome.triggeredAt)
          if (reply) {
            const open = document.createElement('button')
            open.type = 'button'
            open.className = 'btn-link sx-card-link'
            open.textContent = t('session_open')
            open.onclick = () => { modal.close(); ctx.openSession(reply.sessionId) }
            status.append(document.createElement('br'), open)
          }
        }
      } catch (e) {
        status.textContent = ''
        error.textContent = e.message || t('auto_unconfirmed')
      } finally {
        fields.disabled = false
        form.ariaBusy = 'false'
      }
    }
    form.onsubmit = event => {
      event.preventDefault()
      if (mode === 'edit' || mode === 'create') void submit(mode)
    }
    form.onclick = event => {
      const action = event.target.closest('[data-routine]')?.dataset.routine
      if (!action || form.ariaBusy === 'true') return
      if (action === 'receipt') {
        modal.close()
        ctx.settings('models')
        return
      }
      if (['view', 'edit', 'confirm'].includes(action)) render(action)
      else void submit(action)
    }
    render(row ? 'view' : 'create')
  }
  return { automations, automation, list, addButton }
}
