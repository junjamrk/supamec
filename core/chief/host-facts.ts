import { immutableSet } from '../sdk/collections.ts'
import type { HarnessStore } from '../harness/store/harness-store.ts'
import type { ChiefExecutionMode, ChiefIntentClassification } from './intent-router.ts'

const VERIFIER_ROLE_TOKENS = ['verif', 'review', 'auditor'] as const

function isVerifierLikeRole(role: string | null | undefined): boolean {
  const lower = (role ?? '').trim().toLowerCase()
  if (!lower) return false
  return VERIFIER_ROLE_TOKENS.some((tok) => lower.includes(tok))
}

export const MUTATING_OR_HIGH_STAKES_CHIEF_TOOLS: ReadonlySet<string> = immutableSet([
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

function parseFinishApprovalFromCheckpointResult(resultJson: string | null | undefined): boolean {
  if (!resultJson) return false
  try {
    const parsed = JSON.parse(resultJson) as Record<string, unknown>
    const candidates: unknown[] = [parsed, parsed.output, parsed.validatedOutput, parsed.result]
    for (const item of candidates) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      const scoreOk = typeof rec.groundingScore !== 'number' || rec.groundingScore >= 0.5
      if (!scoreOk) continue
      if (rec.passed === true) return true
      if (typeof rec.decision === 'string' && rec.decision.toLowerCase() === 'approve') return true
    }
  } catch {
    return false
  }
  return false
}

export interface ChiefHostFacts {
  readonly runId: string
  readonly sessionId: string
  readonly mutatingToolsExecuted: readonly string[]
  readonly childMutatingSessionIds: readonly string[]
  readonly delegatedReadonlySessionIds: readonly string[]
  readonly outboundDraftKeys: readonly string[]
  readonly unverifiedTaskIds: readonly string[]
  readonly requiresIndependentVerification: boolean
  readonly independentVerificationPassed: boolean
  readonly observedExecutionMode: ChiefExecutionMode
}

export function hasIndependentVerificationReceipt(durableStore: HarnessStore, runId: string): boolean {
  if (!runId) return false
  const tasks = durableStore.listTasks(runId)
  const byId = new Map(tasks.map((t) => [t.taskId, t]))
  const taskReceiptPassed = tasks.some((t) => {
    const rec = t.verificationReceipt
    if (!rec || rec.passed !== true) return false
    const verifierId = typeof rec.verifierSessionId === 'string' ? rec.verifierSessionId.trim() : ''
    if (!verifierId) return false
    if (typeof rec.groundingScore === 'number' && rec.groundingScore < 0.5) return false
    const claimedBy = t.claimedBySessionId?.trim() || ''
    if (!claimedBy || verifierId === claimedBy) return false
    for (const depId of t.dependsOn) {
      const dep = byId.get(depId)
      if (dep?.claimedBySessionId && dep.claimedBySessionId.trim() === verifierId) {
        return false
      }
    }
    return true
  })
  if (taskReceiptPassed) return true

  // Also recognize stateful workflow / subagent independent verifier sessions (`finish({ decision: 'approve' })`)
  // strictly when the verifier session is distinct from every generator/claimer session and executed zero mutating tools.
  const sessions = durableStore.listSessions({ runId })
  if (sessions.length < 2) return false
  const claimedSessionIds = new Set(
    tasks.map((t) => t.claimedBySessionId?.trim()).filter((id): id is string => Boolean(id)),
  )
  const nonVerifierWorkers = sessions.filter((s) => s.kind !== 'chief' && !isVerifierLikeRole(s.role))
  const chiefSessions = sessions.filter((s) => s.kind === 'chief')
  const generatorIds = new Set<string>([
    ...nonVerifierWorkers.map((s) => s.sessionId),
    ...chiefSessions.map((s) => s.sessionId),
    ...claimedSessionIds,
  ])

  for (const sess of sessions) {
    if (sess.kind === 'chief' || !isVerifierLikeRole(sess.role)) continue
    if (claimedSessionIds.has(sess.sessionId)) continue
    if (nonVerifierWorkers.some((g) => g.sessionId === sess.sessionId)) continue
    if (generatorIds.size === 0 || (generatorIds.size === 1 && generatorIds.has(sess.sessionId))) continue
    const cps = durableStore.listToolCheckpoints(sess.sessionId)
    const executedMutation = cps.some(
      (cp) => cp.status === 'completed' && MUTATING_OR_HIGH_STAKES_CHIEF_TOOLS.has(cp.toolName),
    )
    if (executedMutation) continue
    const approvedFinish = cps.some(
      (cp) =>
        cp.toolName === 'finish' &&
        cp.status === 'completed' &&
        parseFinishApprovalFromCheckpointResult(cp.resultJson),
    )
    if (approvedFinish) return true
    const satisfiedEvents = durableStore.listEvents(runId, {
      sessionId: sess.sessionId,
      kind: 'session.finish_contract_satisfied',
      limit: 5,
    })
    const approvedViaEvent = satisfiedEvents.some((ev) =>
      parseFinishApprovalFromCheckpointResult(JSON.stringify(ev.payload ?? {})),
    )
    if (approvedViaEvent) return true
  }

  return false
}

export function collectChiefHostFacts(params: {
  durableStore: HarnessStore
  runId: string
  sessionId?: string
  toolCalls: ReadonlyArray<{ name: string; ok: boolean }>
  draftKeys?: readonly string[]
  enforceIndependentVerification?: boolean
  hintMode?: ChiefExecutionMode
}): ChiefHostFacts {
  const { durableStore, runId, toolCalls } = params
  const rootSessionId = params.sessionId ?? ''
  const mutatingTools = new Set<string>()
  for (const tc of toolCalls) {
    if (tc.ok && MUTATING_OR_HIGH_STAKES_CHIEF_TOOLS.has(tc.name)) {
      mutatingTools.add(tc.name)
    }
  }

  const childMutatingSessionIds: string[] = []
  const delegatedReadonlySessionIds: string[] = []

  if (runId) {
    const sessions = durableStore.listSessions({ runId })
    for (const s of sessions) {
      if (s.sessionId === rootSessionId || s.depth === 0) continue
      if (s.sandboxTier === 'seatbelt_ro' && !isVerifierLikeRole(s.role)) {
        delegatedReadonlySessionIds.push(s.sessionId)
      }
      const cps = durableStore.listToolCheckpoints(s.sessionId)
      let childMutated = false
      for (const cp of cps) {
        if (cp.status === 'completed' && MUTATING_OR_HIGH_STAKES_CHIEF_TOOLS.has(cp.toolName)) {
          mutatingTools.add(cp.toolName)
          childMutated = true
        }
      }
      if (childMutated) {
        childMutatingSessionIds.push(s.sessionId)
      }
    }

    const events = durableStore.listEvents(runId, { afterSeq: 0, limit: 500 })
    for (const ev of events) {
      if (ev.kind === 'workspace.reversible_write' || ev.kind === 'write_gate.reversible_write') {
        mutatingTools.add('record_reversible_write')
        if (ev.sessionId && ev.sessionId !== rootSessionId && !childMutatingSessionIds.includes(ev.sessionId)) {
          childMutatingSessionIds.push(ev.sessionId)
        }
      } else if (ev.kind === 'evidence.recorded' && ev.sessionId && ev.sessionId !== rootSessionId) {
        // Programs edit with tools of their own. Core's record of what they changed counts, whatever the tool.
        const { evidence } = (ev.payload ?? {}) as { evidence?: { kind?: unknown } }
        if ((evidence?.kind === 'commit' || evidence?.kind === 'diff') && !childMutatingSessionIds.includes(ev.sessionId)) {
          childMutatingSessionIds.push(ev.sessionId)
        }
      } else if (ev.kind === 'outbound.dispatched' || ev.kind === 'external_action.dispatched') {
        mutatingTools.add('execute_external_action')
        if (ev.sessionId && ev.sessionId !== rootSessionId && !childMutatingSessionIds.includes(ev.sessionId)) {
          childMutatingSessionIds.push(ev.sessionId)
        }
      }
    }
  }

  const tasks = runId ? durableStore.listTasks(runId) : []
  const unverifiedTaskIds = tasks
    .filter((t) => t.requiresVerification && t.status !== 'cancelled')
    .map((t) => t.taskId)

  const independentVerificationPassed = hasIndependentVerificationReceipt(durableStore, runId)
  const requiresIndependentVerification =
    params.enforceIndependentVerification === true ||
    mutatingTools.size > 0 ||
    childMutatingSessionIds.length > 0 ||
    unverifiedTaskIds.length > 0

  const hasDelegationToolUse = toolCalls.some(
    (tc) =>
      tc.ok &&
      (tc.name === 'harness_spawn' || tc.name === 'invoke_subagent' || tc.name === 'run_workflow'),
  )

  let observedExecutionMode: ChiefExecutionMode = params.hintMode ?? 'fast_path'
  if (requiresIndependentVerification || independentVerificationPassed) {
    observedExecutionMode = 'generator_verifier_dag'
  } else if (delegatedReadonlySessionIds.length >= 2 && hasDelegationToolUse) {
    observedExecutionMode = 'parallel_readonly_swarm'
  } else if (observedExecutionMode === 'generator_verifier_dag') {
    // Pure read/analytical execution with zero host-observed mutations never locks into generator_verifier_dag.
    observedExecutionMode = 'fast_path'
  }

  return {
    runId,
    sessionId: rootSessionId,
    mutatingToolsExecuted: [...mutatingTools],
    childMutatingSessionIds,
    delegatedReadonlySessionIds,
    outboundDraftKeys: [...(params.draftKeys ?? [])],
    unverifiedTaskIds,
    requiresIndependentVerification,
    independentVerificationPassed,
    observedExecutionMode,
  }
}

export function shouldTriggerHardVerificationGate(params: {
  classification?: ChiefIntentClassification
  durableStore: HarnessStore
  runId: string
  sessionId?: string
  toolCalls: ReadonlyArray<{ name: string; ok: boolean }>
  draftKeys?: readonly string[]
  enforceIndependentVerification?: boolean
}): boolean {
  const facts = collectChiefHostFacts({
    durableStore: params.durableStore,
    runId: params.runId,
    sessionId: params.sessionId,
    toolCalls: params.toolCalls,
    draftKeys: params.draftKeys,
    enforceIndependentVerification: params.enforceIndependentVerification,
    hintMode: params.classification?.mode,
  })
  return facts.requiresIndependentVerification && !facts.independentVerificationPassed
}
