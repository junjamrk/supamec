import { unavailableReason } from '../../reading/policy.ts'
import { usageQuery, usageReport } from '../../model/usage.ts'
import { z } from 'zod'
import { UNVERIFIED_BADGE } from '../../contract/degrade.ts'
import { rejectionCodes, verdictShapeSchema } from '../../contract/verdict.ts'
import { LOGICAL_MODEL_ROLES } from '../../model/router/types.ts'
import { automationFailureSchema, automationPlanSchema, automationResultSchema } from '../../proactivity/automation-plan.ts'
import { averageUsageSchema, runUsageSchema } from '../../proactivity/routine-usage.ts'
import { defineRoute, sseEvents } from '../contract.ts'
import { provenanceSchema } from '../context.ts'
import {
  apiSensitivitySchema, mcpServerUpsertRequest,
  policyElevationGrantRequest, routineCreateRequest, routinePatchRequest,
} from '../schemas.ts'
import { harnessVerificationBadgeSchema } from './harness.contract.ts'
import { brainKindSchema, trustTagSchema } from './memory.contract.ts'

const timestamp = z.number().int()
const strings = z.array(z.string())

const loopDirection = z.enum(['i_owe', 'owed_to_me', 'waiting_on'])

// Voice

const voiceTrack = z.enum(['self', 'remote'])

export const voiceIngestResultSchema = z.object({
  meetingId: z.string(), slug: z.string(),
  page: z.object({
    brain: brainKindSchema, slug: z.string(), filePath: z.string(), relativePath: z.string(), commitSha: z.string(), compiledTruth: z.string(),
    timeline: z.string(), wikilinks: strings, trustTag: trustTagSchema, sensitivity: apiSensitivitySchema,
  }).optional().describe('The knowledge page the meeting was written to.'),
  openLoopsCreated: z.array(z.object({
    loopId: z.string(), dedupeKey: z.string(), direction: loopDirection, title: z.string(), speaker: z.string(), sourceQuote: z.string(),
    entityKeys: strings,
  })),
  summaryMarkdown: z.string(),
  waiting: unavailableReason.optional(),
})

const voiceCalibration = z.unknown().optional().describe('Calibration data the voice pack attached to the finalized meeting, if any.')

export const streamVoiceChunk = defineRoute({
  method: 'POST', path: '/api/voice/stream',
  summary: 'Buffers one live transcript chunk of a meeting; a final chunk finalizes the meeting. Owner token only; 404 when no voice pack is enabled.',
  body: z.object({
    meetingId: z.string().optional(), meeting_id: z.string().optional(), track: voiceTrack, text: z.string().min(1),
    owner: z.string().optional(), startMs: z.number().optional().describe('Defaults to now.'), start_ms: z.number().optional(),
    endMs: z.number().optional(), end_ms: z.number().optional(), speaker: z.string().optional(), title: z.string().optional(),
    selfSpeaker: z.string().optional(), startedAtIso: z.string().optional(), started_at_iso: z.string().optional(),
    source: z.string().optional(), confidence: z.number().optional(), tags: strings.optional(), seq: z.number().optional(),
    isFinal: z.boolean().optional(), final: z.boolean().optional(),
  }).describe('meetingId (or meeting_id), track and non-empty text are required.'),
  response: z.object({
    ok: z.literal(true), meetingId: z.string(), track: voiceTrack, bufferedCount: z.number().int(),
    finalized: voiceIngestResultSchema.optional().describe('Present when this chunk finalized the meeting.'),
    calibration: voiceCalibration,
  }),
})

