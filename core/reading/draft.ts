import type { ScopedAutoAuthorityFact } from '../contracts/plan-to-nine.ts'
import { isDeepStrictEqual } from 'node:util'
import type { Change, Ref } from '../domain.ts'
import { handleInbound } from '../sessions/inbound.ts'

export type ReadingDraft = {
  owner: string
  connector: string
  member: Ref
  stream: Ref
  version: string
  event: Ref
  rev: Change['rev']
  receivedAt: number
  replyText: string
  replyRisk?: import('./conversation.ts').Detail['replyRisk']
  settles?: boolean
  model: string
  task?: import('./task-gate.ts').TaskTicket
  followUp?: import('./follow-up.ts').FollowUp
  needsOwner: boolean
  claimRevisions?: Record<string, string>
  scopedFacts?: readonly ScopedAutoAuthorityFact[]
  /** True when drafted purely for E4 shadow calibration on a sampled `observe` turn (never sends). */
  shadowOnly?: boolean
  untrusted?: boolean
  stillAllowed?: () => boolean
}

type Inbound = Parameters<typeof handleInbound>[0]

/** The key of the reply, undefined when there is none to give, and null when what it was written from no longer holds:
 * the message is then still unanswered. */
export type StagedReply = string | undefined | null

export async function stageReadingDraft(deps: Inbound, draft: ReadingDraft, scopeCurrent: () => boolean): Promise<StagedReply> {
  const { owner, source, member, version, row, store } = deps
  const { event, model, replyText } = draft
  if (draft.owner !== owner || draft.connector !== source || draft.member !== member || draft.version !== version ||
      event !== row.id || row.stream !== draft.stream || (row.rev ?? '') !== (draft.rev ?? '') ||
      (row.isSelf && draft.followUp?.kind !== 'reminder' && draft.task?.completion !== row.id) || row.authorKind !== 'human' || !model || !replyText.trim()) return

  // The owner's own word against a reply. It is not a reason to write another one.
  const unwanted = () => store.outbound.isStopped(owner) || store.funnel.isMuted(owner, { stream: row.stream, sender: row.author })
  const holds = () => {
    if (draft.stillAllowed?.() === false || !scopeCurrent()) return false
    const latest = store.archive.current(event, { connector: source, sessionOwner: member })
    return !!latest && latest.stream === row.stream && latest.rev === row.rev && latest.isSelf === row.isSelf &&
      latest.author === row.author && isDeepStrictEqual(latest.content, row.content)
  }
  let refused = false
  const check = (ok: boolean) => { refused ||= !ok; return ok }
  const current = () => !unwanted() && check(holds())
  const verify = async () => current() && check(await deps.verify()) && current()
  const key = current() ? await handleInbound({ ...deps, verify }, { ...draft, current }) : undefined
  return key ?? (refused && !unwanted() ? null : undefined)
}
