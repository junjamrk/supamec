import { z } from 'zod'
import type { AudienceScope, PerceptionEvent } from './types.ts'
import type { Change } from '../domain.ts'

const id = z.string().trim().min(1)
const visibility = {
  audienceScope: z.custom<AudienceScope>(s => typeof s === 'string' && /^(local_private$|(dm|group|repo|system):.+$)/u.test(s)),
  sensitivity: z.enum(['normal', 'l4', 'unknown']).optional(),
}

// The connector maps an archived change. Identity and event time always come from the host.
export const sourcePerceptionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('artifact'), ...visibility, artifactKey: id,
    artifactKind: z.enum(['pr','git_branch','commit','doc','ticket','alert','build','calendar_meeting','signal']),
    title: id, summary: z.string().optional(), authorId: id.nullish(),
    collaboratorIds: z.array(id).optional(), touchedPaths: z.array(id).optional(),
    state: z.enum(['open','updated','merged','closed','build_failed','build_ok','alert_firing','recovered']),
    explicitRefs: z.array(id).optional(), projectHint: id.nullish(),
    attributes: z.record(z.union([z.string(), z.number(), z.boolean()])).optional(),
  }).strict(),
  z.object({
    kind: z.literal('meeting'), ...visibility, meetingId: id, title: id, speakerId: id,
    isSelf: z.boolean(), text: z.string(), attendeeIds: z.array(id), meetingEnded: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal('presence'), frontApp: id, windowTitle: z.string().nullish(), activeUrl: z.string().nullish(),
    repoPath: z.string().nullish(), gitBranch: z.string().nullish(), axErrorSnippet: z.string().nullish(),
    idleSeconds: z.number().finite().nonnegative(), micActive: z.boolean(), inMeeting: z.boolean().optional(),
    gitChanged: z.boolean().optional(), locked: z.boolean().optional(), inCalendarMeetingId: id.nullish(), focusMode: id.nullish(),
  }).strict(),
])

export type SourcePerception = z.infer<typeof sourcePerceptionSchema>

export function projectSourceChange(input: SourcePerception, owner: string, row: Change, privateArchive: boolean): PerceptionEvent {
  const event = sourcePerceptionSchema.parse(input)
  if (privateArchive && event.kind !== 'presence') {
    event.audienceScope = 'local_private'
    event.sensitivity = 'l4'
  }
  return { ...event, owner, eventId: row.id, timestampMs: Date.parse(row.occurredAt) }
}
