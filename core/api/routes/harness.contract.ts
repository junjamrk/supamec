import { installable } from '../../runtime/programs/install.ts'
import { programStatusSchema } from '../../runtime/programs.ts'
import { z } from 'zod'
import { defineRoute, sseEvents } from '../contract.ts'
import {
  harnessAddAgentRequest, harnessApprovalResolveRequest, harnessBoardPostRequest, harnessCreateRunRequest, harnessStopRunRequest,
  verificationReceiptSchema,
} from '../schemas.ts'
import { agentSpecSchema, sandboxTierSchema, workspacePermissionSchema } from '../../harness/agent-spec.ts'
import {
  boardMessageSchema, harnessEventSchema, harnessRunSchema as storedHarnessRunSchema, harnessSessionSchema, sharedTaskSchema,
  type HarnessEvent,
} from '../../harness/schema.ts'

export { agentSpecSchema, harnessEventSchema, harnessSessionSchema }

export const harnessVerificationBadgeSchema = z.enum(['verifier_independent', 'slow_tail_converged'])

const verificationAnnotations = {
  verificationBadge: harnessVerificationBadgeSchema.optional(),
  slowSourceLabel: z.string().optional(),
}

export const harnessRunSchema = storedHarnessRunSchema.extend({
  budgetTokensRemaining: z.number().int().optional(),
  ...verificationAnnotations,
})

export const harnessTaskSchema = sharedTaskSchema.extend({
  requiresVerification: z.boolean(),
  verificationReceipt: verificationReceiptSchema.nullable(),
  ...verificationAnnotations,
})

export const harnessBoardMessageSchema = boardMessageSchema

export const harnessApprovalSchema = z.object({
  approvalId: z.string(),
  runId: z.string(),
  sessionId: z.string(),
  owner: z.string(),
  toolName: z.string().describe('Policy tool name the gate evaluated, e.g. `acp.execute` or `write_file`.'),
  title: z.string().optional(),
  args: z.record(z.unknown()),
  reason: z.string(),
  source: z.enum(['loop', 'acp']),
  nativeSessionId: z.string().optional(),
  toolCallId: z.string().optional(),
  status: z.enum(['pending', 'approved', 'rejected', 'cancelled']),
  decisionReason: z.string().optional(),
  createdAt: z.number().int(),
  decidedAt: z.number().int().optional(),
})

const CANONICAL_SSE_EVENTS = [
  'session.created', 'session.state', 'session.delta', 'tool.start', 'tool.end', 'board.posted', 'task.updated', 'run.state',
] as const

export const canonicalSseEventSchema = z.object({
  event: z.enum(CANONICAL_SSE_EVENTS),
  runId: z.string(),
  sessionId: z.string().nullable(),
  seq: z.number().int().optional(),
  ephemeral: z.boolean().optional(),
  ts: z.number(),
  payload: z.record(z.unknown()),
})

/** `HarnessEvent.kind` is an open string; this mirrors every kind the harness records. */
const HARNESS_EVENT_KINDS = [
  'agent_spec.defined', 'approval.required', 'approval.resolved', 'board.posted', 'board.read',
  'budget.resliced', 'budget.returned', 'budget.sliced', 'chief.helper_choice', 'lcm.compacted', 'lcm.fork_anchor',
  'loop.finished', 'loop.launched', 'loop.resumed', 'loop.tool_end', 'loop.tool_interrupted', 'loop.tool_replayed', 'loop.tool_start',
  'outbound.dispatched', 'owner.notification', 'recovery.resumed_waiting', 'recovery.stopped', 'run.started', 'run.stopped',
  'runtime.aborted', 'runtime.completed', 'runtime.error', 'runtime.failed', 'runtime.interrupted', 'runtime.launched',
  'runtime.tool_call', 'runtime.tool_result',
  'security.board_l4_redacted', 'security.loophole1_blocked', 'security.loophole2_blocked', 'security.loophole4_blocked',
  'session.blocked', 'session.finish_contract_configured', 'session.finish_contract_satisfied', 'session.fork_snapshot',
  'session.forked', 'session.handoff', 'session.interrupted', 'session.killed', 'session.model_switched', 'session.spawned',
  'session.started', 'session.steered',
  'task.claimed', 'task.created', 'task.unlocked', 'task.updated', 'task.verification_blocked',
  'wakeup.delivered', 'workflow.completed', 'workflow.parallel_sibling_aborted', 'workspace.reversible_write', 'write_gate.blocked',
] as const
export type HarnessEventKind = (typeof HARNESS_EVENT_KINDS)[number]
/** A recorded event framed under its own kind. */
export type HarnessEventFrame = { [K in HarnessEventKind]: { type: K, data: HarnessEvent } }[HarnessEventKind]

