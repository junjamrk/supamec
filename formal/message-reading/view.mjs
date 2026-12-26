// How /statechart draws one message: where it is, and what the owner can see of it. Reads message 1 only.
export const title = 'One message in a direct conversation'

export function state(v) {
  const m = v.m[1], lane = m.lane === 'history' ? 'history' : 'live'
  if (m.at === 'unsent') return v.conn === 'off' ? 'Source not connected' : v.conn === 'scan' ? 'Source goes through its history' : 'Source connected'
  if (m.passed) return 'Never fetched'
  if (m.at !== 'in') return m.at === 'hidden' ? 'Written, not shown by the source' : 'At the source'
  if (m.lane === 'none' && m.errors >= 5) return m.inbox === 'failed' ? 'Abandoned' : 'Shown waiting for the reader'
  if (m.lane === 'none') return m.tag ? 'Stored as live, waits for the inbox worker' : 'Stored as history, waits for the inbox worker'
  if (m.deep) return m.replies ? 'Read, reply handed over' : v.offence.includes('reply dropped') ? 'Read, reply dropped' : 'Read'
  if (m.wait !== 'none') return lane === 'live' ? 'Shown as not read' : 'Waits, and nobody is told'
  if (v.job.m === 1) return { asking: v.job.stage === 'judge' ? 'Agent judges' : 'Agent drafts', handing: 'Reply is checked', handed: 'Reply handed over' }[v.job.step]
  if (lane === 'history') return m.judged ? 'Judged as history' : m.tag ? 'Live message, read as history' : 'To be judged as history'
  return m.judged ? 'Judged' : 'To be judged as live'
}

export function group(v) {
  const m = v.m[1]
  if (m.at !== 'in') return 'Outside Core'
  if (m.deep) return 'Done'
  if (m.wait !== 'none') return 'Waits'
  return 'Under way'
}

export const colors = { 'Outside Core': 'blue', 'Under way': 'yellow', Waits: 'orange', Done: 'teal' }

const labels = {
  Write: 'the other person writes', Appears: 'the source shows it', Edit: 'the other person edits it', EditStored: 'the new text is stored',
  Age: 'the message is outside the last poll', ReplayPass: 'a prior hour is checked',
  Connect: 'the source connects', ScanEnds: 'the scan is done', Push: 'the source pushes it', PollPass: 'the next poll', Drop: 'the connection drops',
  LevelChanged: 'the owner changes the level of autonomy',
  SignIn: 'the same account signs in again',
  ArrivalFails: 'the reader cannot take this message yet',
  WorkerWaits: 'the inbox worker waits for the network', WorkerGoesOn: 'the inbox worker goes on', Handle: 'the inbox worker takes it', Commit: 'the inbox entry is closed',
  Start: 'its turn', MaterialChanges: 'something the agent was given changes', HandedOver: 'the last check', StageEnds: 'the gate has answered',
  TakenBack: 'the draft is taken back', Fails: 'a call fails', ReadHistory: 'the agent judges it', TriedAgain: 'tried again', Crash: 'Core dies and starts again',
}

export function step(action, from, to) {
  const m = to.m[1]
  if (action === 'Answered') return from.job.stale ? 'the answer is out of date' : 'the agent answers'
  if (action === 'Write' && m.at === 'hidden') return 'the other person writes, the source is behind'
  return labels[action] ?? action
}