export const ingestVoiceTranscript = defineRoute({
  method: 'POST', path: '/api/voice/ingest',
  summary: 'Ingests a meeting transcript, a single voice note, or (fromStream) finalizes a meeting buffered through the stream route. Owner token only.',
  body: z.object({
    meetingId: z.string().optional(), title: z.string().optional(), owner: z.string().optional(), startedAtIso: z.string().optional(),
    selfSpeaker: z.string().optional(), source: z.string().optional(), participants: strings.optional(),
    segments: z.array(z.object({
      speaker: z.string(), track: voiceTrack.optional(), startMs: z.number(), endMs: z.number().optional(), text: z.string(),
      confidence: z.number().optional(), seq: z.number().optional(),
    })).optional(),
    summary: z.string().optional(), tags: strings.optional(),
    transcript: z.string().optional().describe('A voice note, used when meetingId, title and segments are not all given.'),
    timestamp: z.string().optional(), speaker: z.string().optional(),
    fromStream: z.boolean().optional().describe('Finalize the meeting buffered under meetingId.'),
    minutesSummary: z.record(z.unknown()).optional(), minutes: z.record(z.unknown()).optional(),
  }),
  response: z.object({ result: voiceIngestResultSchema, calibration: voiceCalibration }),
})

// MCP servers

const mcpSandbox = z.enum(['none', 'seatbelt', 'srt'])
const mcpReplay = z.enum(['safe', 'unsafe'])
const mcpServerShared = {
  id: z.string(), enabled: z.boolean(), sensitivityCeiling: apiSensitivitySchema, replay: mcpReplay, requiresApproval: z.boolean(),
  toolOverrides: z.record(z.object({
    sensitivityCeiling: apiSensitivitySchema.optional(), replay: mcpReplay.optional(), requiresApproval: z.boolean().optional(),
    readOnly: z.boolean().optional(),
  })),
}

export const mcpServerStatusSchema = z.object({
  id: z.string(), transport: z.enum(['stdio', 'streamable-http']), enabled: z.boolean(), connected: z.boolean(),
  managed: z.boolean().describe('Registered by a plugin rather than by the owner.'), toolCount: z.number().int(),
  sensitivityCeiling: apiSensitivitySchema, replay: mcpReplay, requiresApproval: z.boolean(),
  command: z.string().optional(), args: strings.readonly().optional(), cwd: z.string().optional(), sandbox: mcpSandbox.optional(),
  readOnly: z.boolean().optional(), allowNetwork: z.boolean().optional(), envSecretRefs: z.record(z.string()).optional(),
  url: z.string().optional(), vaultSecretRef: z.string().optional(), hasBearerToken: z.boolean().optional(),
})

export const mcpServerConfigSchema = z.discriminatedUnion('transport', [
  z.object({
    ...mcpServerShared, transport: z.literal('stdio'), command: z.string(), args: strings, cwd: z.string().optional(),
    env: z.record(z.string()), envSecretRefs: z.record(z.string()).optional(), proxyEnv: z.record(z.string()).optional(),
    sandbox: mcpSandbox, readOnly: z.boolean(), allowNetwork: z.boolean().optional(), allowedDomains: strings.optional(),
    workBrainDir: z.string().optional(), homeDir: z.string().optional(),
  }),
  z.object({
    ...mcpServerShared, transport: z.literal('streamable-http'), url: z.string(), headers: z.record(z.string()),
    bearerToken: z.string().optional(), vaultSecretRef: z.string().optional(),
    oauth: z.object({ tokenUrl: z.string(), clientId: z.string(), clientSecretRef: z.string().optional(), scopes: strings }).optional(),
    allowLoopback: z.boolean().optional(),
  }),
])

export const listMcpServers = defineRoute({
  method: 'GET', path: '/api/mcp/servers', summary: 'Configured MCP servers with their connection state. Owner token only.',
  response: z.object({ servers: z.array(mcpServerStatusSchema) }),
})

export const upsertMcpServer = defineRoute({
  method: 'POST', path: '/api/mcp/servers', summary: 'Adds or replaces an MCP server and connects it unless connect is false. Owner token only.',
  body: mcpServerUpsertRequest,
  response: z.object({ server: mcpServerConfigSchema, tools: strings.describe('Names of the tools the server exposes.') }),
})

