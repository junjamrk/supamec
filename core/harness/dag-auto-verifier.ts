import { isAcpAdapterId } from '../runtime/types.ts'
import { immutableSet } from '../sdk/collections.ts'
import { detectL4OrSecretLeak } from '../knowledge/memfs.ts'
import type { MailboxRunnerBridge } from './mailbox.ts'
import { findHelperSpec, listHelperSpecs } from './helper-spec.ts'
import {
  getSessionFinishedOutput,
  type JsonSchemaContract,
} from './finish-contract.ts'
import type { ProviderCeiling, SharedTask } from './schema.ts'
import type { SessionSpawner } from './spawner.ts'
import type { SharedTaskWithVerification, UpdateTaskWithVerificationResult } from './store/sessions-and-tasks.ts'
import { HarnessPolicyError, type HarnessCoreState } from './types.ts'
import { reviewChildWork } from './verifier-evidence.ts'
import type { CreateGenerateVerifyPairInput, CreateGenerateVerifyPairResult } from './dag-scheduler.ts'

export const VERIFIER_FINISH_SCHEMA: JsonSchemaContract = {
  type: 'object',
  additionalProperties: false,
  properties: {
    decision: { type: 'string', enum: ['approve', 'reject'] },
    evidence: { type: 'string', minLength: 1 },
    groundingScore: { type: 'number', minimum: 0, maximum: 1 },
    evidenceRefs: { type: 'array', items: { type: 'string' } },
  },
  required: ['decision', 'evidence'],
}

export interface VerifierFinishOutput {
  decision: 'approve' | 'reject'
  evidence: string
  groundingScore?: number
  evidenceRefs?: string[]
}

const VERIFIER_READONLY_TOOLS_DENY: readonly string[] = [
  'write_file',
  'edit_file',
  'file_edit',
  'apply_patch',
  'git_commit',
  'git_commit_worktree',
  'git_push',
  'git_sync_branch',
  'create_draft',
  'submit_draft',
  'execute_external_action',
  'record_reversible_write',
  'define_agent',
  'spawn',
  'harness_spawn',
  'run_workflow',
  'task_create',
  'task_claim',
  'task_update',
  'switch_model',
]

export interface VerifierToolTraceItem {
  name: string
  args?: unknown
  ok: boolean
  summary?: string
}

export interface AutonomousVerificationInput {
  runId: string
  generatorSessionId: string
  question: string
  candidateAnswer: string
  toolCalls: ReadonlyArray<VerifierToolTraceItem>
  citations?: readonly string[]
  draftKeys?: readonly string[]
  verifierRole?: string
  taintTags?: readonly string[]
  maxSensitivity?: ProviderCeiling
  timeoutMs?: number
}

const MUTATING_VERIFIER_GATE_TOOLS: ReadonlySet<string> = immutableSet([
  'file_edit',
  'apply_patch',
  'write_file',
  'edit_file',
  'run_in_sandbox',
  'git_commit',
  'git_commit_worktree',
  'git_push',
  'git_sync_branch',
  'record_reversible_write',
  'submit_draft',
  'execute_external_action',
])

const FILE_EDIT_FAMILY_TOOLS: ReadonlySet<string> = immutableSet([
  'file_edit',
  'apply_patch',
  'write_file',
  'edit_file',
])

function extractMutatingTargetScope(tc: VerifierToolTraceItem): string {
  const bucket = FILE_EDIT_FAMILY_TOOLS.has(tc.name) ? 'file_mutation' : tc.name
  if (!tc.args || typeof tc.args !== 'object' || Array.isArray(tc.args)) {
    return bucket
  }
  const obj = tc.args as Record<string, unknown>
  for (const key of ['path', 'filePath', 'file', 'target', 'idempotencyKey'] as const) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) {
      return `${bucket}:${val.trim()}`
    }
  }
  return bucket
}

