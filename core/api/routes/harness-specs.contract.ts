import { z } from 'zod'
import { defineRoute } from '../contract.ts'
import {
  harnessDiffNoteCreateRequest, harnessDiffNoteSendRequest, harnessKillSessionRequest, harnessPatchSpecRequest, harnessSteerRequest,
  harnessUpsertSpecRequest,
} from '../schemas.ts'
import { sandboxTierSchema } from '../../harness/agent-spec.ts'
import { checkpointSummary, diffNoteSchema } from '../../harness/schema.ts'
import { agentSpecSchema, harnessSessionSchema } from './harness.contract.ts'

export const harnessDiffNoteSchema = diffNoteSchema

export const agentSpecRevisionSchema = z.object({ revision: z.number().int(), spec: agentSpecSchema })

/** What the scheduler holds for a spec after a write. */
export const agentSpecSyncConfirmationSchema = z.object({
  synced: z.literal(true),
  effectiveRevision: z.number().int(),
  activeTriggerCount: z.number().int(),
  activeTriggers: z.array(z.object({
    routineId: z.string(),
    kind: z.enum(['cron', 'event', 'watch_diff', 'sla_due', 'daily_checkin']),
    scheduleExpr: z.string().nullable(),
    state: z.enum(['active', 'paused', 'parked']),
  })),
  sandboxTier: sandboxTierSchema,
  effectiveTools: z.array(z.string()).describe('tools minus toolsDeny.'),
})

export const agentSpecWriteResultSchema = z.object({
  revision: z.number().int().optional(),
  spec: agentSpecSchema,
  syncConfirmation: agentSpecSyncConfirmationSchema,
})

export const harnessTranscriptMessageSchema = z.object({
  sessionId: z.string(),
  seq: z.number().int(),
  role: z.enum(['user', 'assistant', 'tool']),
  content: z.string(),
  toolCalls: z.array(z.object({ callId: z.string(), name: z.string(), argumentsJson: z.string() })).optional(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
  isError: z.boolean().optional(),
  createdAt: z.number().int(),
})

export const harnessToolCheckpointSchema = z.object({
  sessionId: z.string(),
  toolCallId: z.string(),
  toolName: z.string(),
  argsJson: z.string(),
  replayPolicy: z.enum(['safe', 'unsafe']),
  status: z.enum(['pending', 'completed', 'error', 'interrupted']),
  resultJson: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
})

export const listHarnessSpecs = defineRoute({
  method: 'GET', path: '/api/harness/specs', summary: 'Agent specs of the owner.',
  response: z.object({ specs: z.array(agentSpecSchema) }),
})

export const createHarnessSpec = defineRoute({
  method: 'POST', path: '/api/harness/specs', summary: 'Creates or replaces an agent spec and syncs its triggers. Owner token only.',
  body: harnessUpsertSpecRequest,
  response: agentSpecWriteResultSchema,
})

export const listHarnessSpecRevisions = defineRoute({
  method: 'GET', path: '/api/harness/specs/{specId}/revisions', summary: 'Revision history of an agent spec. Owner token only.',
  response: z.object({ items: z.array(agentSpecRevisionSchema) }),
})

export const rollbackHarnessSpec = defineRoute({
  method: 'POST', path: '/api/harness/specs/{specId}/rollback', summary: 'Republishes an earlier revision of an agent spec. Owner token only.',
  body: z.object({
    revision: z.number().int().safe().describe('Revision to restore.'),
    expectedRevision: z.number().int().safe().describe('Latest revision the caller saw.'),
  }),
  response: z.object({ spec: agentSpecSchema, revision: z.number().int().optional(), syncConfirmation: agentSpecSyncConfirmationSchema }),
})

export const getHarnessSpec = defineRoute({
  method: 'GET', path: '/api/harness/specs/{specId}', summary: 'An agent spec and its latest revision number.',
  response: z.object({ revision: z.number().int().optional(), spec: agentSpecSchema }),
})

export const updateHarnessSpec = defineRoute({
  method: 'PATCH', path: '/api/harness/specs/{specId}',
  summary: 'Patches an agent spec. Send `If-Match: <revision>` to fail with 409 when it changed. Owner token only.',
  body: harnessPatchSpecRequest,
  response: agentSpecWriteResultSchema,
})

export const steerHarnessSession = defineRoute({
  method: 'POST', path: '/api/harness/sessions/{sessionId}/steer', summary: 'Steers or interrupts a session with a message. Owner token only.',
  body: harnessSteerRequest,
  response: z.object({ ok: z.literal(true), session: harnessSessionSchema }),
})

export const resumeHarnessSession = defineRoute({
  method: 'POST', path: '/api/harness/sessions/{sessionId}/resume', summary: 'Resumes a waiting or blocked session.',
  response: z.object({ ok: z.literal(true), session: harnessSessionSchema }),
})

export const killHarnessSession = defineRoute({
  method: 'POST', path: '/api/harness/sessions/{sessionId}/kill', summary: 'Kills a session, optionally with its children. Owner token only.',
  body: harnessKillSessionRequest,
  response: z.object({
    ok: z.literal(true),
    stopped_sessions: z.array(harnessSessionSchema),
    session: harnessSessionSchema.nullable(),
  }),
})

export const getHarnessSessionTranscript = defineRoute({
  method: 'GET', path: '/api/harness/sessions/{sessionId}/transcript', summary: 'Durable transcript and tool checkpoints of a session.',
  response: z.object({
    session_id: z.string(),
    transcript: z.array(harnessTranscriptMessageSchema),
    checkpoints: z.array(harnessToolCheckpointSchema),
    workspaceCheckpoint: checkpointSummary.nullable(),
  }),
})

export const rollbackHarnessCheckpoint = defineRoute({
  method: 'POST', path: '/api/harness/sessions/{sessionId}/rollback', summary: 'Reverts the latest workspace changes only when their after-images still match. Owner only.',
  body: z.object({ checkpointId: z.string().uuid() }).strict(),
  response: z.object({ checkpoint: checkpointSummary }),
})

export const getHarnessSessionDiff = defineRoute({
  method: 'GET', path: '/api/harness/sessions/{sessionId}/diff', summary: 'Working-tree diff of a session with its review notes.',
  response: z.object({
    sessionId: z.string(),
    runId: z.string(),
    worktreePath: z.string(),
    branch: z.string(),
    baseSha: z.string(),
    headSha: z.string(),
    diffIdentity: z.string(),
    files: z.array(z.object({
      path: z.string(),
      status: z.enum(['added', 'modified', 'deleted', 'renamed', 'untracked']),
      additions: z.number().int(),
      deletions: z.number().int(),
      oldPath: z.string().optional(),
    })),
    unifiedDiff: z.string(),
    notes: z.array(harnessDiffNoteSchema),
  }),
})

export const createHarnessDiffNote = defineRoute({
  method: 'POST', path: '/api/harness/sessions/{sessionId}/diff-notes', summary: 'Adds a review note on a diff line range. Owner token only.',
  body: harnessDiffNoteCreateRequest,
  response: z.object({ note: harnessDiffNoteSchema }),
})

export const sendHarnessDiffNotes = defineRoute({
  method: 'POST', path: '/api/harness/sessions/{sessionId}/diff-notes/send', summary: 'Sends pending review notes to the session as a steer prompt. Owner token only.',
  body: harnessDiffNoteSendRequest,
  response: z.object({ sent_count: z.number().int(), note_ids: z.array(z.string()), prompt: z.string() }),
})
