import { describeReplay, learning, rollbackSkill } from './learning-ui.js'
import { t, isEn } from './i18n.js'

const TABS = [
  ['you', 'brain_you', aboutYou],
  ['knowledge', 'brain_knowledge', knowledge],
  ['skills', 'brain_skills', skills],
  ['learning', 'brain_learning', learning],
]
const SOURCES = [
  ['all', 'brain_source_all'],
  ['shared', 'brain_source_shared', 'badge-neutral'],
  ['cli', 'brain_source_cli', 'badge-neutral'],
  ['repo', 'brain_source_repo', 'badge-purple'],
  ['learned', 'brain_source_learned', 'badge-green'],
  ['pack', 'brain_source_pack', 'badge-warn'],
]
const KNOWLEDGE = [
  ['people', 'brain_people', 'brain_people_note'],
  ['projects', 'brain_projects', 'brain_projects_note'],
  ['materials', 'brain_materials', 'brain_materials_note'],
]
const MEMORY_LIMIT = 2000

function empty() {
  return `<div class="text-xs muted">${t('brain_empty')}</div>`
}

const loadFailure = label => t('brain_load_failed', { section: t(label) })

function aboutYou(ctx, { you = {}, failed = {} }, { memory, action, failure }) {
  const { text, group, item, badge } = ctx
  const identity = you.identityId ? memory(you.identityId, 'edit', 'brain_edit_identity')
    : !failed.memory && ctx.ui.data.connection?.mode === 'local' && ctx.ui.data.can?.memory
      ? action('brain_edit_identity', button => editMemory(ctx, button, { text: '' })) : ''
  const preferenceError = failed.preferences ? failure('brain_preferences') : ''
  const learnedTitle = group(t('brain_learned'), t('brain_learned_note'))
  const learned = preferenceError + (you.learned ?? []).map(row => item({
    badge: badge('badge-green', text(row.kind)),
    title: text(row.title),
    meta: text(row.meta),
    actions: row.preferenceId ? action('brain_incorrect', async () => {
      await ctx.apiPost('/core/preferences/' + encodeURIComponent(row.preferenceId) + '/retract', {})
      await ctx.refresh()
    }) : memory(row.id, 'delete', 'brain_incorrect'),
  })).join('')
  if (failed.memory) return failure('mec_chip_memory') + (learned ? learnedTitle + learned : '')
  const told = (you.told ?? []).map(row => item({
    badge: badge('badge-neutral', text(row.kind)),
    title: text(row.title),
    meta: text(row.meta),
    actions: memory(row.id, 'edit', 'brain_edit') + memory(row.id, 'delete', 'brain_forget'),
  })).join('')
  // Core's outbound red lines (core/outbound/intent-policy.ts) are fixed code, not memory, so they render as one constant row.
  const rule = item({ badge: badge('badge-warn', t('brain_rule')), title: t('settings_rule_title'), meta: t('brain_rule_meta') })
  return `
    <article class="mec-focus-card">
      <div class="between"><div class="row">${badge('badge-purple', t('brain_identity'))}<strong>${t('brain_who')}</strong></div>${identity}</div>
      <div class="text-sm leading">${text(you.identity) || t('brain_empty')}</div>
      <div class="text-xs muted">${t('brain_owner_only')}</div>
    </article>
    ${learnedTitle}
    ${learned || empty()}
    ${group(t('brain_told'))}
    ${told}${rule}`
}

function knowledge({ ws, group, item, badge, text, esc }, { knowledge = {} }) {
  const sessions = new Set((ws?.sessions ?? []).map(s => s.id))
  return KNOWLEDGE.map(([key, label, note]) => {
    const rows = (knowledge[key] ?? []).map(row => item({
      title: text(row.title),
      badge: row.scope ? badge('badge-neutral', text(row.scope)) : '',
      desc: text(row.desc),
      meta: text(row.meta),
      actions: sessions.has(row.sessionId)
        ? `<button class="btn-link" data-sx-session="${esc(row.sessionId)}">${t('brain_open_session')}</button>` : '',
    })).join('')
    return group(t(label), t(note)) + (rows || empty())
  }).join('')
}

const proof = row => [describeReplay(row) || t('skill_verified'), row?.canUndo && t('brain_undoable')].filter(Boolean).join(' · ')

