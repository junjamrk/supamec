import { isEn, t } from './i18n.js'

/**
 * Production generic `builtin:table` and `builtin:board` renderers (`F4`, `H4`),
 * graduating `prototype/release.js` with ZERO hardcoded mock data.
 * Renders real declarative source / app session items with Table <-> Kanban Board toggle,
 * sorting, owner/source filtering, and detail inspection dialog.
 */

export function isBuiltinStructuredSurface(session) {
  return session?.surface === 'builtin:table' || session?.surface === 'builtin:board'
}

function classifyItemLane(rawStatus, rawText = '') {
  const s = String(rawStatus ?? '').trim().toLowerCase()
  if (['resolved', 'done', 'closed', 'completed', 'merged'].includes(s)) return 'resolved'
  if (['progress', 'in_progress', 'working', 'running', 'watching', 'review', 'pending_review'].includes(s)) return 'progress'
  if (['new', 'open', 'pending', 'todo', 'pending_me'].includes(s)) return 'new'
  const prefix = /^\s*\[([a-z_-]+)\]/iu.exec(rawText)?.[1]?.toLowerCase()
  if (prefix) return classifyItemLane(prefix)
  return 'new'
}

export function normalizeStructuredRows(ctx, session) {
  const episodes = (ctx.ui?.data?.episodes ?? []).filter(ep =>
    ep.roomId === session.id || ep.members?.some(m => session.episodeIds?.includes(m.id)),
  )
  const fromEpisodes = episodes.map(ep => ({
    id: ep.primaryId || ep.id,
    title: ep.title,
    owner: ep.person || session.source || session.name,
    lane: ep.status === 'done' ? 'resolved' : ep.job?.status === 'running' || ep.status === 'watching' ? 'progress' : 'new',
    atMs: Date.now() - (ep.ageHours ?? 1) * 3_600_000,
    timeLabel: ep.tag || `${ep.ageHours ?? 1}h`,
    body: ep.wiki?.map(w => w.text).join('\n') || ep.ownerLabel || '',
  }))
  if (fromEpisodes.length) return fromEpisodes

  const resultStatusById = new Map(
    (session.results ?? []).map(r => [r.id ?? r.itemId, r.status ?? r.state ?? r.lane]),
  )

  return (session.messages ?? []).map((m, idx) => {
    const rawBody = String(m.text ?? '')
    const rawStatus = m.status ?? m.state ?? m.lane ?? m.meta?.status ?? resultStatusById.get(m.id)
    return {
      id: m.id || `item-${idx + 1}`,
      title: rawBody.split('\n')[0].slice(0, 120) || `#${idx + 1}`,
      owner: m.sender || m.name || session.source || '',
      lane: classifyItemLane(rawStatus, rawBody),
      atMs: Number(m.at) || 0,
      timeLabel: m.time || (m.at ? new Date(m.at).toLocaleString(isEn() ? 'en-US' : 'zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''),
      body: rawBody,
    }
  })
}

export function builtinStructuredPage(ctx, session) {
  const { esc, text } = ctx
  const defaultMode = session.surface === 'builtin:board' ? 'board' : 'table'
  const viewState = (ctx.state.structuredViews ??= new Map())
  const st = viewState.get(session.id) ?? { mode: defaultMode, owner: '', ascending: false }
  st.revision = `${session.updatedAt ?? 0}:${session.messages?.length ?? 0}`
  viewState.set(session.id, st)

  const allRows = normalizeStructuredRows(ctx, session)
  const owners = [...new Set(allRows.map(r => r.owner).filter(Boolean))]
  const laneLabels = {
    new: t('btable_lane_new'),
    progress: t('btable_lane_progress'),
    resolved: t('btable_lane_resolved'),
  }

  const hud = `
    <div class="row" role="group" style="gap:6px">
      <button type="button" class="sx-chip ${st.mode === 'table' ? 'on' : ''}" data-bt-view="table">${esc(t('btable_view_table'))}</button>
      <button type="button" class="sx-chip ${st.mode === 'board' ? 'on' : ''}" data-bt-view="board">${esc(t('btable_view_board'))}</button>
    </div>
    <div class="row" style="gap:8px">
      <output class="text-xs muted" data-bt-count></output>
      <select class="mini-select" data-bt-owner aria-label="${esc(t('btable_col_owner'))}">
        <option value="">${esc(t('btable_all_owners'))}</option>
        ${owners.map(o => `<option value="${esc(o)}" ${st.owner === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}
      </select>
    </div>`

  const stream = `<div data-bt-contents data-bt-rev="${esc(st.revision)}"></div><dialog class="modal-card wide" data-bt-dialog></dialog>`

  return {
    header: ctx.header(session, text(session.sub || session.source || ''), ctx.eagerBar(session.id, { label: t('conv_pack'), inherit: true }) + ctx.sessionTools(session)),
    body: ctx.frame(hud, stream, '', null),
    bind(root) {
      const contents = root.querySelector('[data-bt-contents]')
      const countEl = root.querySelector('[data-bt-count]')
      const ownerSel = root.querySelector('[data-bt-owner]')
      const dialog = root.querySelector('[data-bt-dialog]')

      function render() {
        const latestRows = normalizeStructuredRows(ctx, session)
        const filtered = latestRows
          .filter(r => !st.owner || r.owner === st.owner)
          .sort((a, b) => st.ascending ? a.atMs - b.atMs : b.atMs - a.atMs)
        if (countEl) countEl.textContent = `${filtered.length}`
        root.querySelectorAll('[data-bt-view]').forEach(btn => {
          const on = btn.dataset.btView === st.mode
          btn.classList.toggle('on', on)
          btn.setAttribute('aria-pressed', String(on))
        })

        if (session.failed) {
          contents.innerHTML = `<div role="alert" class="panel-warn">${esc(t('tree_failed'))}</div>`
          return
        }
        if (!filtered.length) {
          contents.innerHTML = `<div class="empty-box">${esc(t('conv_pack_empty'))}</div>`
          return
        }

        if (st.mode === 'board') {
          contents.innerHTML = `<div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px">
            ${['new', 'progress', 'resolved'].map(lane => {
              const items = filtered.filter(r => r.lane === lane)
              const badgeCls = lane === 'resolved' ? 'badge-green' : lane === 'progress' ? 'badge-purple' : 'badge-warn'
              return `<section class="panel-card" data-bt-lane="${lane}" style="padding:12px;gap:8px;align-content:start">
                <div class="between"><span class="badge ${badgeCls}">${esc(laneLabels[lane])}</span><span class="mono text-xs muted">${items.length}</span></div>
                ${items.map(r => `<article class="sx-item" style="padding:10px">
                  <button type="button" class="btn-link bold" style="text-align:left" data-bt-open="${esc(r.id)}">${esc(r.title)}</button>
                  ${r.body && r.body !== r.title ? `<div class="text-xs muted truncate">${esc(r.body)}</div>` : ''}
                  <div class="between text-xs muted" style="margin-top:4px"><span>${esc(r.owner)}</span><span class="mono">${esc(r.timeLabel)}</span></div>
                </article>`).join('') || `<div class="text-xs muted">${esc(t('setup_empty'))}</div>`}
              </section>`
            }).join('')}
          </div>`
        } else {
          contents.innerHTML = `<div class="sx-item" style="padding:0;overflow-x:auto">
            <table style="width:100%;border-collapse:collapse;font-size:13px">
              <thead><tr style="border-bottom:1.5px solid var(--pc-line,#E9E2D8);text-align:left">
                <th style="padding:10px 12px">${esc(t('btable_col_title'))}</th>
                <th style="padding:10px 12px">${esc(t('btable_col_owner'))}</th>
                <th style="padding:10px 12px">${esc(t('btable_col_status'))}</th>
                <th style="padding:10px 12px"><button type="button" class="btn-link" data-bt-sort>${esc(t('btable_col_time'))} ${st.ascending ? '↑' : '↓'}</button></th>
              </tr></thead>
              <tbody>${filtered.map(r => `<tr style="border-bottom:1px solid var(--sm-surface-2,#F6EDE2)">
                <td style="padding:10px 12px"><button type="button" class="btn-link bold" data-bt-open="${esc(r.id)}">${esc(r.title)}</button></td>
                <td style="padding:10px 12px">${esc(r.owner)}</td>
                <td style="padding:10px 12px"><span class="badge ${r.lane === 'resolved' ? 'badge-green' : r.lane === 'progress' ? 'badge-purple' : 'badge-warn'}">${esc(laneLabels[r.lane])}</span></td>
                <td style="padding:10px 12px" class="mono text-xs muted">${esc(r.timeLabel)}</td>
              </tr>`).join('')}</tbody>
            </table>
          </div>`
        }
      }

      root.querySelectorAll('[data-bt-view]').forEach(btn => {
        btn.onclick = () => { st.mode = btn.dataset.btView; render() }
      })
      if (ownerSel) ownerSel.onchange = () => { st.owner = ownerSel.value; render() }
      contents?.addEventListener('click', ev => {
        if (ev.target.closest('[data-bt-sort]')) {
          st.ascending = !st.ascending
          render()
          return
        }
        const openId = ev.target.closest('[data-bt-open]')?.dataset.btOpen
        if (openId && dialog) {
          const row = normalizeStructuredRows(ctx, session).find(r => r.id === openId)
          if (!row) return
          dialog.innerHTML = `<div class="modal-head"><h3 class="modal-title">${esc(row.title)}</h3>
            <button type="button" class="btn-pill" data-bt-close>${esc(t('settings_close'))}</button></div>
            <div class="row-wrap text-xs muted" style="gap:8px;margin-bottom:10px">
              <span class="badge badge-neutral">${esc(laneLabels[row.lane])}</span>
              <span>${esc(row.owner)}</span>
              <span class="mono">${esc(row.timeLabel)}</span>
            </div>
            <div class="text-sm leading" style="white-space:pre-wrap">${esc(row.body)}</div>`
          dialog.querySelector('[data-bt-close]').onclick = () => dialog.close()
          dialog.showModal()
        }
      })
      render()
    },
  }
}
