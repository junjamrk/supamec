import { t } from './i18n.js'
import { levelLabel, levels } from './session-view.js'

/**
 * Twin Controls (`1.5` per-session `[AI分身]` toggle graduating `ai-label.js` without localStorage,
 * `E4` Shadow-Draft 1-click level-up banner & auto-demotion notice) and
 * Weekly Decision Log Analytics (`B5`).
 */

export function renderSessionAiLabelControlHtml(session, esc, canEdit = true) {
  const enabled = session?.aiLabel !== false
  return `<section class="sx-side-card" data-ai-label-card>
    <div class="between" style="gap:8px">
      <strong class="text-xs">${esc(t('twin_ai_label'))}</strong>
      <button type="button" role="switch" data-twin-ai-label aria-checked="${enabled}" ${canEdit ? '' : 'disabled'}
        class="pc-switch ${enabled ? 'on' : ''}"><span class="pc-switch-knob"></span></button>
    </div>
    <div class="text-xs muted" style="margin-top:6px" data-ai-label-sample>${esc(t('twin_ai_label_sample'))}</div>
    <div role="alert" class="text-xs" style="color:#E04F33;margin-top:4px" data-ai-label-error hidden></div>
  </section>`
}

export function bindSessionAiLabelControl(root, ctx, session) {
  const sw = root?.querySelector('[data-twin-ai-label]')
  const errEl = root?.querySelector('[data-ai-label-error]')
  if (!sw || !session) return
  sw.onclick = async () => {
    if (sw.disabled) return
    const next = sw.getAttribute('aria-checked') !== 'true'
    sw.disabled = true
    if (errEl) { errEl.hidden = true; errEl.textContent = '' }
    try {
      await ctx.patchSession(session.id, { aiLabel: next })
      sw.setAttribute('aria-checked', String(next))
      sw.classList.toggle('on', next)
    } catch (err) {
      const msg = err?.message || t('session_unsaved')
      if (errEl) { errEl.textContent = msg; errEl.hidden = false }
      ctx.error?.(msg)
    } finally {
      if (sw.isConnected) sw.disabled = false
    }
  }
}

function parseLevelToken(str) {
  if (typeof str !== 'string') return ''
  for (const lv of [...levels].reverse()) {
    if (str.includes(lv)) return lv
  }
  return ''
}

function normalizeResultCalibration(raw, session, weeklyReport) {
  if (!raw || typeof raw !== 'object') return null
  const rawId = typeof raw.id === 'string' ? raw.id : ''
  if (rawId.startsWith('shadow-promote/') || raw.kind === 'suggest_one_click_upgrade' || raw.calibrationId) {
    const calibrationId = String(
      raw.calibrationId ?? (rawId.startsWith('shadow-promote/') ? rawId.slice('shadow-promote/'.length) : rawId),
    ).trim()
    if (!calibrationId) return null
    const recommendedLevel = raw.recommendedLevel || parseLevelToken(raw.title) || parseLevelToken(calibrationId)
    const weeklyRate = Number.isFinite(weeklyReport?.shadowDraftMatchRate) ? weeklyReport.shadowDraftMatchRate : undefined
    return {
      ...raw,
      kind: 'suggest_one_click_upgrade',
      calibrationId,
      ...(recommendedLevel ? { recommendedLevel } : {}),
      ...(raw.shadowMatchRate == null && weeklyRate !== undefined ? { shadowMatchRate: weeklyRate } : {}),
    }
  }
  if (rawId.startsWith('shadow-demote/') || raw.kind === 'applied_automatic_downgrade') {
    const recommendedLevel = raw.recommendedLevel || raw.currentLevel || parseLevelToken(raw.title) || session?.level
    return {
      ...raw,
      kind: 'applied_automatic_downgrade',
      currentLevel: recommendedLevel,
    }
  }
  return null
}

export function resolveSessionCalibration(session, weeklyReport = null) {
  if (session?.calibration) return normalizeResultCalibration(session.calibration, session, weeklyReport) ?? session.calibration
  for (const r of session?.results ?? []) {
    if (r?.sessionId && session?.id && r.sessionId !== session.id) continue
    const norm = normalizeResultCalibration(r, session, weeklyReport)
    if (norm) return norm
  }
  const fromWeekly = (weeklyReport?.calibrations ?? []).find(c => c?.sessionId === session?.id)
  if (fromWeekly) return normalizeResultCalibration(fromWeekly, session, weeklyReport) ?? fromWeekly
  return null
}