const recordedEvents = Object.fromEntries(HARNESS_EVENT_KINDS.map(kind => [kind, harnessEventSchema])) as
  Record<HarnessEventKind, typeof harnessEventSchema>
const recordedOrLiveEvent = z.union([harnessEventSchema, canonicalSseEventSchema])

/** Request fields the handlers have always ignored when they are malformed. */
export const lenient = <T extends z.ZodTypeAny>(schema: T) => schema.optional().catch(undefined)

const runtimeCapabilities = z.object({
  supportsHotModelSwitch: z.boolean(),
  supportsPendingOnIdleModelSwitch: z.boolean().optional(),
  supportsNativeFork: z.boolean(),
  supportsLiveSteer: z.boolean().optional(),
  supportsSteer: z.boolean().optional(),
  supportsAskMode: z.boolean().optional(),
  supportsTokenUsage: z.boolean().optional(),
  supportedWorkspacePermissions: z.array(workspacePermissionSchema).readonly(),
  defaultSandboxTier: sandboxTierSchema,
  supportedSandboxTiers: z.array(sandboxTierSchema).readonly().optional(),
  supportsStreaming: z.boolean().optional(),
})

const computerProviderKind = z.enum(['local_seatbelt', 'local_srt', 'apple_container', 'ssh_remote'])
const computerProvider = z.object({
  kind: computerProviderKind,
  displayName: z.string(),
  sandboxTiers: z.array(sandboxTierSchema).readonly(),
  supportsUdsProxy: z.boolean(),
  supportsWritableRoots: z.boolean(),
})

const program = programStatusSchema.extend({
  specId: z.string().optional(), hidden: z.boolean(), edited: z.boolean(),
})
const programList = z.object({ programs: z.array(program) })

export const listPrograms = defineRoute({
  method: 'GET', path: '/api/runtimes/programs', summary: 'Cached program availability and assistant visibility for the owner.',
  response: programList,
})
export const refreshPrograms = defineRoute({
  method: 'POST', path: '/api/runtimes/programs', summary: 'Rescan installed programs and update the assistant roster.',
  response: programList,
})
export const provisionProgram = defineRoute({
  method: 'POST', path: '/api/runtimes/programs/install', summary: '在产品目录里安装指定程序和转接，重新探测。',
  body: z.object({ id: installable }).strict(),
  response: programList,
})
export const setProgramVisibility = defineRoute({
  method: 'PATCH', path: '/api/runtimes/programs', summary: 'Show or hide a program assistant in the Dock.',
  body: z.object({ id: z.string().min(1), hidden: z.boolean() }).strict(),
  response: programList,
})

export const probeRuntimes = defineRoute({
  method: 'GET', path: '/api/runtimes/probe', summary: 'Availability, canary result and capabilities of every registered runtime, plus the sandbox providers.',
  response: z.object({
    programs: z.array(program),
    runtimes: z.record(z.object({
      available: z.boolean().optional(),
      version: z.string().optional(),
      missingDependencies: z.array(z.string()).optional(),
      canaryPassed: z.boolean().optional(),
      canaryDetail: z.string().optional(),
      supportedTiers: z.array(sandboxTierSchema).optional(),
      capabilities: runtimeCapabilities,
    })).describe('Keyed by runtime id.'),
    providers: z.object({
      local_seatbelt: computerProvider, local_srt: computerProvider, apple_container: computerProvider, ssh_remote: computerProvider,
    }),
    sandbox: z.record(z.unknown()).optional().describe('Host-specific sandbox probe, when the host provides one.'),
  }),
})

