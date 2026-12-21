import { t } from './i18n.js'

export const canManageAutomations = data => data.connection?.mode === 'local' && data.can?.routines === true

const isAgent = row => row.kind === 'assistant' || row.kind === 'superagent'

export function automationAgents(ws) {
  return ws.sessions.filter(row => isAgent(row) && row.specId &&
    ws.setups[row.specId]?.spec?.enabled)
}

export function runTargets(ws, specId) {
  return ws.sessions.filter(row => (isAgent(row) && row.specId === specId) ||
    (row.kind === 'worktree' && !row.remote && row.enabled !== false && row.foregroundSpecId === specId &&
      ws.setups[specId]?.spec?.workspaceMode === 'inherit'))
}

export const chatTargets = ws => ws.sessions.filter(row =>
  (row.kind === 'person' || row.kind === 'group') && row.canDeliver && !row.muted && row.level !== 'observe')

export function chatBlock(ws, specId, routine) {
  if (routine?.plan?.origin === 'pack' || routine?.match?.builtin === 'look_around') return t('auto_chat_readonly')
  const spec = ws.setups[specId]?.spec
  if (spec?.autonomy === 'observe') return t('auto_chat_observe')
  if (!chatTargets(ws).length) return t('auto_chat_missing')
  return ''
}

export function clockSchedule(expr) {
  const match = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5)$/.exec(expr)
  if (!match || Number(match[1]) > 59 || Number(match[2]) > 23) return null
  const [, minutes, hours, days] = match
  return { frequency: days === '*' ? 'daily' : 'weekdays', time: hours.padStart(2, '0') + ':' + minutes.padStart(2, '0') }
}

function schedule(values) {
  if (values.frequency === 'custom') {
    const expr = values.scheduleExpr.trim()
    if (!expr) throw Error(t('auto_schedule_required'))
    return expr
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(values.time)) throw Error(t('auto_schedule_required'))
  const [hours, minutes] = values.time.split(':')
  return [Number(minutes), Number(hours), '*', '*', values.frequency === 'weekdays' ? '1-5' : '*'].join(' ')
}

export function automationPayload(ws, values, routine) {
  const title = values.title.trim()
  const instructions = values.instructions.trim()
  if (!title || !instructions) throw Error(t('auto_fields_required'))
  const origin = routine?.plan.origin ?? 'owner'
  const agentSpecId = origin === 'owner' ? values.agentSpecId : routine.agentSpecId
  if (!agentSpecId || (origin === 'owner' && !automationAgents(ws).some(row => row.specId === agentSpecId))) {
    throw Error(t('auto_agent_missing'))
  }
  if (values.runsIn && !runTargets(ws, agentSpecId).some(row => row.id === values.runsIn)) throw Error(t('auto_target_missing'))
  if (values.chat && chatBlock(ws, agentSpecId, routine)) throw Error(chatBlock(ws, agentSpecId, routine))
  if (values.chat && !chatTargets(ws).some(row => row.id === values.chat)) throw Error(t('auto_target_missing'))
  const plan = {
    instructions,
    runsIn: values.runsIn ? { kind: 'session', sessionId: values.runsIn } : { kind: 'new' },
    resultsTo: {
      session: Boolean(values.session), briefing: Boolean(values.briefing),
      ...(values.chat ? { chat: values.chat } : {}),
    },
    silentWhenIdle: Boolean(values.silentWhenIdle), origin,
  }
  const payload = { title, agentSpecId, plan }
  if (!routine) payload.kind = 'cron'
  if (!routine || routine.kind === 'cron') {
    payload.scheduleExpr = schedule(values)
    const timeZone = values.timeZone.trim()
    if (timeZone) {
      try { new Intl.DateTimeFormat(undefined, { timeZone }) }
      catch { throw Error(t('auto_invalid_zone')) }
      payload.match = { ...routine?.match, timeZone }
    } else if (routine?.match?.timeZone || !routine) throw Error(t('auto_invalid_zone'))
  }
  return payload
}
