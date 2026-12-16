import { z } from 'zod'
import type { ChatWorker } from '../derive/chat-worker.ts'
import { formatRef } from '../domain.ts'
import { CorrectionError } from '../knowledge/correction.ts'
import type { OutboundGate } from './gate.ts'

export const calendarReservationRequest = z.object({
  baseVersion: z.string().min(1),
  title: z.string().trim().min(1).max(200),
  startIso: z.string().datetime({ offset:true }),
  durationMinutes: z.number().int().min(1).max(1440),
  confirm: z.literal(true),
}).strict()

/** Owner confirmation binds the verified conversation revision, interval and configured calendar. */
export async function confirmCalendarReservation(chats: ChatWorker | undefined, outbound: OutboundGate,
  owner: string, id: string, account: string, input: unknown) {
  const body = calendarReservationRequest.safeParse(input)
  if (!body.success) throw new CorrectionError(400,'Confirm a title, start time, duration and current obligation version')
  const item = await chats?.calendarReservation(owner,id)
  if (!item) throw new CorrectionError(404,'Chat obligation could not be verified')
  const { baseVersion, title, startIso, durationMinutes } = body.data
  if (item.state !== 'pending_me' || !('actionVersion' in item) || item.actionVersion !== baseVersion ||
      !item.dueAt || Date.parse(startIso) !== Date.parse(item.dueAt)) {
    throw new CorrectionError(409,'Reopen the current dated commitment before confirming')
  }
  const source = item.calendarSourceRef, endIso = new Date(Date.parse(item.dueAt)+durationMinutes*60000).toISOString()
  const draft = outbound.createDraft({
    owner, initiatedBy:'owner', project:item.project, sourceRef:source,
    target:formatRef({platform:'calendar',tenant:'local',kind:'entity',nativeId:account}),
    grantVersion:baseVersion,
    knowledgeRevisions:[], audience:[], sendChannel:'calendar_invite', requestedLevel:'draft', actionKind:'business_write',
    actionIntent:{channel:'calendar_invite',kind:'create_event',target:account,redLines:['commitment'],
      domainIntent:{kind:'calendar.event',channel:'calendar_invite',target:account,operation:'create',title,
        startIso:item.dueAt,endIso,attendees:[],redLines:['commitment']},
      payload:{title,startIso:item.dueAt,endIso,attendees:[],requestId:source,fulfillsObligation:id}},
  })
  const intent = draft.state === 'draft' ? await outbound.approveAndSubmit(owner,draft.idempotencyKey,{
    draftRevision:draft.draftRevision, grantVersion:baseVersion, knowledgeRevisions:[], audience:[], acknowledgedRedLines:true,
  }) : draft
  return {state:intent.state, receipt:intent.receipt, evidence:intent.evidence, key:intent.idempotencyKey}
}
