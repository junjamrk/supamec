// The chief page, tasks and the clue canvas: refinements of work.mjs content they need (runs after rooms.mjs).
import { ID } from './ids.mjs'

const detail = (r, id) => r['/api/sessions/' + encodeURIComponent(id)]

// prototype/fixture-desk-api.js grants sending (`can.send`); the reply to 小林 goes out through her chat, so her
// session delivers. With it the priority card and the task detail offer 确认发送 instead of 暂不能发送.
function delivery(r) {
  for (const s of [r['/api/sessions'].sessions.find(row => row.id === ID.lin), detail(r, ID.lin).session]) s.canDeliver = true
}

// prototype/fixture.json titles these items 研发项目 · demo/work!17, 发布 A · APR_801 and 研发项目 · demo/work!23:
// the conclusion names the item, the state lives in the ledger bucket.
const SUBJECT = { 'demo/work!17 · 待我评审': 'demo/work!17', 'APR_801 · 待我审批': 'APR_801', 'demo/work!23 · 我在等评审': 'demo/work!23' }

function subjects(r) {
  const ledger = r['/api/ledger']
  for (const item of [...ledger.pending_me, ...ledger.waiting_other]) {
    if (!SUBJECT[item.conclusion]) continue
    item.priorityReason = item.conclusion = SUBJECT[item.conclusion]
  }
  for (const clue of r['/api/clues?limit=100'].clues) for (const loop of clue.openLoops) loop.title = SUBJECT[loop.title] ?? loop.title
}

// A chat request rests on the message itself (prototype/fixture.json cites 500000 and 500002, kind 消息); only items
// from a system of record carry an observation. History reasons are the message text, unquoted, as in the fixture.
function evidence(r) {
  const ledger = r['/api/ledger']
  for (const item of [...ledger.pending_me, ...ledger.waiting_other]) {
    const chat = item.systemOfRecord === 'chat'
    if (chat) item.evidence = item.evidence.filter(e => e.kind !== 'observation')
    for (const entry of item.history) {
      entry.reason = entry.reason.replace(/^「(.*)」$/u, '$1')
      if (chat) entry.evidence = item.evidence
    }
  }
}

export function desk(r) {
  delivery(r)
  subjects(r)
  evidence(r)
}
