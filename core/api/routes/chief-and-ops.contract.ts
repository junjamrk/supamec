import { unavailableReason } from '../../reading/policy.ts'
import { usageQuery, usageReport } from '../../model/usage.ts'
import { scenarioTrust } from '../../extensions/scenario-manifest.ts'
import { z } from 'zod'
import { UNVERIFIED_BADGE } from '../../contract/degrade.ts'
import { rejectionCodes, verdictShapeSchema } from '../../contract/verdict.ts'
import { LOGICAL_MODEL_ROLES } from '../../model/router/types.ts'
import { automationFailureSchema, automationPlanSchema, automationResultSchema } from '../../proactivity/automation-plan.ts'
import { averageUsageSchema, runUsageSchema } from '../../proactivity/routine-usage.ts'
import { UNIFIED_LOOP_STATES } from '../../proactivity/loop-ledger/records.ts'
import { defineRoute, sseEvents } from '../contract.ts'
import { provenanceSchema } from '../context.ts'
import {
  apiSensitivitySchema, harnessSteerRequest, mcpServerUpsertRequest, openLoopActionRequest, pluginActionRequest,
  policyElevationGrantRequest, policySimulateRequest, policySimulateResponse, routineCreateRequest, routinePatchRequest,
  workspaceActiveUpdateRequest,
} from '../schemas.ts'
import { agentSpecSchema, harnessVerificationBadgeSchema } from './harness.contract.ts'
import { brainKindSchema, trustTagSchema } from './memory.contract.ts'

const timestamp = z.number().int()
const strings = z.array(z.string())

// Plugins

export const pluginStatusSchema = z.object({
  id: z.string(), name: z.string(), version: z.string(), kind: z.string(), enabled: z.boolean(), loaded: z.boolean(),
  trust: scenarioTrust, permissions: strings.readonly(), sourceDir: z.string(),
  mcpServerId: z.string().optional(), error: z.string().optional(),
  origin: z.literal('builtin').optional().describe('Set on built-in scenario packs, which are listed when no dynamic plugin is loaded.'),
})
const plugins = z.array(pluginStatusSchema)

export const pluginChangeSchema = z.object({ ok: z.literal(true), plugin: pluginStatusSchema, items: plugins })

const pluginParams = z.object({ pluginId: z.string().min(1) })

export const listPlugins = defineRoute({
  method: 'GET', path: '/api/plugins', summary: 'Dynamic plugins, or the built-in scenario packs when none is loaded. Owner token only.',
  response: z.object({ items: plugins, builtinPacks: plugins, dynamicPlugins: plugins }),
})

export const changePlugins = defineRoute({
  method: 'POST', path: '/api/plugins',
  summary: 'Enables, disables or reloads the plugin named by id. Without an id, reloads every plugin in the plugins directory. Owner token only.',
  body: z.object({
    action: z.enum(['enable', 'disable', 'reload']).optional().describe('Defaults to what `enabled` says.'),
    id: pluginActionRequest.shape.id, enabled: pluginActionRequest.shape.enabled,
  }),
  response: z.object({
    ok: z.literal(true), items: plugins,
    plugin: pluginStatusSchema.optional().describe('The plugin the action changed, when an id was given.'),
    reloaded: z.object({ loaded: strings, failed: z.array(z.object({ id: z.string(), error: z.string() })) }).optional()
      .describe('What a reload of the whole plugins directory loaded and what failed, when no id was given.'),
  }),
})

export const enablePlugin = defineRoute({
  method: 'POST', path: '/api/plugins/{pluginId}/enable', summary: 'Enables a dynamic plugin. Owner token only.',
  params: pluginParams, response: pluginChangeSchema,
})

export const disablePlugin = defineRoute({
  method: 'POST', path: '/api/plugins/{pluginId}/disable', summary: 'Disables a dynamic plugin. Owner token only.',
  params: pluginParams, response: pluginChangeSchema,
})

export const reloadPlugin = defineRoute({
  method: 'POST', path: '/api/plugins/{pluginId}/reload', summary: 'Reloads a dynamic plugin from its source directory. Owner token only.',
  params: pluginParams,
  response: pluginChangeSchema.extend({ plugin: pluginStatusSchema.nullable().describe('Null when the plugin is not listed after the reload.') }),
})

// Ambient listening policies

export const ambientGroupPolicySchema = z.enum(['inherit', 'every_message', 'mentions_only'])
export const ambientBotPolicySchema = z.enum(['ignore', 'group_updates', 'always_act', 'treat_like_person'])

export const ambientStreamPolicySchema = z.object({
  rawGroupPolicy: ambientGroupPolicySchema,
  effectiveGroupPolicy: ambientGroupPolicySchema.exclude(['inherit']).describe('The stored policy with `inherit` resolved to the default.'),
  botPolicy: ambientBotPolicySchema,
})

