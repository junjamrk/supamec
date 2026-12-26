import { catalogCopy, t } from './i18n.js'
import { scopeName } from './session-view.js'
import { automationControls } from './automation-ui.js'

const specs = '/core/harness/specs'
const specPath = id => specs + '/' + encodeURIComponent(id)

const externalPrograms = new Set(['codex', 'claude', 'opencode', 'acp', 'pty', 'microvm'])
function isExternalCli(runtimeId) {
  const id = runtimeId.trim().toLowerCase()
  const colon = id.indexOf(':')
  if (colon > 0 && colon < id.length - 1) {
    return externalPrograms.has(id.slice(0, colon)) || isExternalCli(id.slice(colon + 1))
  }
  return externalPrograms.has(id.split('-', 1)[0])
}

export function assistantControls(ctx) {
  const { $, ui, esc, state, text, assistantName, openInfo, apiGet, apiPost, apiWrite, refresh, run } = ctx
  const info = () => $('info-body')
  const option = (id, label, selected) => `<option value="${esc(id)}" ${id === selected ? 'selected' : ''}>${text(label)}</option>`
  const field = (label, html) => `<label class="stack-sm text-xs"><strong>${t(label)}</strong>${html}</label>`
  const input = (name, value = '', extra = '') => `<input class="inline-input" name="${name}" value="${esc(value)}" ${extra}>`
  const canEdit = () => ui.data.connection?.mode === 'local' && ui.data.can?.specs
  const editButton = (name, label) => canEdit() ? `<button class="btn-link" data-sx-edit="${name}">${t(label)}</button>` : ''

  function target(id) {
    const spec = ctx.ws.setups[id]?.spec
    if (!canEdit() || !spec) throw Error(t('session_locked'))
    return specPath(spec.specId)
  }

  function closeSetup() {
    state.setup = null
    $('sx-setup')?.remove()
  }

  async function openSetup(id) {
    const preset = !ctx.ws.sessionsAvailable && ui.data.runtime.runtimes.find(r => r.id === id)?.preset
    state.setup = Object.hasOwn(ctx.ws.setups, id) ? id : preset
    if (!Object.hasOwn(ctx.ws.setups, state.setup)) {
      closeSetup()
      return ctx.error(t('session_unavailable'))
    }
    const sheet = renderSetup()
    const specId = ctx.ws.setups[state.setup]?.spec?.specId
    if (!specId) return
    const scoped = await apiGet('/core/routines?by=' + encodeURIComponent(specId)).catch(() => null)
    if (!sheet?.isConnected || !scoped?.items) return
    const current = ctx.ws.automations?.filter(r => r.agentSpecId === specId)
    const assigned = scoped.items.filter(r => r.agentSpecId === specId)
    if (current?.length !== assigned.length || assigned.some((r, i) =>
      r.routineId !== current[i].routineId || r.updatedAt !== current[i].updatedAt)) await refresh()
  }

  const { automations, automation, list, addButton } = automationControls(ctx)

  function scopeControl(s) {
    if (!canEdit()) return text(scopeName(s.scope))
    const limited = s.spec && isExternalCli(s.spec.runtimeId)
    const choices = ['owner', 'work', 'run', 'none'].map(key => {
      const disabled = limited && key === 'owner' ? ' disabled aria-describedby="sx-scope-limit"' : ''
      return `<button data-sx-scope="${key}" class="${s.scope === key ? 'active' : ''}"${disabled}>${scopeName(key)}</button>`
    })
    const note = limited ? `<div id="sx-scope-limit" class="text-xs muted">${t('assistant_cli_scope_limit')}</div>` : ''
    return `<div class="pill-switch compact">${choices.join('')}</div>` + note
  }

  const isWritablePermission = perm => ['accept_edits', 'ask', 'full_access'].includes(perm)

  function permissionControl(s) {
    const perm = s.spec?.workspacePermission ?? s.workspacePermission ?? 'read_only'
    const writable = isWritablePermission(perm)
    if (!canEdit() || !s.spec) return esc(t(writable ? 'setup_perm_worktree' : 'setup_perm_readonly'))
    return `<div class="pill-switch compact">
      <button type="button" data-sx-perm="read_only" class="${!writable ? 'active' : ''}">${esc(t('setup_perm_readonly'))}</button>
      <button type="button" data-sx-perm="accept_edits" class="${writable ? 'active' : ''}">${esc(t('setup_perm_worktree'))}</button>
    </div>`
  }

  function turnLimitsRow(s) {
    if (!canEdit() || !s.spec) return ''
    const b = s.spec.budget ?? {}
    const stepsVal = Number.isSafeInteger(b.maxTurns) ? String(b.maxTurns) : ''
    const tokensVal = Number.isSafeInteger(b.maxTokens) ? String(b.maxTokens) : ''
    const origTimeoutMs = Number.isSafeInteger(b.timeoutMs) ? b.timeoutMs : null
    const secVal = origTimeoutMs !== null ? String(origTimeoutMs / 1000) : ''
    return `<form class="sx-setup-row stack-sm" data-turn-limits>
      <h5><span>${t('setup_turn_limits')}</span>
        <button type="button" class="btn-link" data-limits-reset>${t('setup_limit_restore')}</button></h5>
      <div class="row-wrap" style="gap:8px">
        <label class="stack-sm text-xs" style="flex:1">${t('setup_limit_steps')}
          <input name="maxTurns" class="inline-input" type="text" inputmode="numeric" value="${esc(stepsVal)}">
        </label>
        <label class="stack-sm text-xs" style="flex:1">${t('setup_limit_tokens')}
          <input name="maxTokens" class="inline-input" type="text" inputmode="numeric" value="${esc(tokensVal)}">
        </label>
        <label class="stack-sm text-xs" style="flex:1">${t('setup_limit_seconds')}
          <input name="timeoutSec" class="inline-input" type="text" inputmode="decimal" data-orig-sec="${esc(secVal)}" data-orig-ms="${esc(origTimeoutMs ?? '')}" value="${esc(secVal)}">
        </label>
      </div>
      <div class="between"><span role="status" class="text-xs muted" data-limits-status></span>
        <button type="submit" class="btn-ink-sm">${t('setup_limit_save')}</button></div>
    </form>`
  }

  function renderSetup() {
    const old = $('sx-setup')
    const scroll = old?.querySelector('.sx-setup-body')?.scrollTop || 0
    old?.remove()
    const id = state.setup
    if (!id) return
    const s = ctx.ws.setups[id]
    if (!s) return closeSetup()
    const specId = s.spec?.specId
    const row = (title, body, action = '') => `<section class="sx-setup-row"><h5><span>${t(title)}</span>${action}</h5>${body}</section>`
    const el = document.createElement('aside')
    el.id = 'sx-setup'
    el.className = 'sx-setup'
    el.setAttribute('aria-label', t('setup_title'))
    el.innerHTML = `
      <div class="sx-setup-head">
        <div><div class="sx-setup-title">${t('setup_title')} · ${esc(assistantName(id))}</div><div class="text-xs muted">${t('setup_note')}</div></div>
        <button class="btn-pill" data-sx-setup-close>${t('setup_close')}</button>
      </div>
      <div class="sx-setup-body">
        ${row('setup_program', `<div>${text(s.program)}</div>`, editButton('program', 'setup_change'))}
        ${row('setup_model', `<div>${text(s.model)}</div>`, editButton('model', 'setup_change'))}
        ${row('setup_description', `<div>${text(s.spec?.description || s.description) || `<span class="muted">${t('setup_empty')}</span>`}</div>`, editButton('description', 'setup_edit'))}
        ${row('setup_permission', permissionControl(s))}
        ${row('setup_brief', `<div>${text(s.brief)}</div>`, editButton('brief', 'setup_edit'))}
        ${turnLimitsRow(s)}
        ${row('setup_skills', `<div>${text(s.skills)}</div>`, s.spec ? editButton('skills', 'setup_edit') : `<button class="btn-link" data-sx-brain-open="skills">${t('setup_choose')}</button>`)}
        ${row('setup_scope', scopeControl(s), specId && canEdit() ? `<button class="btn-link" data-docs-note="${esc(specId)}">${t('docs_notes')} →</button>` : '')}
        ${row('level_title', ctx.eagerBar('asst:' + id, { label: t('setup_eager'), inherit: true }))}
        ${row('auto_title', specId ? list(specId) : t('setup_empty'), specId ? addButton(specId) : '')}
        ${s.spec ? editButton('history', 'setup_history') : ''}
      </div>`
    document.body.appendChild(el)
    el.querySelectorAll('[data-sx-perm]').forEach(btn => {
      btn.onclick = () => void run(() => patch(id, { workspacePermission: btn.dataset.sxPerm }))
    })
    const limitsForm = el.querySelector('[data-turn-limits]')
    if (limitsForm) {
      limitsForm.querySelector('[data-limits-reset]')?.addEventListener('click', () => {
        limitsForm.elements.maxTurns.value = ''
        limitsForm.elements.maxTokens.value = ''
        limitsForm.elements.timeoutSec.value = ''
      })
      limitsForm.onsubmit = ev => {
        ev.preventDefault()
        const statusEl = limitsForm.querySelector('[data-limits-status]')
        if (statusEl) statusEl.textContent = ''
        const rawTurns = limitsForm.elements.maxTurns.value.trim()
        const rawTokens = limitsForm.elements.maxTokens.value.trim()
        const secEl = limitsForm.elements.timeoutSec
        const rawSec = secEl.value.trim()

        if ((rawTurns !== '' && !/^[1-9]\d*$/u.test(rawTurns)) ||
            (rawTokens !== '' && !/^[1-9]\d*$/u.test(rawTokens)) ||
            (rawSec !== '' && !/^\d+(?:\.\d+)?$/u.test(rawSec))) {
          if (statusEl) statusEl.textContent = t('source_invalid')
          return
        }

        const existing = s.spec?.budget && typeof s.spec.budget === 'object' ? { ...s.spec.budget } : {}
        delete existing.maxTurns
        delete existing.maxTokens
        delete existing.timeoutMs
        const next = { ...existing }
        if (rawTurns !== '') {
          next.maxTurns = Math.min(100_000, Number(rawTurns))
        }
        if (rawTokens !== '') {
          next.maxTokens = Math.min(100_000_000, Number(rawTokens))
        }
        if (rawSec !== '') {
          if (rawSec === secEl.dataset.origSec && secEl.dataset.origMs !== '') {
            next.timeoutMs = Number(secEl.dataset.origMs)
          } else {
            const sec = Number(rawSec)
            if (!Number.isFinite(sec) || sec <= 0) {
              if (statusEl) statusEl.textContent = t('source_invalid')
              return
            }
            next.timeoutMs = Math.min(2_147_483_000, Math.max(1000, Math.round(sec * 1000)))
          }
        }
        void run(() => patch(id, { budget: Object.keys(next).length ? next : null }))
      }
    }
    el.querySelector('.sx-setup-body').scrollTop = scroll
    return el
  }

  async function patch(id, changes) {
    await apiWrite('PATCH', target(id), changes)
    await refresh()
  }

  function form(title, html, submit, label = 'setup_save') {
    closeSetup()
    openInfo(title, `<form class="stack-sm">${html}<button class="btn-ink" type="submit">${t(label)}</button></form>`)
    const form = info().querySelector('form')
    form.onsubmit = event => {
      event.preventDefault()
      const button = form.querySelector('[type="submit"]')
      if (button.disabled) return
      button.disabled = true
      void run(async () => {
        try {
          await submit(Object.fromEntries(new FormData(form)))
          if (form.isConnected) $('modal-info').classList.add('hidden')
        } finally {
          button.disabled = false
        }
      })
    }
    form.querySelector('input,textarea,select')?.focus()
  }

  function programOptions(selected, chief = false) {
    const programs = new Set((ui.data.runtime.programs ?? []).filter(p => p.auth === 'ok' && p.id.startsWith('acp:')).map(p => p.id))
    if (!chief) programs.add('default')
    if (selected) programs.add(selected)
    return [...programs].map(id => {
      const provider = /^(?:acp:)?provider:(.+)$/u.exec(id)?.[1]
      const label = provider ? ctx.ws.models.find(p => p.id === provider)?.name || t('settings_provider')
        : ['internal', 'default'].includes(id) ? t('setup_program_default') : id
      return option(id, label, selected)
    }).join('')
  }

  function modelField(selected = '', runtimeId = '') {
    const choices = ctx.ws.models.filter(m => runtimeId === 'acp:provider:' + m.id || runtimeId === 'provider:' + m.id)
      .flatMap(m => m.modelIds.map(id => option(id, m.name + ' · ' + id, selected)))
    return field('setup_model', input('model', selected, 'list="sx-models" maxlength="160"') +
      `<datalist id="sx-models">${choices.join('')}</datalist>`)
  }

  const descriptionField = (desc = '') => field('setup_description', `<textarea class="composer-textarea" name="description" rows="2" maxlength="600" placeholder="${esc(t('setup_description_ph'))}">${esc(desc)}</textarea>`)
  const permissionField = (perm = 'read_only') => {
    const selected = isWritablePermission(perm) ? 'accept_edits' : 'read_only'
    return field('setup_permission', `<select class="inline-input" name="workspacePermission">
      ${option('read_only', t('setup_perm_readonly'), selected)}
      ${option('accept_edits', t('setup_perm_worktree'), selected)}
    </select>`)
  }
  const briefField = (prompt = '') => field('setup_brief', `<textarea class="composer-textarea" name="systemPrompt" rows="5" maxlength="16000">${esc(prompt)}</textarea>`)
  function launchHelp() {
    const programs = ui.data.runtime.discovered ?? []
    if (!programs.length) return ''
    return `<details class="stack-sm text-xs">
      <summary>${t('setup_local_programs', { n: programs.length })}</summary>
      <p>${t('setup_local_instructions')}</p>
      <p>${programs.map(p => esc(p.label)).join(' · ')}</p>
    </details>`
  }

  const programField = options => field('setup_program', `<select class="inline-input" name="runtimeId" required>${options}</select>`) + launchHelp()

  /** The assistants that are already here and wait to be added to the left side. */
  function offeredAssistants() {
    const rows = ctx.ws.sessions.filter(row => row.listed === false)
    return rows.length ? `<div class="stack-sm text-xs"><strong>${t('assistant_offered')}</strong><div class="row-wrap">${rows.map(row =>
      `<button type="button" class="btn-pill" data-sx-list="${esc(row.id)}">+ ${text(catalogCopy(row.title))}</button>`).join('')}</div></div>` : ''
  }

  function newAssistant() {
    if (!canEdit()) return ctx.error(t('session_locked'))
    const options = programOptions()
    if (!options) return openInfo(t('setup_new_assistant'), t('setup_not_ready') + launchHelp())
    form(t('setup_new_assistant'), field('setup_name', input('name', '', 'required maxlength="120"')) +
      programField(options) + modelField() + descriptionField() + permissionField() + briefField() + offeredAssistants(), async data => {
      const { spec } = await apiPost(specs, { ...data, role: data.name, memoryScope: 'work', autonomy: 'ask' })
      await refresh()
      openSetup(spec.specId)
    })
  }

  async function editSkills(id, title) {
    const spec = ctx.ws.setups[id]?.spec
    if (!canEdit() || !spec) throw Error(t('session_locked'))
    const { items, assistants } = await apiGet('/core/skills')
    if (state.setup !== id) return
    const target = assistants.find(a => a.specId === spec.specId)
    if (!target) throw Error(t('session_unavailable'))
    closeSetup()
    const deleted = (spec.skills ?? []).filter(name => !items.some(skill => skill.name === name))
    const rows = [
      ...items.map(skill => ({ ...skill, enabled: skill.enabledFor.includes(target.specId) })),
      ...deleted.map(name => ({ name, description: t('skill_missing'), revision: 'missing', enabled: true })),
    ]
    const body = rows.map((skill, i) => {
      const { enabled, name, description } = skill
      return ctx.item({
        title: `<span class="mono">${text(name)}</span>`, desc: text(description),
        meta: text(skill.path),
        actions: `<button type="button" role="switch" aria-checked="${enabled}" aria-label="${esc(name)}"
          class="pc-switch ${enabled ? 'on' : ''}" data-grant="${i}"><span class="pc-switch-knob"></span></button>`,
      })
    }).join('')
    openInfo(title + ' · ' + t('setup_skills'), `<p class="text-xs">${t('skill_access_note')}</p>${body || t('brain_empty')}`)
    const buttons = [...info().querySelectorAll('[data-grant]')]
    for (const button of buttons) {
      button.onclick = () => run(async () => {
        if (button.disabled) return
        const skill = rows[Number(button.dataset.grant)]
        for (const el of buttons) el.disabled = true
        try {
          const result = await apiWrite('PATCH', '/core/skills/' + encodeURIComponent(skill.name), {
            specId: target.specId, enabled: !skill.enabled,
            expectedRevision: target.revision, skillRevision: skill.revision,
          })
          target.revision = result.revision
          skill.enabled = result.skills.includes(skill.name)
          button.setAttribute('aria-checked', String(skill.enabled))
          button.classList.toggle('on', skill.enabled)
          await refresh()
        } finally {
          for (const el of buttons) el.disabled = !rows[Number(el.dataset.grant)].path &&
            !rows[Number(el.dataset.grant)].enabled
        }
      })
    }
  }

  async function edit(key) {
    const id = state.setup
    const s = ctx.ws.setups[id]
    const title = t('setup_title') + ' · ' + assistantName(id)
    if (key === 'skills') return editSkills(id, title)
    if (key === 'history') {
      const url = target(id)
      const { items } = await apiGet(url + '/revisions')
      const revisions = items.toSorted((a, b) => b.revision - a.revision)
      if (id !== state.setup) return
      if (revisions.length < 2) {
        closeSetup()
        return openInfo(title, t('setup_no_history'))
      }
      return form(title, field('setup_history', `<select class="inline-input" name="revision">${revisions.slice(1).map(({ revision, spec }) =>
        option(revision, 'v' + revision + ' · ' + [spec.name, spec.runtimeId, spec.model, spec.systemPrompt.slice(0, 70)].filter(Boolean).join(' · '))).join('')}</select>`),
      async data => {
        await apiPost(url + '/rollback', { revision: Number(data.revision), expectedRevision: revisions[0].revision })
        await refresh()
        openSetup(id)
      }, 'setup_revert')
    }
    const fields = {
      program: () => programField(programOptions(s.spec?.runtimeId, s.spec?.role === 'chief')),
      model: () => modelField(s.spec?.model, s.spec?.runtimeId),
      description: () => descriptionField(s.spec?.description ?? ''),
      brief: () => briefField(s.spec?.systemPrompt),
    }
    form(title, fields[key](), async data => {
      if (key === 'program' && data.runtimeId !== s.spec?.runtimeId) data.model = ''
      await patch(id, data)
      openSetup(id)
    })
  }

  return { patch, openSetup, closeSetup, renderSetup, automations, automation, edit, newAssistant }
}