export const deleteMcpServer = defineRoute({
  method: 'DELETE', path: '/api/mcp/servers/{serverId}', summary: 'Disconnects and removes an MCP server. Owner token only.',
  params: z.object({ serverId: z.string().min(1) }),
  response: z.object({ deleted: z.literal(true), id: z.string() }),
})

// Chief

const chiefExecutionMode = z.enum(['fast_path', 'parallel_readonly_swarm', 'generator_verifier_dag'])
const tokens = z.number().int()

export const chiefToolTraceSchema = z.object({
  turn: z.number().int(), name: z.string(), args: z.unknown(), ok: z.boolean(), elapsedMs: z.number(), summary: z.string(),
})

export const chiefAnswerValidationSchema = z.object({
  outcome: z.enum(['accepted', 'degraded']),
  badge: z.literal(UNVERIFIED_BADGE).optional(),
  verdict: verdictShapeSchema.optional(),
  violations: z.array(z.object({ code: z.enum(rejectionCodes), field: z.string(), detail: z.string() })),
})

export const chiefHostFactsSchema = z.object({
  runId: z.string(), sessionId: z.string(), mutatingToolsExecuted: strings.readonly(), childMutatingSessionIds: strings.readonly(),
  delegatedReadonlySessionIds: strings.readonly(), outboundDraftKeys: strings.readonly(), unverifiedTaskIds: strings.readonly(),
  requiresIndependentVerification: z.boolean(), independentVerificationPassed: z.boolean(), observedExecutionMode: chiefExecutionMode,
})

export const chiefAskResultSchema = z.object({
  answer: z.string(), citations: strings, draftKeys: strings, toolCalls: z.array(chiefToolTraceSchema),
  meter: z.object({
    turns: z.number().int(), maxTurns: z.number().int(), inputTokens: tokens, cachedInputTokens: tokens, outputTokens: tokens,
    totalTokens: tokens, maxTotalTokens: tokens, elapsedMs: z.number(), timeoutMs: z.number(),
  }),
  stoppedReason: z.enum(['completed', 'max_turns', 'max_tokens', 'timeout', 'model_error']),
  model: z.string(),
  validation: chiefAnswerValidationSchema.optional(),
  intentMode: chiefExecutionMode.optional(),
  sessionId: z.string().optional(), runId: z.string().optional(), requestId: z.string().optional(), blockedReason: z.string().optional(),
  deduplicated: z.boolean().optional().describe('The request id matched an ask already in flight.'),
  resumed: z.boolean().optional(), replayedTools: strings.optional(), interruptedTools: strings.optional(),
  verificationBadge: harnessVerificationBadgeSchema.optional(),
  hostFacts: chiefHostFactsSchema.optional(),
})

const chatUsage = z.object({
  inputTokens: tokens, cachedInputTokens: tokens, outputTokens: tokens, totalTokens: tokens, costUsd: z.number().optional(),
})
const toolCallItem = z.object({ callId: z.string(), name: z.string(), argumentsJson: z.string() })
const textChunk = <T extends string>(type: T) => z.object({ type: z.literal(type), delta: z.string() })

/** Each event's data repeats its name in `type`. */
export const chiefAskEventSchema = sseEvents({
  text_delta: textChunk('text_delta'),
  reasoning_delta: textChunk('reasoning_delta'),
  tool_call: z.object({ type: z.literal('tool_call'), call: toolCallItem }),
  tool_result: z.object({
    type: z.literal('tool_result'), callId: z.string(), name: z.string(), output: z.string(), isError: z.boolean().optional(),
  }),
  usage: z.object({ type: z.literal('usage'), usage: chatUsage }),
  done: z.object({
    type: z.literal('done'),
    response: z.object({
      text: z.string(), toolCalls: z.array(toolCallItem), usage: chatUsage, model: z.string(), latencyMs: z.number(),
    }).optional(),
    result: chiefAskResultSchema.optional(),
    verificationBadge: harnessVerificationBadgeSchema.optional(),
  }),
  error: z.object({ type: z.literal('error'), error: z.string() }),
})

