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
  const importBar = ctx.ui.data.connection?.mode === 'local' && ctx.ui.data.can?.memory
    ? `<div class="between row-wrap mec-fold-card sx-note">
        <span class="text-xs muted">${ctx.esc(t('brain_drop_pdf_hint'))}</span>
        <span class="row-wrap" style="gap:8px">
          ${action('brain_import_btn', () => openMemoryImportModal(ctx))}
          ${action('brain_cascade_forget_btn', () => openCascadingForgetModal(ctx))}
        </span>
      </div>` : ''
  return `
    ${importBar}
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

function knowledge(ctx, { knowledge = {} }, { action }) {
  const { ws, group, item, badge, text, esc } = ctx
  const sessions = new Set((ws?.sessions ?? []).map(s => s.id))
  const brainSessionId = ws?.sessions?.find(s => s.kind === 'brain')?.id ?? 'brain'
  const canDeleteDoc = ctx.ui.data?.connection?.mode === 'local'
  return KNOWLEDGE.map(([key, label, note]) => {
    const rows = (knowledge[key] ?? []).map(row => {
      const acts = []
      if (key === 'people') {
        acts.push(action('brain_person_page_btn', () => openPersonPageModal(ctx, row)))
      }
      if (row.pageId && canDeleteDoc) {
        acts.push(action('docs_remove', async () => {
          const isScopedSession = Boolean(row.sessionId && row.sessionId !== 'brain' && row.sessionId !== brainSessionId)
          const qs = isScopedSession ? `?sessionId=${encodeURIComponent(row.sessionId)}` : ''
          await ctx.apiWrite('DELETE', '/core/brain/documents/' + encodeURIComponent(row.pageId) + qs)
          await ctx.refresh()
        }))
      }
      if (sessions.has(row.sessionId)) {
        acts.push(`<button class="btn-link" data-sx-session="${esc(row.sessionId)}">${t('brain_open_session')}</button>`)
      }
      return item({
        title: text(row.title),
        badge: row.scope ? badge('badge-neutral', text(row.scope)) : '',
        desc: text(row.desc),
        meta: text(row.meta),
        actions: acts.join(''),
      })
    }).join('')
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
      actions: (s.src === 'learned' ? rollbackSkill(ctx, action, s) : '') +
        action('brain_view', () => openSkill(ctx, s, item(details))),
    })
  }).join('')
  return `
    <div class="mec-fold-card sx-note"><span>${t('brain_skills_note')}</span><span class="row-wrap">${action('brain_folders', folders.length ? showFolders : null, 'brain_empty')}</span></div>
    <div class="sx-chips">${filters}</div>
    ${rows || empty()}`
}

async function openSkill({ esc, openInfo, apiGet }, skill, details) {
  let body
  try { body = (await apiGet('/core/skills/text?path=' + encodeURIComponent(skill.path))).text } catch (err) { body = err?.message || loadFailure('brain_skills') }
  openInfo(t('brain_skills'), `${details}<p class="muted">${t('brain_skill_readonly')}</p><pre class="text-sm" style="white-space:pre-wrap">${esc(body)}</pre>`)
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

export async function deleteSingleOwnerMemory(ctx, id) {
  return writeMemory(ctx, { action: 'delete', id })
}

export async function executeCascadingForget(ctx, { query, brains }) {
  if (ctx.ws.brain?.failed?.memory) throw new Error(loadFailure('mec_chip_memory'))
  if (ctx.ui.data?.can?.memory === false) throw new Error(t('brain_no_write'))
  const trimmed = String(query ?? '').trim()
  const validBrains = Array.isArray(brains) ? brains.filter(b => b === 'work' || b === 'private') : []
  if (!trimmed || !validBrains.length) throw new Error(t('brain_stale'))
  const res = await ctx.apiPost('/core/memory/forget', {
    query: trimmed.slice(0, 500),
    brains: validBrains,
    reason: 'owner_cascading_forget',
  })
  await ctx.refresh()
  return res
}

function openCascadingForgetModal(ctx) {
  const { esc, openInfo, $ } = ctx
  openInfo(t('brain_cascade_forget_title'), `
    <form class="stack-sm" data-brain-cascade-form>
      <div class="text-xs muted">${esc(t('brain_cascade_confirm'))}</div>
      <label class="stack-sm text-xs"><strong>${esc(t('brain_cascade_query_label'))}</strong>
        <input class="inline-input" name="query" maxlength="500" required>
      </label>
      <div class="row-wrap text-xs" style="gap:14px">
        <label class="row"><input type="checkbox" name="work" checked> <span>${esc(t('brain_scope_work'))}</span></label>
        <label class="row"><input type="checkbox" name="private"> <span>${esc(t('brain_scope_private'))}</span></label>
      </div>
      <div data-cascade-preview class="text-xs muted"></div>
      <div role="alert" class="text-xs" style="color:#E04F33" data-cascade-error></div>
      <div role="status" class="text-xs" style="color:#0F766E" data-cascade-status></div>
      <div class="modal-foot">
        <button type="button" class="btn-pill" data-cascade-preview-btn>${esc(t('brain_search'))}</button>
        <button type="submit" class="btn-danger">${esc(t('brain_cascade_submit'))}</button>
      </div>
    </form>`)
  const form = $('info-body')?.querySelector('[data-brain-cascade-form]')
  if (!form) return
  const previewEl = form.querySelector('[data-cascade-preview]')
  const errEl = form.querySelector('[data-cascade-error]')
  const statusEl = form.querySelector('[data-cascade-status]')
  const previewBtn = form.querySelector('[data-cascade-preview-btn]')

  if (previewBtn) {
    previewBtn.onclick = async () => {
      const q = form.elements.query.value.trim()
      if (!q) return
      previewBtn.disabled = true
      errEl.textContent = ''
      try {
        const hits = await ctx.apiGet(`/core/memory/search?q=${encodeURIComponent(q)}`)
        const secCount = Array.isArray(hits?.sections) ? hits.sections.length : 0
        const clmCount = Array.isArray(hits?.claims) ? hits.claims.length : 0
        previewEl.innerHTML = `<div class="panel-card" style="padding:8px">${esc(`${t('brain_search')}: ${clmCount} claims · ${secCount} sections`)}</div>`
      } catch (err) {
        errEl.textContent = err?.message || t('session_unsaved')
      } finally {
        if (previewBtn.isConnected) previewBtn.disabled = false
      }
    }
  }

  form.onsubmit = async ev => {
    ev.preventDefault()
    const query = form.elements.query.value.trim()
    const brains = [
      ...(form.elements.work.checked ? ['work'] : []),
      ...(form.elements.private.checked ? ['private'] : []),
    ]
    errEl.textContent = ''
    statusEl.textContent = ''
    if (!query || !brains.length) {
      errEl.textContent = t('brain_cascade_query_label')
      return
    }
    const submitBtn = form.querySelector('button[type="submit"]')
    submitBtn.disabled = true
    try {
      const res = await executeCascadingForget(ctx, { query, brains })
      const claimsCount = Number.isFinite(res?.purgedClaims)
        ? res.purgedClaims
        : (Array.isArray(res?.deletedClaimIds) ? res.deletedClaimIds.length : 0)
      const pagesCount = Number.isFinite(res?.purgedPages)
        ? res.purgedPages
        : (Array.isArray(res?.deletedPages) ? res.deletedPages.length : 0)
      const docsCount = Number.isFinite(res?.purgedChunks)
        ? res.purgedChunks
        : Number(res?.deletedDocChunks ?? 0)
      statusEl.textContent = t('brain_cascade_done', {
        claims: claimsCount,
        pages: pagesCount,
        docs: docsCount,
      })
    } catch (err) {
      errEl.textContent = err?.message || t('session_unsaved')
    } finally {
      if (submitBtn.isConnected) submitBtn.disabled = false
    }
  }
}

export function detectMemoryImportPayload(raw) {
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      const isChatGpt = Array.isArray(parsed) && parsed.some(x => x && typeof x === 'object' && ('mapping' in x || 'conversation_id' in x))
      return { format: isChatGpt ? 'chatgpt' : 'claude', payload: parsed }
    } catch {
      // fall through to markdown
    }
  }
  return { format: 'markdown', payload: raw }
}

function openMemoryImportModal(ctx) {
  const { esc, openInfo, $ } = ctx
  openInfo(t('brain_import_title'), `
    <form class="stack-sm" data-brain-import-form>
      <textarea class="composer-textarea" name="content" rows="7" required placeholder="${esc(t('brain_import_ph'))}"></textarea>
      <div role="alert" class="text-xs" style="color:#E04F33" data-import-error></div>
      <div role="status" class="text-xs muted" data-import-status></div>
      <div class="modal-foot"><button type="submit" class="btn-ink">${esc(t('brain_import_submit'))}</button></div>
    </form>`)
  const form = $('info-body')?.querySelector('[data-brain-import-form]')
  if (!form) return
  form.onsubmit = async ev => {
    ev.preventDefault()
    const raw = form.elements.content.value.trim()
    if (!raw) return
    const btn = form.querySelector('button[type="submit"]')
    const status = form.querySelector('[data-import-status]')
    const errEl = form.querySelector('[data-import-error]')
    errEl.textContent = ''
    status.textContent = ''
    btn.disabled = true
    try {
      const importReq = detectMemoryImportPayload(raw)
      const res = await ctx.apiPost('/core/memory/import', { ...importReq, targetBrain: 'auto' })
      status.textContent = t('brain_import_summary', {
        pages: Number(res?.importedPages ?? 0),
        claims: Number(res?.importedClaims ?? 0),
        skipped: Number(res?.skippedDuplicates ?? 0),
        quarantined: Number(res?.quarantinedL4 ?? 0),
      })
      await ctx.refresh()
    } catch (err) {
      errEl.textContent = err?.message || t('session_unsaved')
    } finally {
      if (btn.isConnected) btn.disabled = false
    }
  }
}

export function normalizePersonSlugTail(rawInput) {
  const cleaned = String(rawInput ?? '').trim().replace(/^people\//iu, '').replace(/^person:/iu, '')
  const ascii = cleaned.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '')
  if (ascii) return ascii
  return cleaned.toLowerCase().replace(/[\s./:@]+/gu, '-').replace(/^-+|-+$/gu, '')
}

export function buildPersonPageUrl(row) {
  const titleStr = Array.isArray(row?.title) ? row.title[0] : String(row?.title ?? '')
  const canonical = row?.slug ?? row?.pageSlug ?? (typeof row?.subjectId === 'string' ? row.subjectId : '')
  // Core named a page it listed. A name in Chinese is part of the address, so it is used as it is.
  const slugTail = row?.slug?.startsWith('people/') ? row.slug.slice('people/'.length)
    : normalizePersonSlugTail(canonical || titleStr) || 'unknown'
  return '/core/memory/pages/work/people/' + encodeURIComponent(slugTail)
}

async function openPersonPageModal(ctx, row) {
  const { esc, text, openInfo } = ctx
  const titleStr = Array.isArray(row.title) ? row.title[0] : String(row.title ?? '')
  let res = null
  try {
    res = await ctx.apiGet(buildPersonPageUrl(row))
  } catch (err) {
    if (err?.status && err.status !== 404) {
      openInfo(`${t('brain_person_page_title')} · ${text(row.title)}`,
        `<div role="alert" class="text-sm" style="color:#E04F33">${esc(err?.message || loadFailure('brain_people'))}</div>`)
      return
    }
  }
  const compiled = res?.page?.compiledTruth ?? res?.compiledTruth ?? res?.markdown ?? res?.content
  if (typeof compiled === 'string' && compiled.trim()) {
    openInfo(`${t('brain_person_page_title')} · ${text(row.title)}`,
      `<pre class="sx-auto-text text-sm leading" style="white-space:pre-wrap">${esc(compiled)}</pre>`)
    return
  }
  try {
    const matches = await ctx.apiGet(`/core/memory/search?q=${encodeURIComponent(titleStr)}`)
    openInfo(`${t('brain_person_page_title')} · ${text(row.title)}`,
      `<div class="text-xs muted" style="margin-bottom:8px">${text(row.desc)} · ${text(row.meta)}</div>` + searchResults(ctx, matches))
  } catch (err) {
    openInfo(`${t('brain_person_page_title')} · ${text(row.title)}`,
      `<div role="alert" class="text-sm" style="color:#E04F33">${esc(err?.message || loadFailure('brain_people'))}</div>`)
  }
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
    return action(label, () => deleteSingleOwnerMemory(ctx, id))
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
  const paused = Boolean(ctx.ui.data?.me?.profile?.pauseMemory)
  const canPause = ctx.ui.data?.connection?.mode === 'local' && ctx.ui.data?.can?.memory !== false
  const pauseBtnHtml = canPause
    ? buttons.action(paused ? 'brain_resume_btn' : 'brain_pause_btn', async () => {
        await ctx.apiPost('/core/memory/pause', { paused: !paused, reason: 'supamec_web' })
        await ctx.refresh()
      })
    : ''
  const pauseBanner = paused
    ? `<div class="panel-warn" data-brain-paused-banner style="margin-bottom:10px">
        <span>⏸ <strong>${ctx.esc(t('brain_pause_banner'))}</strong></span>
        ${pauseBtnHtml}
      </div>` : ''
  const content = pauseBanner + (brain.failed?.[selected] ? buttons.failure(label) : render(ctx, brain, buttons))
  return {
    header: `
      <div class="row">
        <span class="sx-glyph" style="width:44px;height:44px">${icon('brain', 22)}</span>
        <div>
          <div class="row" style="gap:8px"><h1 class="stage-title">${t('brain_title')}</h1>${badge('badge-purple', t('brain_owner'))}</div>
          <div class="text-xs muted">${t('brain_subtitle')}</div>
        </div>
      </div>
      <div class="row-wrap sx-head-right">${!paused ? pauseBtnHtml : ''}<div class="pill-switch">${tabs}</div></div>`,
    body: frame(counters(ctx, brain), content, bar, inspector(ctx, brain)),
    bind: buttons.bind,
  }
}
