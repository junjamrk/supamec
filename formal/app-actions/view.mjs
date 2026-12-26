// How /statechart draws one order: what the owner sees, and what may be on its way outside. Reads row 1 only.
export const title = 'One order of an installed app'

const outside = { none: '', travelling: ', request on its way', took: ', the server did it', refused: ', the server refused' }

export function state(v) {
  const row = v.row[1]
  if (row === 'none') return 'Not asked for'
  if (row === 'pending') return 'Waiting for the owner'
  if (row === 'scheduled') return 'Waiting out the undo window'
  if (row === 'executing') {
    if (v.work[1] === 'idle') return 'Shown as running, nobody runs it'
    if (v.server[1] !== 'none') return 'Running' + outside[v.server[1]]
    return v.work[1] === 'running' ? 'Running, nothing sent' : 'Approved, starting the app'
  }
  if (row === 'unknown') return `Outcome unknown${v.told[1] ? '' : ', owner not told'}`
  if (row === 'denied') return v.server[1] === 'took' ? 'Not done, but the server did it' : 'Not done'
  return 'Done'
}

export function group(v) {
  if (['none', 'pending', 'scheduled'].includes(v.row[1])) return 'Before'
  return v.row[1] === 'executing' ? 'Running' : v.row[1] === 'unknown' ? 'Open' : 'Settled'
}

export const colors = { Before: 'blue', Running: 'yellow', Open: 'orange', Settled: 'teal' }

const labels = {
  Request: 'the app or the chief asks', SayNo: 'the owner says no', UndoWindowEnds: 'the undo window ends',
  DraftExpires: '30 minutes pass', DraftIsRenewed: 'the request is drafted again', GateRefuses: 'the outbound gate refuses', WorkerSends: 'the app uses its one request', WorkerIsHeldBack: 'an earlier outcome is unknown, so nothing is sent',
  AnswerComes: 'the answer comes', AnswerLost: 'the connection breaks', ActionTimesOut: 'the app says nothing for 45 s',
  WorkerDies: 'the app stops', StopEnds: 'the app is stopped', Restart: 'Core restarts', Wake: 'the app cannot start',
}

export function step(action, from, to) {
  if (action === 'Approve') return to.row[1] === 'denied' ? 'the owner approves, a check refuses' : 'the owner approves'
  if (action === 'GatePasses') return 'the outbound gate lets it through'
  if (action === 'Wake' && to.proc === 'spawning') return 'the app starts'
  if (action === 'WorkerReady' || (action === 'Wake' && to.work[1] === 'running')) return 'the app is ready'
  if (action === 'WorkerReplies') return 'the app answers'
  if (action === 'ServerActs') return to.server[1] === 'took' ? 'the server does it' : 'the server refuses'
  if (action === 'OwnerSettles') return to.row[1] === 'executed' ? 'the owner finds it was done' : 'the owner finds it was not done'
  return labels[action] ?? action
}
