export const title = "A pending answer and a reminder in the same conversation"

function intent(v, key) {
  if (v.writer[key] === 'checking') return 'Checking the account before posting'
  if (v.writer[key] === 'sent') return 'At the provider, waiting for the receipt'
  const state = v.row[key].state
  if (state === 'missing') {
    if (key === 'reminder') return v.matter.timer === 'queued' ? 'Reminder due' : 'Scheduled'
    if (v.reader.phase === 'held') {
      const parent = ['Prerequisite open', 'Prerequisite closed', 'Prerequisite reopened', 'Prerequisite closed again'][v.matter.parent]
      const conflict = ['', ', conflict open', ', conflict cleared'][v.matter.conflict]
      return parent + conflict + (v.core.restarted ? ', still waiting after restart' : ', waiting')
    }
    if (v.reader.phase === 'done') return 'Original message lost'
    return 'Reading the question'
  }
  return {
    draft: 'Draft ready', submitted: 'Interrupted before recording the result',
    owner: 'Waiting for the owner', confirmed: 'Sent', denied: 'Retired',
    unknown: 'Waiting for confirmation',
  }[state]
}

export function state(v) {
  const common = !v.core.up ? 'Core stopped' : v.posted.answer + v.posted.reminder > 1 ? 'Two copies delivered'
    : v.matter.closed ? 'Matter closed' : undefined
  const answer = common ?? intent(v, 'answer')
  if (v.matter.timer === 'none') return answer
  return { Answer: answer, Reminder: common ?? intent(v, 'reminder') }
}

const actions = {
  Idle: 'nothing changes',
  CloseTarget: 'the matter closes', Release: 'the reader can try again',
  Retire: 'the reader stops waiting for a closed matter',
  Withdraw: 'the reader withdraws the old draft', ReadStarts: 'the reader checks prerequisites',
  ReadParent: 'the reader asks about the prerequisite', ReadTarget: 'the reader asks about this matter',
  DraftSaved: 'the agent returns the answer', PointerSaved: 'the message links to the saved draft',
  TimerDue: 'the reminder becomes due', ReminderSaved: 'the reminder is drafted',
  Crash: 'Core stops', Restart: 'Core starts again', ReceiptAppears: 'a receipt becomes available',
  RetryUnknown: 'Core retries without the owner',
}

export function step(action, from, to) {
  if (action === 'ParentChanges') return to.matter.parent === 2 ? 'the source reopens the prerequisite' : 'the prerequisite closes'
  if (action === 'ConflictChanges') return to.matter.conflict === 1 ? 'a conflict is added' : 'the conflict clears'
  if (action === 'ChangeConversation') return {
    late: 'the computer sleeps past the deadline', newer: 'a new message arrives',
    lowered: 'the owner lowers the level', restored: 'the owner restores the level',
  }[to.clock]
  const key = Object.keys(to.row).find(k => from.row[k].state !== to.row[k].state || to.writer[k] !== from.writer[k])
  if (action === 'Claim') return to.writer[key] === 'checking' ? 'Core claims the draft' : 'Core hands it back'
  if (action === 'Post') return to.writer[key] === 'sent' ? 'the provider receives it' : 'the writer stops before sending'
  if (action === 'ReadBack' || action === 'Lookup') {
    return key && to.row[key].state === 'confirmed' ? 'the channel confirms delivery' : 'the channel cannot confirm delivery'
  }
  return actions[action]
}