/**
 * State-aware terminal failure check (Falsification-First Verifier):
 * - Exploratory read-only tool errors never automatically poison a passing verification verdict.
 * - Mutating or sandbox test tool failures ARE tracked per target scope, and are cleared if a
 *   subsequent retry on the same scope (or a subsequent passing `run_in_sandbox` check) succeeds.
 */
export function hasUnrecoveredMutatingToolFailure(toolCalls: ReadonlyArray<VerifierToolTraceItem>): boolean {
  const unresolvedScopes = new Set<string>()
  for (const tc of toolCalls) {
    if (!MUTATING_VERIFIER_GATE_TOOLS.has(tc.name)) continue
    const scope = extractMutatingTargetScope(tc)
    if (!tc.ok) {
      unresolvedScopes.add(scope)
    } else {
      unresolvedScopes.delete(scope)
      if (tc.name === 'run_in_sandbox') {
        unresolvedScopes.delete('run_in_sandbox')
      }
    }
  }
  return unresolvedScopes.size > 0
}

export function formatVerifierToolTrace(toolCalls: ReadonlyArray<VerifierToolTraceItem>): string {
  if (toolCalls.length === 0) return 'no_tools_recorded'
  return toolCalls.map((tc) => {
    let argDigest = ''
    if (tc.args && typeof tc.args === 'object' && !Array.isArray(tc.args)) {
      const pairs = Object.entries(tc.args as Record<string, unknown>)
        .filter(([k, v]) => v !== undefined && v !== null && !/(?:token|secret|password|key|content|replacement|patch|body)/iu.test(k))
        .slice(0, 2)
        .map(([k, v]) => {
          const raw = typeof v === 'string' ? (v.length > 48 ? `${v.slice(0, 45)}...` : v) : JSON.stringify(v).slice(0, 48)
          const scrubbed = detectL4OrSecretLeak(raw).leaked ? '<redacted>' : raw.replace(/[\r\n]+/gu, ' ')
          return `${k}=${scrubbed}`
        })
      if (pairs.length > 0) argDigest = `(${pairs.join(',')})`
    }
    const status = tc.ok ? 'ok' : `err${tc.summary ? `:${tc.summary.slice(0, 48).replace(/[\r\n]+/gu, ' ')}` : ''}`
    return `${tc.name}${argDigest}:${status}`
  }).join('; ')
}

export interface AutonomousVerificationResult {
  executed: boolean
  approved: boolean
  verifierSessionId?: string
  verifyTaskId?: string
  reason: string
}

export interface AutonomousVerifierSchedulerPort {
  hasIndependentVerificationReceipt(runId: string): boolean
  createGenerateVerifyPair(input: CreateGenerateVerifyPairInput): CreateGenerateVerifyPairResult
  claimTask(input: { runId: string; taskId: string; sessionId: string; expectedVersion?: number }): {
    claimed: boolean
    task: SharedTask | null
  }
  updateTask(input: {
    runId: string
    taskId: string
    sessionId?: string
    expectedVersion: number
    status?: SharedTaskWithVerification['status']
    resultSummary?: string | null
  }): UpdateTaskWithVerificationResult
  verifyTask(input: {
    runId: string
    taskId: string
    verifierSessionId: string
    verifierRole?: string
    decision: 'approve' | 'reject'
    evidence: string
    evidenceRefs?: readonly string[]
    groundingScore?: number
    rejectionReason?: string
    expectedVersion?: number
  }): UpdateTaskWithVerificationResult
}