function skills(ctx, brain, { action }) {
  const { ws, state, item, badge, text, openInfo } = ctx
  const list = ws?.skills ?? []
  const selected = SOURCES.some(([id]) => id === state.skillSrc) ? state.skillSrc : 'all'
  const filters = SOURCES.map(([id, key]) => {
    const count = id === 'all' ? '' : `<i>${list.filter(s => s.src === id).length}</i>`
    return `<button class="sx-chip ${id === selected ? 'on' : ''}" data-sx-skill-src="${id}">${t(key)}${count}</button>`
  }).join('')
  const folders = [...new Set(list.filter(s => s.src !== 'pack').map(s => text(s.where)).filter(Boolean))]
  const showFolders = () => openInfo(t('brain_folders'), `<p>${t('brain_locations')}</p>` +
    folders.map(path => `<div class="mono">${path}</div>`).join(''))
  const rows = list.filter(s => selected === 'all' || s.src === selected).map(s => {
    const source = SOURCES.find(([id]) => id === s.src)
    const details = {
      title: `<span class="mono">${text(s.name)}</span>`,
      badge: badge(source?.[2] ?? 'badge-neutral', source ? t(source[1]) : text(s.src)),
      desc: text(s.desc),
      meta: [s.who && t('brain_usage', { who: text(s.who) }), s.where && `<span class="mono">${text(s.where)}</span>`]
        .filter(Boolean).join(' · ') + (s.source === 'learned' ? `<br>${proof(brain.learning?.items?.find(row => row.generationId === s.revision))}` : ''),
    }
    return item({
      ...details,
      actions: (s.share ? action('brain_share', null, 'brain_skill_readonly') : '') +
        (s.src === 'learned' ? rollbackSkill(ctx, action, s) : '') +
        action('brain_view', () => openInfo(t('brain_skills'), item(details))),
    })
  }).join('')
  return `
    <div class="mec-fold-card sx-note"><span>${t('brain_skills_note')}</span><span class="row-wrap">${action('brain_install', null, 'brain_skill_readonly')}${action('brain_folders', folders.length ? showFolders : null, 'brain_empty')}</span></div>
    <div class="sx-chips">${filters}</div>
    ${rows || empty()}`
}

function inspector({ side, esc, text, assistantName }, { readers = [] }) {
  const rows = readers.map(({ id, scope }) => `
    <li><span>${esc(assistantName(id))}<small> · ${text(scope)}</small></span><button class="btn-link" data-sx-setup="${esc(id)}">${t('brain_change')}</button></li>`).join('')
  return side(t('brain_readers'), rows ? `<ul class="sx-links">${rows}</ul>` : empty()) +
    side(t('brain_scopes'), `<p><b>${t('brain_you')}</b>${t('brain_you_scope')}<br><b>${t('brain_knowledge')}</b>${t('brain_knowledge_scope')}<br><b>${t('brain_assistant_notes')}</b>${t('brain_notes_scope')}</p>`) +
    side(t('brain_location'), `<p>${t('brain_storage')}</p>`)
}

function counters({ ws, pill, esc }, { summary = {}, you = {}, knowledge = {}, learning = {}, failed = {} }) {
  const count = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback
  const about = count(summary.about, (you.learned?.length ?? 0) + (you.told?.length ?? 0))
  const pages = count(summary.pages, KNOWLEDGE.reduce((n, [key]) => n + (knowledge[key]?.length ?? 0), 0))
  const skills = ws?.skills?.length ?? count(summary.skills, 0)
  const candidates = count(summary.candidates, learning.verifying?.length ?? 0)
  const total = (key, n) => pill(t(key, { n: `<strong>${esc(n)}</strong>` }))
  const unavailable = label => pill(loadFailure(label), 'amber')
  const stats = [
    failed.memory || failed.preferences ? unavailable('brain_you') : total('brain_about_count', about),
    failed.knowledge ? unavailable('brain_knowledge') : total(pages === 1 ? 'brain_one_page' : 'brain_page_count', pages),
    failed.skills ? unavailable('brain_skills') : total(skills === 1 ? 'brain_one_skill' : 'brain_skill_count', skills),
    failed.learning ? unavailable('brain_learning') :
      pill(t(candidates === 1 ? 'brain_one_candidate' : 'brain_candidate_count', { n: esc(candidates) }), candidates ? 'amber' : ''),
  ]
  return `<div class="row-wrap">${stats.join('')}</div>`
}

