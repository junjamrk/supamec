import { isEn, t } from './i18n.js'
import { interval } from './reading-session.js'

const locale = () => isEn() ? 'en-US' : 'zh-CN'
// Infrequent calls can average below 0.005 per run. Keep those distinct from zero.
const number = n => n.toLocaleString(locale(), n > 0 && n < .01 ? { maximumSignificantDigits: 2 } : { maximumFractionDigits: 2 })
const price = n => t('brief_read_cost', { n: n.toLocaleString(locale(), { maximumSignificantDigits: 6 }) })

/** An agent reads its whole context again at every step. What it re-read is said apart from what was new. */
export function usageText({ input, output, cached = 0 }, format = number) {
  return t(cached ? 'usage_reread' : 'usage_new', { fresh: format(input - cached), output: format(output), reread: format(cached) })
}

function amount(role, usage) {
  const { calls, measured, estimated, unreported, pending, costUsd } = usage
  const parts = [t('brief_read_' + role + (calls === 1 ? '_once' : ''), { n: number(calls) })]
  if (measured + estimated) parts.push(usageText(usage))
  if (estimated) parts.push(t('brief_read_estimated', { n: number(estimated) }))
  if (unreported > pending) parts.push(t('brief_read_unreported', { n: number(unreported - pending) }))
  if (pending) parts.push(t('brief_read_pending', { n: number(pending) }))
  if (costUsd !== null) parts.push(price(costUsd))
  return parts.join(isEn() ? ', ' : '，') + (isEn() ? '.' : '。')
}

function limitText({ pool, lane, mode }) {
  if (!pool) return t(mode === 'paused' ? 'brief_read_paused' : 'brief_read_resumed')
  const kind = pool === 'metered' || pool === 'local' ? pool : 'subscription'
  return t('brief_read_' + kind) + ' · ' + t('brief_read_' + mode, { lane: t('brief_read_' + lane) })
}

export function briefCopy(entry) {
  const { note } = entry
  switch (note?.kind) {
    case 'usage': return {
      title: t('brief_read_usage', { day: note.day }),
      text: [amount('reading', note.reading), amount('owner', note.owner)].join(isEn() ? ' ' : ''),
    }
    case 'limit': return { title: t('brief_read_change'), text: limitText(note) }
    case 'depth': {
      const level = note.level === 'digest' ? interval(note.intervalMs) : t('intake_level_' + note.level)
      const parts = [t(note.pinned ? 'intake_pinned' : 'intake_auto', { level })]
      if (!note.pinned) parts.push(t('intake_reason_' + note.reason))
      if (note.level === 'deep') parts.push(interval(note.intervalMs))
      return { title: entry.title, text: parts.join(' · ') }
    }
    default: return entry
  }
}

function waitReason(reason) {
  if (reason === 'no_reading_source') return t('reading_no_source')
  if (reason === 'paused') return t('reading_paused')
  const known = ['limit', 'deadline', 'invalid_response', 'provider_error', 'privacy', 'permission', 'unsupported', 'depth']
  return t('reading_wait_' + (known.includes(reason) ? reason : 'other'))
}

export function waitText(reason) {
  return t('auto_history_waiting') + ' · ' + waitReason(reason)
}

export function routineUsage(usage, detail = false) {
  const { runs, input, output, costUsd, calls } = usage
  const parts = []
  if (runs) parts.push(t('auto_usage'))
  parts.push(t('reading_calls', { n: number(calls) }))
  if (input === null || output === null) parts.push(t('auto_usage_unreported'))
  else parts.push(usageText({ input, output, cached: usage.cached ?? 0 }))
  if (usage.estimated || usage.estimatedRuns) parts.push(t('auto_usage_estimated'))
  if (calls && costUsd !== null) parts.push(price(costUsd))
  if (detail && runs) parts.push(t(runs === 1 ? 'auto_usage_once' : 'auto_usage_count', { n: number(runs) }))
  return parts.join(' · ')
}

export function runDetails(run) {
  const time = new Date(run.startedAt).toLocaleString(locale(), {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  })
  const state = run.state === 'waiting' ? waitText(run.readingWait)
    : t(run.state === 'failed' ? 'auto_history_failed_run' : 'auto_history_' + run.state)
  return { time, state, usage: run.usage ? routineUsage(run.usage) : '' }
}
