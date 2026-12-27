import { describeReplay, rollbackSkill, withdraw } from './learning-ui.js'
import { t, isEn } from './i18n.js'

const TABS = [
  ['you', 'brain_you', renderAboutYou],
  ['knowledge', 'brain_knowledge', renderKnowledge],
  ['skills', 'brain_skills', renderSkills],
  ['learning', 'brain_learning', renderLearning],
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
const DREAMS = new Set(['nightly', 'idle', 'session_end', 'manual'])
const LABEL = { applied: { skill: 'brain_new_skill', preference: 'learning_new_preference' }, candidate: { skill: 'learning_candidate_skill' } }
const TONE = { applied: 'badge-green', candidate: 'badge-purple', proposed: 'badge-warn' }
const UNDO = { dismiss: 'learning_dismiss', retract: 'brain_incorrect' }
const MEMORY_LIMIT = 2000

function empty() {
  return `<div class="text-xs muted">${t('brain_empty')}</div>`
}

const loadFailure = label => t('brain_load_failed', { section: t(label) })

function renderAboutYou(ctx, { you = {}, failed = {} }, { memory, action, failure }) {
  const { text, group, badge, esc } = ctx
  const en = isEn()
  const identity = you.identityId ? memory(you.identityId, 'edit', 'brain_edit_identity')
    : !failed.memory && ctx.ui.data.connection?.mode === 'local' && ctx.ui.data.can?.memory
      ? action('brain_edit_identity', button => editMemory(ctx, button, { text: '' })) : ''
  const preferenceError = failed.preferences ? failure('brain_preferences') : ''
  const learnedTitle = group(t('brain_learned'), t('brain_learned_note'))
  const learnedCards = (you.learned ?? []).map(row => `
    <article class="us-mem-card">
      <div class="between" style="gap:6px">
        ${badge('badge-green', text(row.kind))}
        <div class="us-mem-actions">
          ${row.preferenceId
            ? action('brain_incorrect', async () => {
                await ctx.apiPost('/core/preferences/' + encodeURIComponent(row.preferenceId) + '/retract', {})
                await ctx.refresh()
              })
            : memory(row.id, 'delete', 'brain_incorrect')}
        </div>
      </div>
      <div class="us-mem-title">${text(row.title)}</div>
      ${row.meta ? `<div class="us-mem-meta">${text(row.meta)}</div>` : ''}
    </article>`).join('')
  const learned = preferenceError + learnedCards
  if (failed.memory) return failure('mec_chip_memory') + (learned ? learnedTitle + learned : '')

  const toldCards = (you.told ?? []).map(row => {
    const isL4 = String(row.kind || '').includes('L4') || String(row.meta || '').includes('L4')
    return `
      <article class="us-mem-card ${isL4 ? 'is-l4' : ''}">
        <div class="between" style="gap:6px">
          <div class="row" style="gap:5px">
            ${badge(isL4 ? 'badge-purple' : 'badge-neutral', text(row.kind))}
            ${isL4 ? `<span class="us-l4-pill">${en ? 'Local Vault Only' : '本机加密隔离'}</span>` : ''}
          </div>
          <div class="us-mem-actions">
            ${memory(row.id, 'edit', 'brain_edit')}
            ${memory(row.id, 'delete', 'brain_forget')}
          </div>
        </div>
        <div class="us-mem-title">${text(row.title)}</div>
        ${row.meta ? `<div class="us-mem-meta">${esc(String(row.meta).replace(/^🔒\s*/, ''))}</div>` : ''}
      </article>`
  }).join('')

  // Core's outbound red lines (core/outbound/intent-policy.ts) are fixed code, not memory, so they render as one constant row.
  const rule = `
    <article class="us-mem-card is-guard">
      <div class="row" style="gap:8px">
        ${badge('badge-warn', t('brain_rule'))}
        <strong style="font-size:13px">${t('settings_rule_title')}</strong>
      </div>
      <div class="us-mem-meta">${t('brain_rule_meta')}</div>
    </article>`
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
    <article class="us-plan-card mec-focus-card">
      <div class="us-plan-head">
        <div class="between">
          <div class="row" style="gap:8px">${badge('badge-purple', t('brain_identity'))}<strong class="us-plan-title">${t('brain_who')}</strong></div>
          ${identity}
        </div>
      </div>
      <div class="us-plan-tray">
        <div class="text-sm leading">${text(you.identity) || t('brain_empty')}</div>
        <div class="text-xs muted">${t('brain_owner_only')}</div>
      </div>
    </article>
    <div class="us-brain-two-col">
      <section class="stack-sm">
        ${learnedTitle}
        ${learned || empty()}
      </section>
      <section class="stack-sm">
        ${group(t('brain_told'))}
        ${toldCards || empty()}
      </section>
    </div>
    ${rule}`
}

function renderKnowledge(ctx, { knowledge = {} }, buttons) {
  const { ws, group, badge, text, esc } = ctx
  const en = isEn()
  const local = ctx.ui.data?.connection?.mode === 'local'
  const sessions = new Set((ws?.sessions ?? []).map(s => s.id))
  const brainSessionId = ws?.sessions?.find(s => s.kind === 'brain')?.id ?? 'brain'

  const peopleCards = (knowledge.people ?? []).map(p => {
    const initial = Array.from(String(p.title || '?'))[0]
    return `
      <article class="us-contact-card">
        <div class="row" style="gap:10px;min-width:0">
          <span class="avatar-mono" style="width:38px;height:38px;background:#8f4736;font-size:15px">${esc(initial)}</span>
          <div style="min-width:0;flex:1">
            <div class="between" style="gap:6px">
              <strong class="truncate" style="font-size:13.5px">${text(p.title)}</strong>
              ${p.scope ? badge('badge-neutral', text(p.scope)) : ''}
            </div>
            ${p.meta ? `<div class="text-xs muted truncate" style="margin-top:2px">${text(p.meta)}</div>` : ''}
          </div>
        </div>
        ${p.desc ? `<div class="text-xs leading" style="color:var(--pc-ink)">${text(p.desc)}</div>` : ''}
        <div class="row" style="justify-content:flex-end;gap:6px">
          ${buttons.action('brain_person_page_btn', () => openPersonPageModal(ctx, p))}
          ${sessions.has(p.sessionId)
            ? `<button type="button" class="btn-pill us-mem-btn" data-sx-session="${esc(p.sessionId)}">${t('brain_open_session')}</button>`
            : ''}
        </div>
      </article>`
  }).join('')

  const renderDocCards = rows => rows.map(doc => `
    <article class="us-doc-card">
      <div class="between" style="gap:10px;flex-wrap:wrap">
        <div class="row" style="gap:8px;min-width:0">
          <span class="us-doc-ico">MD</span>
          <div style="min-width:0">
            <div class="row" style="gap:6px">
              <strong class="truncate" style="font-size:13.5px">${text(doc.title)}</strong>
              ${doc.scope ? badge('badge-neutral', text(doc.scope)) : ''}
            </div>
            ${doc.meta ? `<div class="text-xs muted mono truncate">${text(doc.meta)}</div>` : ''}
          </div>
        </div>
        <div class="row" style="gap:6px">
          ${doc.pageId && local ? buttons.action('docs_remove', async () => {
            const isScopedSession = Boolean(doc.sessionId && doc.sessionId !== 'brain' && doc.sessionId !== brainSessionId)
            const qs = isScopedSession ? `?sessionId=${encodeURIComponent(doc.sessionId)}` : ''
            await ctx.apiWrite('DELETE', '/core/brain/documents/' + encodeURIComponent(doc.pageId) + qs)
            await ctx.refresh()
          }) : ''}
          ${local && ctx.documents?.open ? buttons.action('brain_view', () => ctx.documents.open()) : ''}
          ${sessions.has(doc.sessionId) ? `<button type="button" class="btn-link" style="font-size:12px" data-sx-session="${esc(doc.sessionId)}">${t('brain_open_session')}</button>` : ''}
        </div>
      </div>
      ${doc.desc ? `<div class="us-chunk-preview text-xs">${text(doc.desc)}</div>` : ''}
    </article>`).join('')

  const projectCards = renderDocCards(knowledge.projects ?? [])
  const materialCards = renderDocCards(knowledge.materials ?? [])

  const intakeBar = `
    <div class="us-intake-drop">
      <div class="row" style="gap:10px">
        <span class="us-doc-ico" style="background:var(--pc-purple);color:var(--pc-agent)">+</span>
        <div>
          <strong style="font-size:13px">${esc(en ? 'Import files, folders, or URLs into Brain' : '拖拽文件、代码目录或粘贴链接导入大脑知识库')}</strong>
          <div class="text-xs muted">${esc(en ? 'Indexed locally in Markdown + SQLite FTS, scoped per session or shared globally' : '本机自动切片建索引，可按会话隔离或跨助手共享')}</div>
        </div>
      </div>
      ${buttons.action('brain_import', local && ctx.documents?.open ? () => ctx.documents.open() : null, 'session_locked')}
    </div>`

  return intakeBar +
    group(t('brain_people'), t('brain_people_note')) +
    (peopleCards ? `<div class="us-brain-two-col">${peopleCards}</div>` : empty()) +
    group(t('brain_projects'), t('brain_projects_note')) +
    (projectCards ? `<div class="stack-sm">${projectCards}</div>` : empty()) +
    group(t('brain_materials'), t('brain_materials_note')) +
    (materialCards ? `<div class="stack-sm">${materialCards}</div>` : empty())
}

const proof = row => [describeReplay(row) || t('skill_verified'), row?.canUndo && t('brain_undoable')].filter(Boolean).join(' · ')

function renderSkills(ctx, brain, { action }) {
  const { ws, state, item, badge, text, openInfo } = ctx
  const list = ws?.skills ?? []
  const selected = SOURCES.some(([id]) => id === state.skillSrc) ? state.skillSrc : 'all'
  const filters = SOURCES.map(([id, key]) => {
    const count = id === 'all' ? '' : `<i>${list.filter(s => s.src === id).length}</i>`
    return `<button type="button" class="sx-chip ${id === selected ? 'on' : ''}" data-sx-skill-src="${id}">${t(key)}${count}</button>`
  }).join('')
  const folders = [...new Set(list.filter(s => s.src !== 'pack').map(s => text(s.where)).filter(Boolean))]
  const showFolders = () => openInfo(t('brain_folders'), `<p>${t('brain_locations')}</p>` +
    folders.map(path => `<div class="mono">${path}</div>`).join(''))

  const cards = list.filter(s => selected === 'all' || s.src === selected).map(s => {
    const source = SOURCES.find(([id]) => id === s.src)
    const lrn = brain.learning?.items?.find(row => row.generationId === s.revision)
    const details = {
      title: `<span class="mono">${text(s.name)}</span>`,
      badge: badge(source?.[2] ?? 'badge-neutral', source ? t(source[1]) : text(s.src)),
      desc: text(s.desc),
      meta: [s.who && t('brain_usage', { who: text(s.who) }), s.where && `<span class="mono">${text(s.where)}</span>`]
        .filter(Boolean).join(' · ') + (s.source === 'learned' ? `<br>${proof(lrn)}` : ''),
    }
    const replayTxt = lrn ? describeReplay(lrn) : ''
    return `
      <article class="us-skill-card">
        <div class="between" style="gap:6px">
          <strong class="mono truncate" style="font-size:13px">${text(s.name)}</strong>
          ${details.badge}
        </div>
        <div class="text-xs leading" style="color:var(--pc-ink);flex:1">${text(s.desc)}</div>
        ${replayTxt ? `<div class="text-xs bold" style="color:var(--pc-green)">✓ ${text(replayTxt)}</div>` : ''}
        <div class="between text-xs muted" style="padding-top:6px;border-top:1px solid var(--us-edge);gap:8px;flex-wrap:wrap">
          <span class="truncate">${text(s.who || s.where)}</span>
          <div class="row" style="gap:5px">
            ${s.src === 'learned' ? rollbackSkill(ctx, action, s) : ''}
            ${action('brain_view', () => openSkill(ctx, s, item(details)))}
          </div>
        </div>
      </article>`
  }).join('')

  return `
    <div class="mec-fold-card sx-note"><span>${t('brain_skills_note')}</span><span class="row-wrap">${action('brain_folders', folders.length ? showFolders : null, 'brain_empty')}</span></div>
    <div class="sx-chips">${filters}</div>
    ${cards ? `<div class="us-brain-two-col">${cards}</div>` : empty()}`
}

const timeOf = at => new Date(at).toLocaleString(isEn() ? 'en-US' : 'zh-CN', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
})
const midnight = at => new Date(at).setHours(0, 0, 0, 0)
function dayTime(at) {
  const days = Math.round((midnight(Date.now()) - midnight(at)) / 86_400_000)
  const time = new Date(at).toLocaleTimeString(isEn() ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return days === 0 ? t('learning_today', { time }) : days === 1 ? t('learning_yesterday', { time }) : timeOf(at)
}
function decisionTitle(row) {
  if (row.kind !== 'task') return
  const change = /^reading\/(needs_owner|worth_knowing|commitment|urgency|same_matter|answered|should_speak)\/(measured|below|shadow|held|promoted|withdrawn)$/.exec(row.title)
  return change ? t('intake_question_' + change[1]) + ' · ' + t('intake_gate_' + change[2]) : undefined
}

function renderLearning(ctx, { learning: feed }, { action }) {
  const { text, item, badge, openInfo, group } = ctx
  const rows = feed?.items ?? []
  if (!rows.length) return empty()

  const renderCard = row => {
    const published = row.state === 'applied'
    const kind = row.skillSlug || row.kind === 'skill' ? 'skill' : row.kind
    const label = t(LABEL[row.state]?.[kind] ?? 'learning_kind_' + kind)
    const title = row.kind === 'dream'
      ? (DREAMS.has(row.title) ? t('learning_dream_' + row.title) : t('learning_dream', { n: row.pagesUpdated ?? 0 }))
      : row.kind === 'task' ? t('learning_task') : row.title
    const when = text(timeOf(row.at)) + ' · ' + t('learning_state_' + row.state)
    const stateBadge = row.kind === 'dream' && published
      ? badge('badge-neutral', text(dayTime(row.at)))
      : badge(TONE[row.state] ?? 'badge-neutral', label)
    const desc = row.state === 'candidate' ? t('learning_candidate_note') : ['preference', 'task'].includes(row.kind) ? '' : text(row.summary)
    const details = {
      title: kind === 'skill' ? `<span class="mono">${text(row.skillSlug || title)}</span>` : text(title),
      badge: stateBadge,
      desc,
      meta: when,
    }
    const view = () => openInfo(label, item(details) +
      (row.replay ? `<pre>${text(row.summary)}</pre>` : '') +
      (row.diff ? `<pre>${text(row.diff)}</pre>` : '') +
      (row.diffTruncated ? `<p>${t('learning_truncated')}</p>` : '') +
      (row.scopeKey ? `<p class="mono">${text(row.scopeKey)}</p>` : '') +
      (row.replay ? `<p>${t('learning_undo_pair')}</p>` : ''))
    const see = published && kind === 'skill' ? action('brain_see_skill', () => {
      ctx.state.skillSrc = 'learned'
      ctx.brain('skills')
    }) : ''
    const proposed = row.state === 'proposed'
    const changes = row.diff || proposed ? action(proposed ? 'brain_view_proposal' : 'brain_view_changes', view) : ''
    const undo = row.canUndo ? action(UNDO[row.undo] ?? 'brain_undo', () => withdraw(ctx, row)) : ''

    const sprt = row.replay?.sprt
    const wins = sprt?.wins ?? 0
    const losses = sprt?.losses ?? 0
    const total = Math.max(1, wins + losses)
    const winPct = Math.round((wins / total) * 100)
    const scorecardHtml = sprt ? `
      <div class="us-scorecard-bar">
        <div class="between text-xs">
          <span class="bold">${text(describeReplay(row))}</span>
          <span class="mono bold us-tabular" style="color:var(--pc-green)">${wins}W / ${losses}L · ${winPct}%</span>
        </div>
        <div class="us-reading-track"><span class="us-reading-fill" style="width:${winPct}%"></span></div>
      </div>` : ''

    return `
      <article class="us-eval-card">
        <div class="between row-wrap" style="gap:8px">
          <div class="row" style="gap:8px;min-width:0">
            ${stateBadge}
            <strong class="${kind === 'skill' ? 'mono' : ''} truncate" style="font-size:13.5px">${text(kind === 'skill' ? (row.skillSlug || title) : title)}</strong>
          </div>
          <div class="row" style="gap:6px">${see}${changes}${undo}</div>
        </div>
        ${desc ? `<div class="text-xs leading" style="color:var(--pc-ink)">${desc}</div>` : ''}
        ${scorecardHtml}
        ${row.diff ? `<pre class="us-diff-mini mono">${text(row.diff)}</pre>` : ''}
      </article>`
  }

  const section = (label, state, note) => {
    const subset = rows.filter(r => r.state === state)
    return group(t(label), note && t(note)) + (subset.length ? `<div class="us-learn-timeline">${subset.map(renderCard).join('')}</div>` : empty())
  }
  const past = rows.filter(r => ['undone', 'inactive'].includes(r.state) && r.kind !== 'task')
  const changes = rows.flatMap(row => {
    const title = decisionTitle(row)
    if (!title) return []
    return [item({ title: text(title), desc: text(row.summary), meta: text(dayTime(row.at)) })]
  })
  const decisions = changes.length ? group(t('intake_activity')) + changes.join('') : ''
  const count = rows.filter(r => r.kind === 'task').length - changes.length
  const history = past.length || count ? `<details class="sx-history">
    <summary>${t('learning_history', { n: past.length + count })}</summary>
    <div class="us-learn-timeline">${past.map(renderCard).join('')}</div>${count ? `<p class="text-xs muted">${t('learning_evidence', { n: count })}</p>` : ''}
  </details>` : ''
  const more = feed?.cursor ? action('learning_more', async () => {
    const page = await ctx.apiGet('/core/learning/feed?cursor=' + encodeURIComponent(feed.cursor))
    if (ctx.ws.brain.learning !== feed || ctx.state.brainTab !== 'learning' || ctx.ui.route !== 'brain') return
    const seen = new Set(rows.map(r => r.id))
    feed.items.push(...page.items.filter(r => !seen.has(r.id)))
    feed.cursor = page.nextCursor
    ctx.brain('learning')
  }) : ''

  return section('brain_active', 'applied', 'brain_active_note') +
    section('brain_verifying', 'candidate') +
    section('brain_proposed', 'proposed') +
    decisions + history + more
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
  const card = button.closest('.us-mem-card, .sx-item, .mec-focus-card')
  if (!card) return
  const existing = card.querySelector('textarea')
  if (existing) return existing.focus()
  const editor = document.createElement('form')
  editor.className = 'stack-sm'
  editor.innerHTML = `
    <textarea class="composer-textarea" aria-label="${ctx.esc(t('brain_edit_memory'))}" rows="3" required></textarea>
    <div class="row"><button class="btn-ink-sm" type="submit">${t('brain_save')}</button>
      <button class="btn-pill" type="button">${t('brain_cancel')}</button></div>`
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
  function action(label, handler, reason, cls = 'btn-pill us-mem-btn') {
    if (!handler) return `<button type="button" class="${cls}" disabled title="${ctx.esc(t(reason))}">${t(label)}</button>`
    const index = handlers.length
    handlers.push(handler)
    return `<button type="button" class="${cls}" data-sx-brain-action="${index}">${t(label)}</button>`
  }
  function failure(label) {
    return `<div class="mec-fold-card sx-note" role="alert"><span>${loadFailure(label)}</span>${action('brain_retry', () => ctx.refresh(), '', 'btn-link')}</div>`
  }
  const records = new Map((ctx.ui.data?.me?.memorySentences ?? []).filter(s => s.id && s.record?.key).map(s => [s.id, s]))
  function memory(id, operation, label, cls = 'btn-pill us-mem-btn') {
    const sentence = records.get(id)
    if (ctx.ui.data?.can?.memory === false) return action(label, null, 'brain_no_write', cls)
    if (!sentence) return action(label, null, 'brain_readonly', cls)
    if (operation === 'edit') return action(label, button => editMemory(ctx, button, sentence), '', cls)
    return action(label, () => deleteSingleOwnerMemory(ctx, id), '', cls)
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
    `<button type="button" data-sx-brain-tab="${id}" class="${selected === id ? 'active' : ''}">${t(key)}</button>`).join('')
  const name = text(brain.knowledge?.people?.[0]?.title)
  const bar = omnibar([
    t('brain_remember_chip'), ...(name ? [t('brain_question_chip', { name })] : []), t('brain_import'),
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
        <span class="sx-glyph" style="width:42px;height:42px">${icon('brain', 20)}</span>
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