function searchResults({ item, esc, group }, { sections = [], claims = [], anchors = [], conflicts = [], abstention }) {
  if (abstention?.reason === 'revoked_or_superseded') return `<p>${t('brain_outdated')}</p>`
  if (abstention?.abstain && !conflicts.length) return `<p>${t('brain_no_matches')}</p>`
  const claimRow = ({ claim }) => item({
    title: [claim.subjectId, claim.predicate].filter(Boolean).map(esc).join(' · '),
    desc: esc(typeof claim.value === 'string' ? claim.value : claim.valueJson),
    meta: esc(claim.sourceRef),
  })
  const disputed = conflicts.flatMap(conflict => conflict.claims)
  const ids = new Set(disputed.map(hit => hit.claim.claimId))
  const results = [
    ...sections.map(s => item({
      title: [s.title, s.sectionTitle].filter(Boolean).map(esc).join(' · '),
      desc: esc(s.sectionContent), meta: esc(s.sourceRef || s.slug),
    })),
    ...claims.filter(({ claim }) => claim.status === 'active' && !ids.has(claim.claimId)).map(claimRow),
    ...anchors.filter(({ anchor, verification }) =>
      ['verified', 'healed'].includes(verification?.status ?? anchor.verifyStatus)).map(({ anchor, verification }) => item({
        title: esc(verification?.healedFilePath || anchor.filePath),
        desc: esc(anchor.quote), meta: esc(anchor.discourseRef || anchor.repo),
      })),
  ]
  if (disputed.length) results.unshift(group(t('brain_conflict')), ...disputed.map(claimRow))
  return results.join('') || `<p>${t('brain_no_matches')}</p>`
}

async function writeMemory(ctx, body) {
  if (ctx.ws.brain?.failed?.memory) throw new Error(loadFailure('mec_chip_memory'))
  if (ctx.ui.data?.can?.memory === false) throw new Error(t('brain_no_write'))
  if (body.id && !ctx.ui.data?.me?.memorySentences?.some(s => s.id === body.id && s.record?.key)) {
    throw new Error(t('brain_stale'))
  }
  const result = await ctx.apiPost('/desk/me/memory', body)
  await ctx.refresh()
  if (result?.queued || result?.applied === false) ctx.openInfo(t('brain_title'), `<p>${t('brain_queued')}</p>`)
}

function editMemory(ctx, button, sentence) {
  const card = button.closest('.sx-item, .mec-focus-card')
  const existing = card.querySelector('textarea')
  if (existing) return existing.focus()
  const editor = document.createElement('form')
  editor.className = 'stack-sm'
  editor.innerHTML = `
    <textarea class="composer-textarea" aria-label="${ctx.esc(t('brain_edit_memory'))}" rows="3" required></textarea>
    <div class="row"><button class="btn-ink-sm" type="submit">${t('brain_save')}</button>
      <button class="btn-link" type="button">${t('brain_cancel')}</button></div>`
  const input = editor.querySelector('textarea')
  input.value = sentence.text
  const save = editor.querySelector('[type="submit"]')
  const cancel = editor.querySelector('[type="button"]')
  cancel.addEventListener('click', () => { editor.remove(); button.focus() })
  editor.addEventListener('submit', event => {
    event.preventDefault()
    const text = input.value.trim()
    if (!text || text.length > MEMORY_LIMIT) return ctx.error(t('brain_memory_length', { max: MEMORY_LIMIT }))
    if (save.disabled) return
    ctx.run(async () => {
      save.disabled = cancel.disabled = input.readOnly = true
      try {
        await writeMemory(ctx, sentence.id ? { action: 'edit', id: sentence.id, text } : { action: 'identity', text })
        editor.remove()
      } finally {
        save.disabled = cancel.disabled = input.readOnly = false
      }
    })
  })
  card.append(editor)
  input.focus()
}

function controls(ctx) {
  const handlers = []
  function action(label, handler, reason) {
    if (!handler) return `<button class="btn-link" disabled title="${ctx.esc(t(reason))}">${t(label)}</button>`
    const index = handlers.length
    handlers.push(handler)
    return `<button class="btn-link" data-sx-brain-action="${index}">${t(label)}</button>`
  }
  function failure(label) {
    return `<div class="mec-fold-card sx-note" role="alert"><span>${loadFailure(label)}</span>${action('brain_retry', () => ctx.refresh())}</div>`
  }
  const records = new Map((ctx.ui.data?.me?.memorySentences ?? []).filter(s => s.id && s.record?.key).map(s => [s.id, s]))
  function memory(id, operation, label) {
    const sentence = records.get(id)
    if (ctx.ui.data?.can?.memory === false) return action(label, null, 'brain_no_write')
    if (!sentence) return action(label, null, 'brain_readonly')
    if (operation === 'edit') return action(label, button => editMemory(ctx, button, sentence))
    return action(label, async () => {
      if (window.confirm(`${t('brain_confirm_forget')}\n\n${sentence.text}`)) {
        await writeMemory(ctx, { action: 'delete', id })
      }
    })
  }
  function bind(root) {
    root.querySelectorAll('[data-sx-brain-action]').forEach(button => {
      const handle = handlers[button.dataset.sxBrainAction]
      button.addEventListener('click', () => ctx.run(async () => {
        button.disabled = true
        try { await handle(button) } finally { button.disabled = false }
      }))
    })
    bindInput(ctx, root.querySelector('.mec-omnibar'))
  }
  return { action, memory, failure, bind }
}