const sessionId = z.string().trim().min(1).max(160)
const scope = z.string().trim().min(1).max(256)

const chiefFocusSchema = z.object({
  kind: z.enum(['session', 'app', 'matter', 'brain_page']),
  targetId: z.string().trim().min(1).max(240),
  title: z.string().trim().max(240).optional(),
  activeTabId: z.string().trim().max(160).optional(),
  stateSummary: z.string().trim().max(1_000).optional(),
  editAppRequested: z.boolean().optional(),
}).strict()

export const askChief = defineRoute({
  method: 'POST', path: '/api/chief/ask',
  summary: 'Asks the Chief agent. Streams events when `stream=1`, `stream: true` or `Accept: text/event-stream`; otherwise returns the answer.',
  query: z.object({ stream: z.enum(['1']).optional() }),
  body: z.object({
    question: z.string().trim().min(1).max(4000),
    chiefFocus: chiefFocusSchema.optional().describe('What the owner has selected. A chat brings its counterpart and recent messages along.'),
    counterpartRef: z.string().trim().min(1).max(240).optional().describe('The person the question is about.'),
    mainConversation: z.boolean().optional(),
    sensitivity: z.enum(['normal', 'l4', 'unknown']).optional(),
    requestId: sessionId.optional(), request_id: sessionId.optional(),
    sessionId: sessionId.optional(), session_id: sessionId.optional(),
    scopeKey: scope.optional(), scope_key: scope.optional(),
    stream: z.union([z.boolean(), scope]).optional().describe('true streams the answer; a string scopes the ask to that stream.'),
    project: z.string().trim().min(1).max(160).optional(),
    appliesTo: z.array(scope).max(32).optional(), applies_to: z.array(scope).max(32).optional(),
    maxTurns: z.number().int().safe().min(1).optional(),
    timeoutMs: z.number().int().min(1_000).max(2_147_483_647).optional(),
    maxTotalTokens: z.number().int().safe().min(1_000).optional(),
    provenance: provenanceSchema.optional(),
    history: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(4000) }).strict()).max(20).optional(),
  }).strict(),
  response: chiefAskResultSchema,
  events: chiefAskEventSchema,
})

// Routines

export { automationPlanSchema, automationResultSchema }

export const routineSchema = z.object({
  averageUsage: averageUsageSchema.optional(),
  readingWait: z.string().optional(),
  routineId: z.string(), owner: z.string(), agentSpecId: z.string().nullable(),
  kind: routineCreateRequest.shape.kind, title: z.string(), scheduleExpr: z.string().nullable(),
  match: z.record(z.unknown()).nullable(), state: z.enum(['active', 'paused', 'parked']),
  plan: automationPlanSchema.optional().describe('Present for automations. Extension triggers may have no plan.'),
  calibrationStartedAt: timestamp.nullable(), calibrationPositive: z.number().int(), calibrationTotal: z.number().int(),
  lastRunAt: timestamp.nullable(), lastOccurrenceKey: z.string().nullable(), lastBaselineHash: z.string().nullable(),
  lastFailureAt: timestamp.nullable(), createdAt: timestamp, updatedAt: timestamp,
})

const routineParams = z.object({ routineId: z.string().min(1) })
const runFields = {
  usage: runUsageSchema.optional(),
  readingWait: z.string().optional(),
  owner: z.string(), routineId: z.string(), occurrenceKey: z.string(), startedAt: timestamp,
}
export const automationRunSchema = z.discriminatedUnion('state', [
  z.object({ ...runFields, state: z.literal('running') }).strict(),
  automationResultSchema.extend({ ...runFields, finishedAt: timestamp }),
  automationFailureSchema.extend({ ...runFields, finishedAt: timestamp }),
  z.object({ ...runFields, state: z.literal('waiting'), finishedAt: timestamp, readingWait: z.string() }).strict(),
])