export const listHarnessRuns = defineRoute({
  method: 'GET', path: '/api/harness/runs', summary: 'Runs visible to the caller with their sessions, board messages, tasks and agent specs.',
  response: z.object({
    runs: z.array(harnessRunSchema),
    sessions: z.array(harnessSessionSchema),
    board_messages: z.array(harnessBoardMessageSchema),
    shared_tasks: z.array(harnessTaskSchema),
    tasks: z.array(harnessTaskSchema).describe('Same as shared_tasks.'),
    specs: z.array(agentSpecSchema),
  }),
})

export const createHarnessRun = defineRoute({
  method: 'POST', path: '/api/harness/runs', summary: 'Starts a run. Owner token only.',
  body: harnessCreateRunRequest,
  response: z.object({ run: harnessRunSchema }),
})

export const getHarnessRun = defineRoute({
  method: 'GET', path: '/api/harness/runs/{runId}', summary: 'A run with its sessions, board messages and tasks.',
  response: z.object({
    run: harnessRunSchema,
    sessions: z.array(harnessSessionSchema),
    board_messages: z.array(harnessBoardMessageSchema),
    shared_tasks: z.array(harnessTaskSchema),
    tasks: z.array(harnessTaskSchema).describe('Same as shared_tasks.'),
  }),
})

export const streamHarnessRunEvents = defineRoute({
  method: 'GET', path: '/api/harness/runs/{runId}/events',
  summary: 'Recorded then live events of a run, resuming after `Last-Event-ID` or `afterSeq`. `format=json` returns the recorded events as JSON instead.',
  query: z.object({
    afterSeq: z.coerce.number().int().optional().describe('Only events after this seq. `Last-Event-ID` takes precedence.'),
    format: z.enum(['json']).optional(),
    once: z.enum(['1']).optional().describe('Close the stream after the recorded events.'),
  }),
  response: z.object({ events: z.array(harnessEventSchema) }),
  events: sseEvents({
    ...recordedEvents,
    'session.created': canonicalSseEventSchema,
    'session.state': canonicalSseEventSchema,
    'session.delta': canonicalSseEventSchema,
    'tool.start': canonicalSseEventSchema,
    'tool.end': canonicalSseEventSchema,
    'run.state': canonicalSseEventSchema,
    'board.posted': recordedOrLiveEvent,
    'task.updated': recordedOrLiveEvent,
  }),
})

export const listHarnessBoardMessages = defineRoute({
  method: 'GET', path: '/api/harness/runs/{runId}/board', summary: 'Board messages of a run.',
  query: z.object({ limit: z.coerce.number().int().optional().describe('Clamped to 1...500; defaults to 200.') }),
  response: z.object({ messages: z.array(harnessBoardMessageSchema) }),
})

export const postHarnessBoardMessage = defineRoute({
  method: 'POST', path: '/api/harness/runs/{runId}/board', summary: 'Posts a message to the run board.',
  body: harnessBoardPostRequest,
  response: z.object({ message: harnessBoardMessageSchema }),
})

export const spawnHarnessAgent = defineRoute({
  method: 'POST', path: '/api/harness/runs/{runId}/agents', summary: 'Spawns an agent session in the run from a spec or a runtime.',
  body: harnessAddAgentRequest,
  response: z.object({
    session: harnessSessionSchema.nullable(),
    sessions: z.array(harnessSessionSchema),
    deduplicated: z.literal(true).optional().describe('Present when the request id matched an earlier spawn.'),
  }),
})

export const listHarnessApprovals = defineRoute({
  method: 'GET', path: '/api/harness/approvals', summary: 'Pending tool approvals of runs the caller can see.',
  query: z.object({ runId: z.string().optional(), run_id: z.string().optional() }),
  response: z.object({ approvals: z.array(harnessApprovalSchema) }),
})