export function renderShadowCalibrationBannerHtml(session, calibration, esc) {
  const cal = calibration ?? resolveSessionCalibration(session)
  if (!cal) return ''
  const calId = String(cal.calibrationId ?? (typeof cal.id === 'string' && cal.id.startsWith('shadow-promote/') ? cal.id.slice('shadow-promote/'.length) : cal.id ?? '')).trim()
  const recIndex = levels.indexOf(cal.recommendedLevel)
  const curIndex = levels.indexOf(cal.currentLevel ?? session?.level)
  if (cal.kind === 'suggest_one_click_upgrade' && calId && (recIndex >= 0 || cal.title || cal.text)) {
    const hasExactStats = Number.isFinite(cal.comparedSampleCount) && Number.isFinite(cal.shadowMatchRate) && recIndex >= 0
    const summaryText = cal.text
      ? cal.text
      : hasExactStats
        ? t('twin_shadow_promote', {
            count: cal.comparedSampleCount,
            rate: Math.round(cal.shadowMatchRate * 100),
            level: levelLabel(recIndex),
          })
        : (cal.title || (recIndex >= 0 ? levelLabel(recIndex) : calId))
    return `<article class="mec-focus-card sx-suggest" data-shadow-calibration="upgrade" style="border-color:#14B8A6">
      <div class="between row-wrap" style="gap:8px">
        <span class="text-xs"><strong>✦ ${esc(summaryText)}</strong></span>
        <button type="button" class="btn-ink-sm" data-calibration-id="${esc(calId)}" data-promote-level="${esc(cal.recommendedLevel ?? '')}">${esc(t('twin_shadow_promote_btn'))}</button>
      </div>
      <div role="alert" class="text-xs" style="color:#E04F33;margin-top:4px" data-calibration-error hidden></div>
    </article>`
  }
  if (cal.kind === 'applied_automatic_downgrade') {
    const lvl = curIndex >= 0 ? levelLabel(curIndex) : String(cal.currentLevel ?? session?.level ?? 'ask')
    const noticeText = cal.text || cal.title || t('twin_auto_demoted', { level: lvl })
    return `<div class="mec-fold-card" data-shadow-calibration="downgrade" style="border-color:#EAA825;background:rgba(234,168,37,0.14)">
      <span class="text-xs">↓ ${esc(noticeText)}</span>
    </div>`
  }
  return ''
}

export function bindShadowCalibrationBanner(root, ctx, session) {
  const btn = root?.querySelector('[data-calibration-id]')
  const errEl = root?.querySelector('[data-calibration-error]')
  if (!btn || !session) return
  btn.onclick = async () => {
    const calibrationId = btn.dataset.calibrationId?.trim()
    if (!calibrationId) return
    btn.disabled = true
    if (errEl) { errEl.hidden = true; errEl.textContent = '' }
    try {
      await ctx.apiPost(`/core/sessions/${encodeURIComponent(session.id)}/calibration/accept`, {
        calibrationId,
      })
      await ctx.refresh?.()
    } catch (err) {
      const msg = err?.message || t('session_unsaved')
      if (errEl) { errEl.textContent = msg; errEl.hidden = false }
      ctx.error?.(msg)
    } finally {
      if (btn.isConnected) btn.disabled = false
    }
  }
}

export async function readWeeklyDecisionReport(apiGet) {
  return apiGet('/core/sources/decisions/weekly?days=7')
}

export function renderWeeklyDecisionLogHtml(ctx, report) {
  if (!report) return ''
  const { esc, group, item, badge } = ctx
  const deferred = report.deferredCount ?? report.countsByKind?.defer_to_briefing ?? 0
  const rate = report.shadowDraftMatchRate != null ? Math.round(report.shadowDraftMatchRate * 100) : null
  const cost = Number(report.totalCostUsd ?? 0).toFixed(3)

  return group(t('decision_log_title')) +
    item({
      title: t('decision_log_wakes', { wakes: report.wakeCount ?? 0, silences: report.silenceCount ?? 0 }),
      badge: badge('badge-green', '7d'),
      desc: t('decision_log_interrupts', { interrupts: report.interruptCount ?? 0, deferred }),
      meta: `${t('decision_log_outcomes', {
        adopted: report.adoptedCount ?? 0,
        edited: report.editedCount ?? 0,
        rejected: report.rejectedCount ?? 0,
        undos: report.undoCount ?? 0,
      })} · ${t('decision_log_owner_first', { n: report.ownerHandledFirstCount ?? 0 })}${rate != null ? ' · ' + t('decision_log_shadow_rate', { rate }) : ''} · $${esc(cost)}`,
    })
}
