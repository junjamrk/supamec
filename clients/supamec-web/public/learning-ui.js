import { isEn, t } from './i18n.js'

const endpoint = '/core/learning/feed'
const timeOf = at => new Date(at).toLocaleString(isEn() ? 'en-US' : 'zh-CN', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
})
const midnight = at => new Date(at).setHours(0, 0, 0, 0)
/** "Today 03:10", "Yesterday 03:10", or the date for anything older. */
function dayTime(at) {
  const days = Math.round((midnight(Date.now()) - midnight(at)) / 86_400_000)
  const time = new Date(at).toLocaleTimeString(isEn() ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return days === 0 ? t('learning_today', { time }) : days === 1 ? t('learning_yesterday', { time }) : timeOf(at)
}
const DREAMS = new Set(['nightly', 'idle', 'session_end', 'manual'])
const LABEL = { applied: { skill: 'brain_new_skill', preference: 'learning_new_preference' }, candidate: { skill: 'learning_candidate_skill' } }
const TONE = { applied: 'badge-green', candidate: 'badge-purple', proposed: 'badge-warn' }
const UNDO = { dismiss: 'learning_dismiss', retract: 'brain_incorrect' }

async function decide(ctx, row, decision = 'undo') {
  if (!row?.canUndo) throw Error(t('brain_no_undo'))
  try {
    await ctx.apiPost(endpoint + '/' + encodeURIComponent(row.id) + '/' + decision, {})
  } catch (error) {
    await ctx.refresh()
    if (error.status === 409) throw Error(t('learning_conflict'))
    throw error
  }
  await ctx.refresh()
}

export function describeReplay(row) {
  const replay = row?.replay
  return replay ? t('learning_score', { count: replay.episodesChecked, ...replay.sprt }) : ''
}

async function next(ctx, cursor) {
  return ctx.apiGet(endpoint + '?cursor=' + encodeURIComponent(cursor))
}

export function rollbackSkill(ctx, action, skill) {
  if (!skill.revision || !ctx.ws.brain?.learning?.items) return ''
  const { items, cursor } = ctx.ws.brain.learning
  const match = entry => entry.skillSlug === skill.name && entry.generationId === skill.revision
  const row = items.find(match)
  const older = !row && cursor
  if (!row?.canUndo && !older) return ''
  return action('brain_undo', async () => {
    if (row) return decide(ctx, row)
    let current = cursor
    while (current) {
      const page = await next(ctx, current)
      const found = page.items.find(match)
      if (found) return decide(ctx, found)
      current = page.nextCursor
    }
    throw Error(t('brain_no_undo'))
  })
}

function decisionTitle(row) {
  if (row.kind !== 'task') return
  const change = /^reading\/(needs_owner|worth_knowing|commitment|urgency|same_matter|answered|should_speak)\/(measured|below|shadow|held|promoted|withdrawn)$/.exec(row.title)
  return change ? t('intake_question_' + change[1]) + ' · ' + t('intake_gate_' + change[2]) : undefined
}

export function learning(ctx, { learning: feed }, { action }) {
  const { text, item, badge, openInfo, group } = ctx
  const rows = feed?.items ?? []
  const empty = `<div class="mec-fold-card muted">${t('brain_empty')}</div>`
  const render = row => {
    const published = row.state === 'applied'
    const kind = row.skillSlug || row.kind === 'skill' ? 'skill' : row.kind
    const label = t(LABEL[row.state]?.[kind] ?? 'learning_kind_' + kind)
    const title = row.kind === 'proposal' && row.title === 'dream_owner_locked' ? t('learning_locked_change')
      : row.kind === 'proposal' && row.title === 'initiative_demotion' ? t(published ? 'learning_reduced_initiative' : 'learning_reduce_initiative')
      : row.kind === 'dream' ? (DREAMS.has(row.title) ? t('learning_dream_' + row.title) : t('learning_dream', { n: row.pagesUpdated ?? 0 }))
      : row.kind === 'task' ? t('learning_task') : row.title
    const when = text(timeOf(row.at)) + ' · ' + t('learning_state_' + row.state)
    const details = {
      title: kind === 'skill' ? `<span class="mono">${text(row.skillSlug || title)}</span>` : text(title),
      badge: row.kind === 'dream' && published ? badge('badge-neutral', text(dayTime(row.at))) : badge(TONE[row.state] ?? 'badge-neutral', label),
      desc: row.state === 'candidate' ? t('learning_candidate_note') : ['preference', 'task'].includes(row.kind) ? '' : text(row.summary),
      meta: row.state === 'candidate' ? text(describeReplay(row)) : ['undone', 'inactive', 'confirmed'].includes(row.state) ? when : '',
    }
    const view = () => openInfo(label, item({ ...details, meta: when }) +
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
    const undo = row.canUndo ? action(UNDO[row.undo] ?? 'brain_undo', () => decide(ctx, row)) : ''
    const confirm = proposed && row.kind === 'proposal' && row.canUndo
      ? action('learning_confirm', () => decide(ctx, row, 'confirm')) : ''
    return item({ ...details, actions: see + changes + confirm + undo })
  }
  const section = (label, state, note) => group(t(label), note && t(note)) + (rows.filter(r => r.state === state).map(render).join('') || empty)
  const past = rows.filter(r => ['undone', 'inactive', 'confirmed'].includes(r.state) && r.kind !== 'task')
  const changes = rows.flatMap(row => {
    const title = decisionTitle(row)
    if (!title) return []
    return [item({ title: text(title), desc: text(row.summary), meta: text(dayTime(row.at)) })]
  })
  const decisions = changes.length ? group(t('intake_activity')) + changes.join('') : ''
  const count = rows.filter(r => r.kind === 'task').length - changes.length
  const history = past.length || count ? `<details class="sx-history">
    <summary>${t('learning_history', { n: past.length + count })}</summary>
    ${past.map(render).join('')}${count ? `<p class="text-xs muted">${t('learning_evidence', { n: count })}</p>` : ''}
  </details>` : ''
  const more = feed?.cursor ? action('learning_more', async () => {
    const page = await next(ctx, feed.cursor)
    if (ctx.ws.brain.learning !== feed || ctx.state.brainTab !== 'learning' || ctx.ui.route !== 'brain') return
    const seen = new Set(rows.map(r => r.id))
    feed.items.push(...page.items.filter(r => !seen.has(r.id)))
    feed.cursor = page.nextCursor
    ctx.brain('learning')
  }) : ''
  return section('brain_active', 'applied', 'brain_active_note') + section('brain_verifying', 'candidate') +
    section('brain_proposed', 'proposed', 'learning_confirm_note') + decisions + history + more
}