export const resolveHarnessApproval = defineRoute({
  method: 'POST', path: '/api/harness/approvals/{approvalId}/resolve', summary: 'Approves or denies a pending tool approval. Owner token only.',
  body: harnessApprovalResolveRequest,
  response: z.object({
    approvalId: z.string(),
    decision: harnessApprovalResolveRequest.shape.decision,
    approved: z.boolean(),
    session: harnessSessionSchema,
  }),
})

export const stopHarnessRun = defineRoute({
  method: 'POST', path: '/api/harness/runs/{runId}/stop', summary: 'Stops every session of a run and freezes its outbox. Owner token only.',
  body: harnessStopRunRequest,
  response: z.object({
    run: harnessRunSchema,
    stopped_sessions: z.array(harnessSessionSchema),
    outbox_frozen: z.boolean(),
  }),
})

export const listHarnessTasks = defineRoute({
  method: 'GET', path: '/api/harness/runs/{runId}/tasks', summary: 'Shared tasks of a run.',
  response: z.object({ tasks: z.array(harnessTaskSchema) }),
})

export const createHarnessTask = defineRoute({
  method: 'POST', path: '/api/harness/runs/{runId}/tasks', summary: 'Adds a shared task to the run.', status: 201,
  body: z.object({
    title: z.string().trim().min(1),
    taskId: lenient(z.string()),
    description: lenient(z.string()),
    requiredRole: lenient(z.string()),
    dependsOn: lenient(z.array(z.coerce.string())),
    requiresVerification: z.preprocess(v => (v == null ? undefined : Boolean(v)), z.boolean().optional()),
    requires_verification: z.preprocess(v => (v == null ? undefined : Boolean(v)), z.boolean().optional()),
  }),
  response: z.object({ task: harnessTaskSchema }),
})

const updateHarnessTaskBody = z.object({
  expectedVersion: z.preprocess(v => (v == null ? undefined : Number(v)), z.number().int().min(1).optional())
    .describe('Defaults to the current version.'),
  status: lenient(z.string()).describe('A task status: open, claimed, ready_for_verification, done, blocked or cancelled.'),
  resultSummary: z.preprocess(v => (v == null ? v : String(v)), z.string().nullable().optional()),
  claimedBySessionId: z.preprocess(v => (v == null ? v : String(v)), z.string().nullable().optional()),
  requiresVerification: z.preprocess(v => (v === undefined ? v : Boolean(v)), z.boolean().optional()),
  verificationReceipt: verificationReceiptSchema.nullable().optional(),
  verification_receipt: verificationReceiptSchema.nullable().optional(),
})
const updatedHarnessTask = z.object({ task: harnessTaskSchema.nullable() })

export const updateHarnessTask = defineRoute({
  method: 'PATCH', path: '/api/harness/tasks/{taskId}', summary: 'Updates a shared task with optimistic concurrency on its version.',
  body: updateHarnessTaskBody,
  response: updatedHarnessTask,
})

export const updateHarnessTaskViaPost = defineRoute({
  method: 'POST', path: '/api/harness/tasks/{taskId}', summary: 'Same as the PATCH form, for clients that cannot send PATCH.',
  body: updateHarnessTaskBody,
  response: updatedHarnessTask,
})

export const verifyHarnessTask = defineRoute({
  method: 'POST', path: '/api/harness/tasks/{taskId}/verify',
  summary: 'Records a verifier decision on a task. verifierSessionId (or the session token\'s session), decision and evidence are required.',
  body: z.object({
    verifierSessionId: lenient(z.string().trim()),
    verifier_session_id: lenient(z.string().trim()),
    decision: lenient(z.enum(['approve', 'reject'])),
    evidence: lenient(z.string()),
    verifierRole: lenient(z.string()),
    verifier_role: lenient(z.string()),
    evidenceRefs: lenient(z.array(z.coerce.string())),
    evidence_refs: lenient(z.array(z.coerce.string())),
    groundingScore: lenient(z.number()),
    grounding_score: lenient(z.number()),
    rejectionReason: lenient(z.string()),
    rejection_reason: lenient(z.string()),
    expectedVersion: lenient(z.number()),
  }),
  response: z.object({ task: harnessTaskSchema.nullable(), ...verificationAnnotations }),
})
