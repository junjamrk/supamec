// How /statechart draws one task and its helper: what the owner sees, and what Core knows beyond that. Reads helper 1 only.
export const title = 'One task handed to a helper'

export function state(v) {
  const h = v.s[1]
  if (h.sess === 'none') return h.task === 'gone' ? 'Hand-out refused' : 'Not handed out'
  if (h.task === 'gone') return 'Hand-out refused'
  if (h.task === 'done') return h.exec === 'none' ? 'Done' : 'Done, and at work again'
  if (h.sess === 'stopped') return 'Stopped'
  if (h.exec === 'starting') return v.paused ? 'Starting in a paused run' : 'Program starting'
  if (h.exec === 'refused') return 'Program closed again'
  if (h.exec === 'running') return v.paused && v.pausing === 0 ? 'Working in a paused run' : 'Working'
  if (h.exec === 'closing') return h.sess === 'blocked' ? 'Turn failed' : 'Turn over, not settled'
  if (h.review !== 'none') return 'Host looks at the result'
  if (h.sess === 'blocked') return 'Blocked'
  if (h.deferred) return 'Waits for an earlier task'
  if (h.queue !== 'none') return 'Queued'
  return 'Claimed, nobody works on it'
}

export function group(v) {
  const h = v.s[1]
  if (h.task === 'done') return 'Settled'
  if (['stopped', 'blocked'].includes(h.sess) || h.task === 'gone') return 'Shown as stopped'
  if (h.exec !== 'none' || h.review !== 'none') return 'Under way'
  return 'Waiting'
}

export const colors = { Waiting: 'blue', 'Under way': 'yellow', 'Shown as stopped': 'orange', Settled: 'teal' }

const labels = {
  HandOut: 'the chief or the owner hands it out', Launch: 'its turn to start', TurnedBack: 'the program is closed', PassOn: 'the message is passed on', Drain: 'a slot is free', ProgramStarts: 'the program is up',
  StartFails: 'the program does not start', TurnFinishes: 'the program answers', TurnFails: 'the program fails',
  Pause: 'the owner pauses', InterruptBegins: 'Pause reaches the helper', InterruptEnds: 'the interrupt is over',
  Resume: 'the owner resumes', Stop: 'the owner stops the run', StopReaches: 'Stop reaches the helper', Kill: 'the helper is stopped',
  Message: 'a message is posted', Deliver: 'the message is delivered', OwnerWrites: 'the owner writes to the helper',
  Crash: 'Core dies and starts again', Quit: 'Core is closed and starts again',
}

export function step(action, from, to) {
  const after = to.s[1]
  if (action === 'ExecutionEnds') return after.exec === 'starting' ? 'Core tries once more' : 'the execution is over'
  if (action === 'ReviewEnds') return after.task === 'done' ? 'the host accepts it' : 'the host does not accept it'
  return labels[action] ?? action
}