export const ambientPolicyRowSchema = z.object({
  stream: z.string(), groupPolicy: z.string(), botPolicy: z.string(), updatedAt: timestamp,
})

const ambientPolicyUpdate = z.object({
  stream: z.string().trim().min(1),
  groupPolicy: ambientGroupPolicySchema.optional(), group_policy: ambientGroupPolicySchema.optional(),
  botPolicy: ambientBotPolicySchema.optional(), bot_policy: ambientBotPolicySchema.optional(),
})
const ambientPolicyChange = z.object({
  stream: z.string(), policy: ambientStreamPolicySchema,
  saved: z.object({ groupPolicy: ambientGroupPolicySchema, botPolicy: ambientBotPolicySchema }),
})

export const listAmbientPolicies = defineRoute({
  method: 'GET', path: '/api/ambient/policies', summary: 'Stored ambient listening policies of the owner\'s streams. Owner token only.',
  query: z.object({ stream: z.string().optional().describe('Only this stream; the response then also carries its effective policy.') }),
  response: z.object({ stream: z.string().optional(), policy: ambientStreamPolicySchema.optional(), items: z.array(ambientPolicyRowSchema) }),
})

export const updateAmbientPolicy = defineRoute({
  method: 'PATCH', path: '/api/ambient/policies', summary: 'Sets the group or bot listening policy of one stream. Owner token only.',
  body: ambientPolicyUpdate, response: ambientPolicyChange,
})

export const updateAmbientPolicyViaPut = defineRoute({
  method: 'PUT', path: '/api/ambient/policies', summary: 'Same as the PATCH form.',
  body: ambientPolicyUpdate, response: ambientPolicyChange,
})

export const updateAmbientPolicyViaPost = defineRoute({
  method: 'POST', path: '/api/ambient/policies', summary: 'Same as the PATCH form, for clients that cannot send PATCH.',
  body: ambientPolicyUpdate, response: ambientPolicyChange,
})

// Open loops

const loopState = z.enum(['pending_me', 'waiting_other', 'snoozed', 'done', 'ignored'])
const loopDirection = z.enum(['i_owe', 'owed_to_me', 'waiting_on'])

export const openLoopSchema = z.object({
  loopId: z.string(), owner: z.string(), stream: z.string().nullable(), dedupeKey: z.string(), state: loopState, direction: loopDirection,
  title: z.string(), triggerMsgTs: timestamp.nullable(), stableCardId: z.string().nullable(), supersededById: z.string().nullable(),
  sourceQuote: z.string().nullable(), staleAfterMs: z.number().nullable(), openedAt: timestamp, updatedAt: timestamp, closedAt: timestamp.nullable(),
})

export const unifiedLoopSchema = openLoopSchema.extend({
  unifiedState: z.enum(UNIFIED_LOOP_STATES),
  kind: z.enum([
    'commitment', 'waiting_for', 'follow_up', 'question', 'obligation', 'watch', 'candidate', 'deferred_card', 'ambient_triage', 'routine',
  ]),
  summary: z.string().nullable(), dueAt: timestamp.nullable(), slaDueAt: timestamp.nullable(), sourceRef: z.string().nullable(),
  counterparty: z.string().nullable(), snoozeUntil: timestamp.nullable(), resolution: z.string().nullable(),
  preDraft: z.record(z.unknown()).nullable(), entityKey: z.string().nullable(), project: z.string().nullable(),
  confidence: z.string().nullable(), urgency: z.string().nullable(), tier: z.string().nullable(), conversationKey: z.string().nullable(),
  assignee: z.string().nullable(), originSource: z.string(), originId: z.string().nullable(), metadata: z.record(z.unknown()),
})

export const activeLoopCardSchema = z.object({
  stableCardId: z.string(), owner: z.string(), stream: z.string().nullable(), primaryLoop: openLoopSchema, foldedLoops: z.array(openLoopSchema),
  evidenceLinks: z.array(z.object({ loopId: z.string(), entityKey: z.string(), linkKind: z.string(), createdAt: timestamp })),
  state: loopState, direction: loopDirection, title: z.string(), triggerMsgTs: timestamp.nullable(), waitStartedAt: timestamp, updatedAt: timestamp,
})

const openLoopChange = z.object({
  loop: z.union([unifiedLoopSchema, openLoopSchema]).nullable().describe('The loop after the transition; unchanged when the transition was not allowed.'),
})

export const listOpenLoops = defineRoute({
  method: 'GET', path: '/api/open-loops', summary: 'The owner\'s open loops in legacy and unified form, and the active loop cards. Owner token only.',
  query: z.object({
    stream: z.string().optional(),
    state: z.string().optional().describe('Comma-separated states. Legacy states filter items; unified states filter unifiedItems.'),
  }),
  response: z.object({ items: z.array(openLoopSchema), unifiedItems: z.array(unifiedLoopSchema), cards: z.array(activeLoopCardSchema) }),
})

