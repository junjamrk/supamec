import type { Ref } from '../domain.ts'
import type { Store } from '../storage/store.ts'
import type { ChatLane } from '../derive/chat-cross-room.ts'
import type { ChatLine } from '../derive/chat-intake-types.ts'
import { candidateAt } from './rubric.ts'
import type { Candidates, ReadingWork, WorkBatch } from './work.ts'
import type { MatterRecord } from '../contracts/plan-to-nine.ts'
import { ClueIndex } from '../perception/clues/clue-index.ts'
import { UnifiedMatterLedger } from '../personal/matters.ts'

import { artifactEvidence, readingEvidence } from './artifacts.ts'

export type GrantedEvidence = NonNullable<ReturnType<typeof artifactEvidence>> | {
  accountId: string
  stream: string
  eventId: Ref
}
type Authorize = (target: Candidates[number]) => Promise<GrantedEvidence | undefined>

/**
 * The message and the matter are about one thing, so their boxes become one. Neither leaves a box it is
 * already in, and what the owner took apart stays apart.
 */
function joinClue(store: Store, ledger: UnifiedMatterLedger, owner: string, event: Ref, matter: MatterRecord, at: number) {
  const placed = store.rawDb.prepare(`SELECT situation_id FROM situation_episodes
    WHERE owner=? AND json_extract(event_refs_json,'$[0]')=? AND situation_id IS NOT NULL LIMIT 1`).get(owner, event)
  if (!placed) return
  const index = new ClueIndex(store.rawDb), frame = index.find(owner, String(placed.situation_id))
  if (matter.excludedClueFrameIds.includes(frame)) return
  if (!matter.clueFrameId) ledger.assignClueFrame({ owner, matterId: matter.matterId, clueFrameId: frame, actor: 'agent', nowMs: at })
  else if (!store.rawDb.prepare(`SELECT 1 FROM clue_frame_exclusions x JOIN chat_signals c ON c.item=x.item_id
    WHERE x.owner=? AND x.frame_id=? AND c.anchor=?`).get(owner, matter.clueFrameId, event)) {
    index.union(owner, matter.clueFrameId, frame, 'same_matter via ' + event, at)
  }
}

/** Reconcile recorded facts after the perception projection commits. This stage never calls a model. */
export async function projectReading(
  store: Store, work: ReadingWork, lane: ChatLane, job: WorkBatch, line: ChatLine, at: number,
  authorize: Authorize, current: () => boolean,
) {
  const entry = work.get(job, line.id)
  if (!entry?.judgment) return
  const { answered, same_matter } = entry.judgment
  const s = lane.scope
  const findings = work.findings(job, line.id)
  const heading = findings.find(row => row.kind !== 'link')?.summary
  const targets = new Map<Ref, GrantedEvidence>()
  const candidate = candidateAt(entry.candidates, same_matter)
  // Major #12 fix: Non-chat `matter:` candidates accepted by `same_matter` are projected by
  // canonical matter/clue frame ID instead of being dropped when no chat readingLane exists!
  const acceptedNonChatMatterId =
    candidate && !entry.linked_at && candidate.scope.startsWith('matter:')
      ? (candidate.item ?? candidate.scope.slice('matter:'.length))
      : undefined
  if (candidate && !entry.linked_at && !acceptedNonChatMatterId) {
    const target = await authorize(candidate)
    if (target) targets.set(target.eventId, target)
  }
  for (const finding of findings) {
    if (finding.kind !== 'link' || !finding.target) continue
    const ref = entry.candidates.find(ref => ref.event === finding.target)
    if (ref?.scope.startsWith('matter:')) continue
    const target = await authorize(ref ?? { scope: job.scope, version: job.version, event: String(finding.target) as Ref })
    if (target) targets.set(target.eventId, target)
  }
  const parent = !entry.linked_at && answered && line.replyTo
    ? await authorize({ scope: job.scope, version: job.version, event: line.replyTo }) : undefined
  const single = { ...job, ids: [line.id] }
  const row = current() && readingEvidence(store, lane, line.id)
  if (!row) return work.wait(single, 'permission')
  const bridge = store.context.services.perceptionBridge
  if (!bridge && (heading || targets.size || parent)) return work.wait(single, 'projection')
  const input = {
    owner: s.owner, accountId: s.sessionOwner, stream: s.stream, eventId: line.id,
    msgTs: Date.parse(line.at), isSelf: line.own, artifact: artifactEvidence(lane, row),
  }
  store.transaction(() => {
    if (acceptedNonChatMatterId && candidate) {
      const ledger = new UnifiedMatterLedger(store.rawDb, { nowMs: () => at })
      const targetMatter = ledger.getMatter(s.owner, acceptedNonChatMatterId)
      if (targetMatter) {
        joinClue(store, ledger, s.owner, row.id, targetMatter, at)
        const quote = line.text.trim().slice(0, 240)
        work.finding(job, { id: line.id, kind: 'link', summary: quote.slice(0, 80), quote, related: candidate.event },
          at, entry.adoption?.kinds.includes('same_matter') ? entry.adoption.call : entry.judge_call ?? undefined)
      }
    }
    for (const target of targets.values()) {
      if (bridge?.applyReading({ ...input, answered: false, sameMatter: target }) === 'waiting') {
        work.wait(single, 'projection')
        return
      }
      if (candidate?.event === target.eventId && !entry.linked_at) {
        const quote = line.text.trim().slice(0, 240)
        work.finding(job, { id: line.id, kind: 'link', summary: quote.slice(0, 80), quote, related: target.eventId },
          at, entry.adoption?.kinds.includes('same_matter') ? entry.adoption.call : entry.judge_call ?? undefined)
      }
    }
    if (bridge?.applyReading({
      ...input, answered: Boolean(parent), replyTo: parent?.eventId, promote: heading ? String(heading) : undefined,
    }) === 'waiting') {
      work.wait(single, 'projection')
      return
    }
    work.projected(job, line.id, at)
  })
}