export const listRoutines = defineRoute({
  method: 'GET', path: '/api/routines', summary: 'Lists routines owned by the caller.',
  query: z.object({ by: z.string().min(1).optional().describe('Exact agent spec ID.') }).strict(),
  response: z.object({ items: z.array(routineSchema) }),
})

export const createRoutine = defineRoute({
  method: 'POST', path: '/api/routines', summary: 'Creates an automation for an enabled assistant or chief.',
  body: routineCreateRequest, response: z.object({ routine: routineSchema }),
})

export const getRoutine = defineRoute({
  method: 'GET', path: '/api/routines/{routineId}', summary: 'One routine.',
  params: routineParams, response: z.object({ routine: routineSchema }),
})

export const updateRoutine = defineRoute({
  method: 'PATCH', path: '/api/routines/{routineId}',
  summary: 'Updates a routine. Plan edits replace the full plan and preserve its origin.',
  params: routineParams, body: routinePatchRequest, response: z.object({ routine: routineSchema }),
})

export const deleteRoutine = defineRoute({
  method: 'DELETE', path: '/api/routines/{routineId}', summary: 'Deletes an owner-created automation.',
  params: routineParams, response: z.object({ deleted: z.literal(true), routineId: z.string() }),
})

export const listRoutineRuns = defineRoute({
  method: 'GET', path: '/api/routines/{routineId}/runs', summary: 'The latest 50 runs, newest first.',
  params: routineParams, response: z.object({ items: z.array(automationRunSchema) }),
})

export const runRoutine = defineRoute({
  method: 'POST', path: '/api/routines/{routineId}/run',
  summary: 'Runs a routine now. Failed or interrupted executions return an error.',
  params: routineParams, body: z.object({}).strict(),
  response: z.object({ routine: routineSchema, triggered_at: timestamp, result: z.object({
    state: z.enum(['completed','idle','waiting']), result: z.string(),
  }).strict() }),
})

// Policy

export const policyElevationGrantSchema = z.object({
  grantId: z.string(), owner: z.string(), capability: z.enum(['l4', 'ssh_remote', '*']), specId: z.string().optional(),
  approvedAt: timestamp, reason: z.string().optional(),
})

export const grantPolicyElevation = defineRoute({
  method: 'POST', path: '/api/policy/elevations', summary: 'Grants an agent spec an elevated capability for its next run. Owner token only.',
  status: 201, body: policyElevationGrantRequest, response: z.object({ grant: policyElevationGrantSchema }),
})

// Models

export const listModelUsage = defineRoute({
  method: 'GET', path: '/api/models/usage', summary: 'Model attempts, measured or estimated tokens, and totals for the current owner.',
  query: usageQuery, response: usageReport,
})

export const modelProviderStatusSchema = z.object({
  id: z.string(), name: z.string().optional(), kind: z.enum(['openai', 'openai-compatible', 'anthropic']), enabled: z.boolean(), baseUrl: z.string(),
  wireApi: z.enum(['responses', 'chat', 'anthropic']), defaultModel: z.string().nullable(), models: strings, firstParty: z.boolean(),
  hasAuth: z.boolean().describe('A credential is available through the configured keychain or environment.'),
})

export const listModelProviders = defineRoute({
  method: 'GET', path: '/api/models/providers', summary: 'Configured model providers and the model each logical role resolves to.',
  response: z.object({
    providers: z.array(modelProviderStatusSchema),
    roles: z.record(z.object({ model: z.string(), firstParty: z.boolean() }))
      .describe(`Keyed by logical role: ${LOGICAL_MODEL_ROLES.join(', ')}.`),
  }),
})

export const reloadModelProviders = defineRoute({
  method: 'POST', path: '/api/models/providers/reload', summary: 'Rereads providers.json in every model router. Owner token only.',
  response: z.object({
    ok: z.literal(true), reloadedAt: timestamp, activeProviderId: z.string(), model: z.string(), firstParty: z.boolean(),
    providers: z.array(modelProviderStatusSchema),
  }),
})