export const actOnOpenLoop = defineRoute({
  method: 'POST', path: '/api/open-loops/{loopId}/action',
  summary: 'Marks a loop done, snoozes, ignores or reopens it. `resolve` is accepted for `done`. Owner token only.',
  params: z.object({ loopId: z.string().min(1) }), body: openLoopActionRequest, response: openLoopChange,
})

export const transitionOpenLoop = defineRoute({
  method: 'POST', path: '/api/open-loops/{loopId}/{transition}',
  summary: 'Shorthand for the action route with the action in the path. `resolve` means `done`. Owner token only.',
  params: z.object({ loopId: z.string().min(1), transition: z.enum(['done', 'resolve', 'snooze', 'ignore', 'reopen']) }),
  body: z.object({
    until: z.string().optional().describe('Snooze until this ISO time; defaults to an hour.'), reason: z.string().optional(),
  }).optional(),
  response: openLoopChange,
})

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
  verificationBadge: harnessVerificationBadgeSchema.optional(), slowSourceLabel: z.string().optional(),
  escalationsUsed: z.number().int().optional(), hostFacts: chiefHostFactsSchema.optional(),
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
    verificationBadge: harnessVerificationBadgeSchema.optional(), slowSourceLabel: z.string().optional(),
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

const chiefSessionParams = z.object({ sessionId: z.string().min(1) })
const chiefSessionStop = z.object({ reason: z.string().optional() }).optional()

export const steerChiefSession = defineRoute({
  method: 'POST', path: '/api/chief/sessions/{sessionId}/steer', summary: 'Sends a steering message to a running Chief session. Owner token only.',
  params: chiefSessionParams, body: harnessSteerRequest,
  response: z.object({ ok: z.literal(true), session_id: z.string(), action: harnessSteerRequest.shape.action.unwrap() }),
})

export const interruptChiefSession = defineRoute({
  method: 'POST', path: '/api/chief/sessions/{sessionId}/interrupt', summary: 'Interrupts a running Chief session. Owner token only.',
  params: chiefSessionParams, body: chiefSessionStop,
  response: z.object({ ok: z.literal(true), session_id: z.string(), action: z.literal('interrupt') }),
})

export const abortChiefSession = defineRoute({
  method: 'POST', path: '/api/chief/sessions/{sessionId}/abort', summary: 'Aborts a running Chief session and its loop. Owner token only.',
  params: chiefSessionParams, body: chiefSessionStop,
  response: z.object({ ok: z.literal(true), session_id: z.string(), action: z.literal('abort') }),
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

export const simulatePolicyDecision = defineRoute({
  method: 'POST', path: '/api/policy/simulate',
  summary: 'Dry-runs the tool gate or the outbound red lines for a hypothetical call, with no side effects. Owner token only.',
  body: policySimulateRequest, response: policySimulateResponse,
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

// Workspace

export const workspaceStateSchema = z.object({
  activeWorkspaceRoot: z.string().nullable(), agentsDir: z.string().nullable(), skillsDir: z.string().nullable(),
  updatedAt: timestamp.nullable(), watchersActive: z.number().int(),
})

export const agentSpecSyncReportSchema = z.object({
  synced: z.array(z.object({
    specId: z.string(),
    action: z.enum(['unchanged', 'file_to_db', 'db_to_file', 'deleted_db', 'deleted_file', 'preset_seeded', 'skipped']),
    conflict: z.boolean(), conflictPath: z.string().optional(), winner: z.enum(['file', 'db']).optional(),
    spec: agentSpecSchema.nullable().optional(),
  })),
  conflicts: z.array(z.object({ specId: z.string(), conflictPath: z.string(), winner: z.enum(['file', 'db']) })),
  errors: z.array(z.object({ filePath: z.string(), error: z.string() })),
})

export const workspaceSwitchResultSchema = workspaceStateSchema.extend({
  ok: z.literal(true), previousRoot: z.string().nullable(),
  agentSpecReport: agentSpecSyncReportSchema.nullable().describe('Null when no workspace is active or spec sync is not running.'),
  skillsCount: z.number().int(), hooksNotified: z.number().int(),
})

export const getActiveWorkspace = defineRoute({
  method: 'GET', path: '/api/workspace/active', summary: 'The active workspace root and its agent and skill directories.',
  response: workspaceStateSchema,
})

export const setActiveWorkspace = defineRoute({
  method: 'PUT', path: '/api/workspace/active',
  summary: 'Switches the active workspace (null clears it) and resyncs its agent specs and skills. Owner token only.',
  body: workspaceActiveUpdateRequest, response: workspaceSwitchResultSchema,
})