function bindInput(ctx, bar) {
  const input = bar.querySelector('input')
  const send = bar.querySelector('.send-circle')
  const [remember, ask, upload] = bar.querySelectorAll('.mec-omni-chip')
  const prefix = t('brain_remember_prefix')
  const placeholder = input.placeholder
  input.title = t('brain_input_help')
  input.setAttribute('aria-label', input.title)
  input.addEventListener('focus', () => { input.placeholder = input.title })
  input.addEventListener('blur', () => { input.placeholder = placeholder })
  send.setAttribute('aria-label', t('brain_send'))
  const importHelp = () => ctx.documents.open()
  upload.addEventListener('click', importHelp)
  for (const chip of [remember, ask]) {
    chip.addEventListener('click', () => {
      if (send.disabled) return
      input.value = chip.textContent
      input.focus()
      if (chip === remember) {
        const sample = input.value.slice(prefix.length).replace(/^[:\uFF1A]\s*/u, '')
        input.setSelectionRange(input.value.length - sample.length, input.value.length)
      }
    })
  }
  const submit = () => {
    const query = input.value.trim()
    if (!query || send.disabled) return
    if (/^https:\/\//i.test(query)) {
      const docs = ctx.documents.open()
      if (docs) void docs.upload([{ url: query, path: query }])
      return
    }
    if (/^(?:http|file):\/\//i.test(query)) return importHelp()
    const command = query.replace(/^\//, '')
    const rest = command.slice(prefix.length)
    const adding = !/[?\uFF1F]$/u.test(query) && command.toLowerCase().startsWith(prefix.toLowerCase()) &&
      (!isEn() || /^([:\uFF1A]|\s|$)/u.test(rest))
    const text = rest.replace(/^\s*[:\uFF1A]?\s*/u, '')
    if (adding && (!text || text.length > MEMORY_LIMIT)) return ctx.error(t('brain_memory_length', { max: MEMORY_LIMIT }))
    ctx.run(async () => {
      send.disabled = true
      input.readOnly = true
      try {
        if (adding) {
          await writeMemory(ctx, { action: 'add', text })
          input.value = ''
        } else {
          const matches = await ctx.apiGet(`/core/memory/search?q=${encodeURIComponent(query)}`)
          if (bar.isConnected) ctx.openInfo(t('brain_search'), `<p>${ctx.esc(query)}</p>` + searchResults(ctx, matches))
        }
      } finally {
        input.readOnly = false
        send.disabled = false
      }
    })
  }
  send.addEventListener('click', submit)
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault()
      submit()
    }
  })
}

export function brainPage(ctx) {
  const { ws, state, icon, badge, text, frame, omnibar } = ctx
  const brain = ws?.brain ?? {}
  const [selected, label, render] = TABS.find(([id]) => id === state.brainTab) ?? TABS[0]
  const tabs = TABS.map(([id, key]) =>
    `<button data-sx-brain-tab="${id}" class="${selected === id ? 'active' : ''}">${t(key)}</button>`).join('')
  const name = text(brain.knowledge?.people?.[0]?.title)
  const bar = omnibar([
    t('brain_remember_chip'), name ? t('brain_question_chip', { name }) : t('brain_question'), t('brain_import'),
  ], t('brain_placeholder'))
  const buttons = controls(ctx)
  const content = brain.failed?.[selected] ? buttons.failure(label) : render(ctx, brain, buttons)
  return {
    header: `
      <div class="row">
        <span class="sx-glyph" style="width:44px;height:44px">${icon('brain', 22)}</span>
        <div>
          <div class="row" style="gap:8px"><h1 class="stage-title">${t('brain_title')}</h1>${badge('badge-purple', t('brain_owner'))}</div>
          <div class="text-xs muted">${t('brain_subtitle')}</div>
        </div>
      </div>
      <div class="row-wrap sx-head-right"><div class="pill-switch">${tabs}</div></div>`,
    body: frame(counters(ctx, brain), content, bar, inspector(ctx, brain)),
    bind: buttons.bind,
  }
}