function resolveStructuredVerifierVerdict(
  structured: VerifierFinishOutput | undefined,
  hasFailedMutatingCall: boolean,
): { ok: true; decision: 'approve' | 'reject'; evidence: string; groundingScore: number; extraRefs: string[] } | { ok: false; reason: string } {
  if (!structured) {
    return { ok: false, reason: 'verifier_finish_contract_unmet' }
  }
  const cleanEvidence = structured.evidence.trim()
  if (hasFailedMutatingCall) {
    return {
      ok: true,
      decision: 'reject',
      evidence: `mutating_tool_failure: ${cleanEvidence.slice(0, 240)}`,
      groundingScore: 0.2,
      extraRefs: structured.evidenceRefs ?? [],
    }
  }
  const score =
    typeof structured.groundingScore === 'number' && Number.isFinite(structured.groundingScore)
      ? Math.max(0, Math.min(1, structured.groundingScore))
      : structured.decision === 'approve'
        ? 0.92
        : 0.25
  return {
    ok: true,
    decision: structured.decision,
    evidence: cleanEvidence.slice(0, 400),
    groundingScore: score,
    extraRefs: structured.evidenceRefs ?? [],
  }
}

export async function executeAutonomousDagVerification(
  deps: {
    core: HarnessCoreState
    scheduler: AutonomousVerifierSchedulerPort
    spawner: SessionSpawner | null
    runner: MailboxRunnerBridge | null
  },
  input: AutonomousVerificationInput,
): Promise<AutonomousVerificationResult> {
  const { core, scheduler, spawner, runner } = deps
  if (scheduler.hasIndependentVerificationReceipt(input.runId)) {
    return { executed: false, approved: true, reason: 'already_verified' }
  }
  if (!spawner || !runner) {
    return { executed: false, approved: false, reason: 'no_execution_backend' }
  }
  const run = core.store.getRun(input.runId)
  if (!run || run.state === 'stopped' || run.outboxFrozen) {
    return { executed: false, approved: false, reason: 'run_not_active' }
  }

  const tasks = core.store.listTasks(input.runId)
  let verifyTask = tasks.find(t => t.requiresVerification && t.status !== 'cancelled')
  const verifierRole = input.verifierRole ?? verifyTask?.requiredRole ?? 'verifier'
  const spec = findHelperSpec(listHelperSpecs(core.store, run.owner), verifierRole)
  // Without a verifier of its own, work done on a connected program is checked by a separate session on that program.
  const generator = core.store.getSession(input.generatorSessionId)
  const borrowed = !spec && generator && isAcpAdapterId(generator.runtimeId) ? generator : undefined
  if (!core.modelPort && !borrowed && !(spec && core.resolveRuntimeAdapter(spec.runtimeId))) {
    return { executed: false, approved: false, reason: 'no_execution_backend' }
  }
  let generateTask = verifyTask
    ? tasks.find(t => verifyTask!.dependsOn.includes(t.taskId))
    : tasks.find(t => !t.requiresVerification && t.status !== 'cancelled')

  if (!verifyTask) {
    const pair = scheduler.createGenerateVerifyPair({
      runId: input.runId,
      sessionId: input.generatorSessionId,
      generateTaskId: `task_generate_${input.runId}`,
      verifyTaskId: `task_verify_${input.runId}`,
      generateTitle: `Generate: ${input.question.slice(0, 80)}`,
      generateDescription: `Execute mutating deliverable for session ${input.generatorSessionId}`,
      generateRequiredRole: 'generator',
      verifyTitle: `Verify: ${input.question.slice(0, 80)}`,
      verifyDescription: `Independent verifier required for run ${input.runId}`,
      verifyRequiredRole: verifierRole,
      generateRequiresVerification: false,
    })
    generateTask = pair.generateTask
    verifyTask = pair.verifyTask
  }

  const toolTraceSummary = formatVerifierToolTrace(input.toolCalls)
  const genSummary = `Tools=[${toolTraceSummary.slice(0, 320)}] Answer=${input.candidateAnswer.slice(0, 240)}`

  // 1. Ensure upstream generateTask is claimed & completed by generatorSessionId
  if (generateTask && generateTask.status !== 'done') {
    let activeGen = core.store.getTask(generateTask.taskId)
    if (activeGen && activeGen.status === 'open') {
      scheduler.claimTask({
        runId: input.runId,
        taskId: activeGen.taskId,
        sessionId: input.generatorSessionId,
        expectedVersion: activeGen.version,
      })
      activeGen = core.store.getTask(activeGen.taskId)
    }
    if (activeGen && activeGen.status !== 'done') {
      scheduler.updateTask({
        runId: input.runId,
        taskId: activeGen.taskId,
        sessionId: activeGen.claimedBySessionId ?? input.generatorSessionId,
        expectedVersion: activeGen.version,
        status: 'done',
        resultSummary: genSummary,
      })
    }
  }

  // 2. Claim verifyTask under generatorSessionId and transition to ready_for_verification synchronously
  let activeVerify = core.store.getTask(verifyTask.taskId)
  if (!activeVerify) {
    return { executed: false, approved: false, reason: 'verify_task_missing' }
  }
  if (activeVerify.status === 'open') {
    scheduler.claimTask({
      runId: input.runId,
      taskId: activeVerify.taskId,
      sessionId: input.generatorSessionId,
      expectedVersion: activeVerify.version,
    })
    activeVerify = core.store.getTask(activeVerify.taskId)
  }
  if (activeVerify && activeVerify.status === 'claimed') {
    const readyRes = scheduler.updateTask({
      runId: input.runId,
      taskId: activeVerify.taskId,
      sessionId: activeVerify.claimedBySessionId ?? input.generatorSessionId,
      expectedVersion: activeVerify.version,
      status: 'ready_for_verification',
      resultSummary: genSummary,
    })
    activeVerify = readyRes.task ?? core.store.getTask(activeVerify.taskId)
  }
  if (!activeVerify || activeVerify.status !== 'ready_for_verification') {
    return { executed: false, approved: false, verifyTaskId: verifyTask.taskId, reason: 'verify_task_not_ready' }
  }

  const childWork = await reviewChildWork(core, input.runId)

  // 3. Spawn an independent read-only verifier subagent session with strict finish(VERIFIER_FINISH_SCHEMA) contract
  const spawned = await spawner.spawn({
    runId: input.runId,
    parentSessionId: input.generatorSessionId,
    kind: 'worker',
    source: 'agent',
    mode: 'single',
    role: verifierRole,
    ...(spec ? { agentSpecId: spec.specId } : {}),
    ...(borrowed ? { runtimeId: borrowed.runtimeId, model: borrowed.model } : {}),
    sandboxTier: 'seatbelt_ro',
    readOnly: true,
    toolsDeny: [...VERIFIER_READONLY_TOOLS_DENY],
    outputSchema: VERIFIER_FINISH_SCHEMA,
    strictOutputSchema: true,
    ...(input.taintTags && input.taintTags.length > 0 ? { taintTags: [...input.taintTags] } : {}),
    ...(input.maxSensitivity ? { maxSensitivity: input.maxSensitivity } : {}),
    summary: `Independent verifier for ${activeVerify.taskId}`,
    autoStart: false,
  }).catch((error: unknown) => {
    // The verifier's own agent may not see what this work contains. The answer then arrives unverified.
    if (error instanceof HarnessPolicyError && error.code === 'taint_violation') return null
    throw error
  })
  if (!spawned) return { executed: false, approved: false, verifyTaskId: activeVerify.taskId, reason: 'verifier_not_permitted' }
  const verifierSession = spawned.sessions[0]
  if (!verifierSession || verifierSession.sessionId === (activeVerify.claimedBySessionId ?? input.generatorSessionId)) {
    return { executed: false, approved: false, verifyTaskId: activeVerify.taskId, reason: 'verifier_spawn_failed' }
  }

  const verifyPrompt = [
    `You are an independent read-only Verifier session (${verifierSession.sessionId}) auditing task "${activeVerify.title}".`,
    `Goal: ${input.question.slice(0, 600)}`,
    `Executed Tool Trace: ${toolTraceSummary}`,
    `Citations: ${(input.citations ?? []).join(', ') || 'none'}`,
    `Draft Keys: ${(input.draftKeys ?? []).join(', ') || 'none'}`,
    `Candidate Deliverable:\n${input.candidateAnswer.slice(0, 1_200)}`,
    ...(childWork.promptSection ? [childWork.promptSection] : []),
    'Check that mutating operations succeeded without unresolved errors, that the diffs implement the goal, and that the deliverable matches the host-observed evidence.',
    'Conclude strictly by calling the `finish` tool with { "decision": "approve" | "reject", "evidence": "<grounded audit evidence>", "groundingScore": 0.0-1.0 }.',
  ].join('\n')

  // A program reads the diff before it answers, which takes minutes, not seconds.
  const external = isAcpAdapterId(verifierSession.runtimeId)
  const waitMs = Math.max(500, Math.min(external ? 600_000 : 15_000, Math.floor((input.timeoutMs ?? 10_000) * 0.6)))
  await runner.launchSession(verifierSession.sessionId, {
    prompt: verifyPrompt,
    postResultToBoard: true,
  })
  if (runner.waitForSessionIdle) {
    const idle = await runner.waitForSessionIdle(verifierSession.sessionId, waitMs)
    if (!idle) {
      await runner.interruptSession?.(verifierSession.sessionId, 'verifier_timeout').catch(() => {})
      return {
        executed: true,
        approved: false,
        verifierSessionId: verifierSession.sessionId,
        verifyTaskId: activeVerify.taskId,
        reason: 'verifier_timeout',
      }
    }
  }

  const latestTask = core.store.getTask(activeVerify.taskId)
  if (!latestTask || latestTask.status !== 'ready_for_verification') {
    return {
      executed: true,
      approved: scheduler.hasIndependentVerificationReceipt(input.runId),
      verifierSessionId: verifierSession.sessionId,
      verifyTaskId: activeVerify.taskId,
      reason: 'verified_during_session',
    }
  }

  const structured = getSessionFinishedOutput<VerifierFinishOutput>(core, verifierSession.sessionId)
  const hasFailedMutating = hasUnrecoveredMutatingToolFailure(input.toolCalls)
  const verdict = resolveStructuredVerifierVerdict(structured, hasFailedMutating)
  const failedTests = childWork.evidence.filter((e) => e.kind === 'test_run' && e.exitCode !== 0)
  const resolved = verdict.ok && childWork.verdict === 'failed'
    ? {
        ...verdict,
        decision: 'reject' as const,
        evidence: `host_test_failed: ${failedTests.map((e) => e.source).join(', ') || 'machine evidence failed'}`.slice(0, 400),
        groundingScore: 0,
      }
    : verdict
  if (!resolved.ok) {
    return {
      executed: true,
      approved: false,
      verifierSessionId: verifierSession.sessionId,
      verifyTaskId: latestTask.taskId,
      reason: resolved.reason,
    }
  }

  const evidenceRefs = [
    ...(input.citations ?? []),
    ...resolved.extraRefs,
    ...input.toolCalls.filter(tc => tc.ok).map(tc => `tool:${tc.name}`),
    ...childWork.refs,
    `verifier:${verifierSession.sessionId}`,
  ]
  const verified = scheduler.verifyTask({
    runId: input.runId,
    taskId: latestTask.taskId,
    verifierSessionId: verifierSession.sessionId,
    verifierRole,
    decision: resolved.decision,
    evidence: resolved.evidence,
    evidenceRefs,
    groundingScore: resolved.groundingScore,
    ...(resolved.decision === 'reject' ? { rejectionReason: resolved.evidence } : {}),
    expectedVersion: latestTask.version,
  })

  return {
    executed: true,
    approved: verified.updated && resolved.decision === 'approve',
    verifierSessionId: verifierSession.sessionId,
    verifyTaskId: latestTask.taskId,
    reason: resolved.evidence,
  }
}
