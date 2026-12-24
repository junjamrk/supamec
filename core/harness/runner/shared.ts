import { randomUUID } from 'node:crypto'
import { readBrainFile } from '../../knowledge/memfs-guards.ts'
import { isScopedPage } from '../../knowledge/scope.ts'
import { sessionMemory } from '../../sessions/memory.ts'
import { join } from 'node:path'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { normalizeTrajectoryPatternSlug } from '../../knowledge/ace-curator.ts'
import { normalizeLearningSignal } from '../../knowledge/signals.ts'
import { UnifiedToolPlane, type RegisteredTool, type ToolExecutionContext } from '../../tools/registry.ts'
import { resolveEffectiveMemoryScope, type WorkspacePermission } from '../agent-spec.ts'
import { resolveToolReplayPolicy, type HarnessLoopTool } from '../agent-loop.ts'
import type { ChatModelPort } from '../../ports.ts'
import type { MailboxRouter } from '../mailbox.ts'
import type { AgentSpec, HarnessRun, HarnessSession } from '../schema.ts'
import type { HarnessCoreState } from '../types.ts'

export function isClosedSqliteError(err: unknown): boolean {
  return /database is not open/iu.test(err instanceof Error ? err.message : String(err))
}

// An automatically allocated slice is the internal loop's fair share; only an owner limit stops an external program.
export function enforcesTokenCap(
  spec: AgentSpec | null | undefined,
  sliceSource: 'none' | 'run' | 'parent',
  external?: boolean,
): boolean {
  return !external || sliceSource === 'none' || Boolean(spec?.budget?.maxTokens)
}

export function wrapSessionModelPort(base: ChatModelPort, abortSignal?: AbortSignal): ChatModelPort {
  if (!abortSignal) return base
  const mergeSig = (reqSig?: AbortSignal): AbortSignal =>
    reqSig && reqSig !== abortSignal ? AbortSignal.any([abortSignal, reqSig]) : abortSignal
  const raceAbort = <T>(p: Promise<T>, sig: AbortSignal): Promise<T> => {
    if (sig.aborted) {
      return Promise.reject(sig.reason instanceof Error ? sig.reason : Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(sig.reason instanceof Error ? sig.reason : Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      sig.addEventListener('abort', onAbort, { once: true })
      p.then(
        (v) => { sig.removeEventListener('abort', onAbort); resolve(v) },
        (e) => { sig.removeEventListener('abort', onAbort); reject(e) },
      )
    })
  }
  return {
    model: base.model,
    turn: (req) => {
      const sig = mergeSig(req.signal ?? req.abortSignal)
      return raceAbort(base.turn({ ...req, signal: sig, abortSignal: sig }), sig)
    },
    ...(typeof base.streamTurn === 'function'
      ? {
          async *streamTurn(req) {
            const sig = mergeSig(req.signal ?? req.abortSignal)
            const iter = base.streamTurn!({ ...req, signal: sig, abortSignal: sig })[Symbol.asyncIterator]()
            try {
              while (true) {
                const next = await raceAbort(iter.next(), sig)
                if (next.done) break
                yield next.value
              }
            } finally {
              if (sig.aborted) void iter.return?.().catch(() => {})
            }
          },
        }
      : {}),
  }
}

export function inferToolKind(toolName: string): string {
  const lower = toolName.toLowerCase()
  if (lower.includes('read') || lower.includes('search') || lower.includes('list') || lower.includes('grep') || lower.includes('get')) {
    return 'read'
  }
  if (lower.includes('write') || lower.includes('edit') || lower.includes('patch') || lower.includes('create') || lower.includes('delete')) {
    return 'write'
  }
  if (lower.includes('send') || lower.includes('post') || lower.includes('email') || lower.includes('reply')) {
    return 'send'
  }
  return 'tool'
}

export function emitLearningSignal(core: HarnessCoreState, rawSignal: Record<string, unknown>): void {
  try {
    const normalized = normalizeLearningSignal(rawSignal)
    core.onLearningSignal?.(normalized)
    const router = core.memoryRouter as
      | { claims?: { recordLearningSignal?: (signal: unknown) => unknown } }
      | undefined
    router?.claims?.recordLearningSignal?.(normalized)
  } catch {
    // Learning signal emission must never break execution lifecycle
  }
}

export function readWorkMemFsFile(core: Pick<HarnessCoreState, 'memoryRouter' | 'workBrainDir'>, owner: string, relPath: string): string | null {
  if (core.memoryRouter?.isPaused?.(owner)) return null
  if (core.memoryRouter) return core.memoryRouter.dualBrain?.memfs?.readFile?.('work', relPath)?.trim() || null
  return core.workBrainDir ? readBrainFile(core.workBrainDir, join(core.workBrainDir, relPath))?.trim() || null : null
}

export interface SessionStylePlaybookState {
  stylePlaybook?: string
  launchedDirectlyBySpawner?: boolean
}

export function sanitizeStylePlaybookBody(raw?: string | null): string {
  if (!raw) return ''
  const withoutFrontmatter = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/u, '')
  return withoutFrontmatter
    .replace(/<private_memory[^>]*>[\s\S]*?<\/private_memory>/giu, '')
    .replace(/<private[^>]*>[\s\S]*?<\/private>/giu, '')
    .replace(/^\s*\[private\].*$/gmu, '')
    .replace(/<!--\s*aiu:timeline\s*-->[\s\S]*$/iu, '')
    .trim()
}

export function readEffectiveStylePlaybook(
  core: HarnessCoreState,
  owner: string,
  opts: { allowPrivateBrain?: boolean } = {},
): string {
  const workBody = sanitizeStylePlaybookBody(readWorkMemFsFile(core, owner, 'system/style-playbook.md'))
  if (!opts.allowPrivateBrain || core.memoryRouter?.isPaused?.(owner)) return workBody
  const privBody = sanitizeStylePlaybookBody(core.memoryRouter?.dualBrain?.memfs?.readFile?.('private', 'system/style-playbook.md'))
  if (!privBody) return workBody
  if (!workBody) return privBody
  const seen = new Set<string>()
  const merged: string[] = []
  for (const line of `${workBody}\n${privBody}`.split(/\r?\n/u)) {
    const t = line.trim()
    if (!t || seen.has(t.toLowerCase())) continue
    seen.add(t.toLowerCase())
    merged.push(line)
  }
  return merged.join('\n').trim()
}

export function extractStylePlaybookBody(text?: string | null): string {
  if (!text) return ''
  const m = /<style_playbook>\s*([\s\S]*?)\s*<\/style_playbook>/iu.exec(text)
  return m?.[1] ? sanitizeStylePlaybookBody(m[1]) : ''
}

export function deduplicateStylePlaybookBlocks(text: string): string {
  let seen = false
  return text
    .replace(/<style_playbook>[\s\S]*?<\/style_playbook>/giu, (match) => {
      if (!seen) {
        seen = true
        return match
      }
      return ''
    })
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

export function stripStylePlaybookFromMemoryText(text: string): string {
  return text
    .replace(/<style_playbook>[\s\S]*?<\/style_playbook>/giu, '')
    .replace(/<memory_ctx_([a-f0-9]+)\b[^>]*ref="(?:work|private):system\/style-playbook"[^>]*>[\s\S]*?<\/memory_ctx_\1>/giu, '')
    .replace(/<core_memory>\s*<\/core_memory>/giu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

export function getSessionStylePlaybook(core: Pick<HarnessCoreState, 'store' | 'sessionStyles'>, sessionId: string): string | undefined {
  const cached = core.sessionStyles.get(sessionId)?.stylePlaybook
  if (cached) return cached
  const sess = core.store.getSession(sessionId)
  if (!sess) return undefined
  const events = core.store.listEvents(sess.runId, { sessionId, limit: 10 })
  for (const ev of events) {
    if ((ev.kind === 'session.spawned' || ev.kind === 'session.forked') && ev.payload && typeof ev.payload === 'object') {
      const sp = (ev.payload as { stylePlaybook?: unknown }).stylePlaybook
      if (typeof sp === 'string' && sp.trim()) {
        const clean = sanitizeStylePlaybookBody(sp)
        if (clean) {
          core.sessionStyles.set(sessionId, { stylePlaybook: clean })
          return clean
        }
      }
    }
  }
  return undefined
}

export function setSessionStylePlaybookState(
  core: Pick<HarnessCoreState, 'sessionStyles'>,
  sessionId: string,
  patch: SessionStylePlaybookState,
): void {
  const map = core.sessionStyles
  const prev = map.get(sessionId) ?? {}
  map.set(sessionId, { ...prev, ...patch })
}

export async function buildMemoryScopePrompt(
  core: Pick<HarnessCoreState, 'store' | 'sessionStyles' | 'memoryRouter' | 'workBrainDir'>,
  session: HarnessSession,
  run: HarnessRun,
  spec: AgentSpec | null,
  prompt: string,
  isExternal: boolean,
  existingSystemPrompt?: string,
): Promise<string> {
  const { scope } = resolveEffectiveMemoryScope(spec?.memoryScope, { isExternal })
  if (scope === 'none') return ''
  if (scope === 'run') {
    const boardText = core.store.readBoardMessages(run.runId, { limit: 8 })
      .filter(m => (!isExternal && session.maxSensitivity === 'l4') || (!m.taintTags.includes('l4') && !m.taintTags.includes('kb:private')))
      .map(m => `- [${m.topic}] (${m.fromSessionId}): ${m.body.slice(0, 240)}`).join('\n')
    return boardText ? `<run_board_memory runId="${run.runId}">\n${boardText.slice(0, 2_000)}\n</run_board_memory>` : ''
  }
  const access = sessionMemory(core.store, { owner: run.owner, runId: run.runId, sessionId: session.sessionId })
  if (!access) return ''
  const { focus, projectSlug } = access
  const styleMap = core.sessionStyles
  const styleState = styleMap.get(session.sessionId)
  const launchedDirectly = styleState?.launchedDirectlyBySpawner === true
  if (launchedDirectly && styleState) {
    styleState.launchedDirectlyBySpawner = false
  }
  const alreadyHasStylePlaybook = Boolean(
    launchedDirectly
    || existingSystemPrompt?.includes('<style_playbook>')
    || spec?.systemPrompt?.includes('<style_playbook>'),
  )
  const deferredPlaybook = !alreadyHasStylePlaybook
    ? (styleState?.stylePlaybook ?? getSessionStylePlaybook(core, session.sessionId))
    : undefined

  const sections: string[] = []
  let hasStylePlaybook = alreadyHasStylePlaybook
  if (deferredPlaybook) {
    const clean = sanitizeStylePlaybookBody(deferredPlaybook)
    if (clean) {
      sections.push(`<style_playbook>\n${clean}\n</style_playbook>`)
      hasStylePlaybook = true
    }
  }

  const workRules = readWorkMemFsFile(core, run.owner, 'system/work-rules.md')
  if (workRules) {
    sections.push(`<work_rules>\n${workRules.slice(0, 2_000)}\n</work_rules>`)
  }

  if (scope === 'owner') {
    const activeCtx = readWorkMemFsFile(core, run.owner, 'system/active-context.md')
    if (activeCtx) {
      sections.push(`<active_context>\n${activeCtx.slice(0, 2_000)}\n</active_context>`)
    }
  }

  const router = core.memoryRouter
  if (router) {
    const effectiveSensitivity = !isExternal && access.allowPrivate ? 'l4' : 'normal'
    const caller = isExternal ? ('external' as const) : ('owner' as const)
    try {
      if (scope === 'owner' && typeof router.assemblePromptContext === 'function') {
        const assembled = await router.assemblePromptContext({
          query: prompt,
          owner: run.owner, focus,
          caller,
          maxSensitivity: effectiveSensitivity,
          maxTokens: 1_200,
        })
        const rawText = (assembled?.promptText ?? '').trim()
        const text = hasStylePlaybook
          ? stripStylePlaybookFromMemoryText(rawText)
          : deduplicateStylePlaybookBlocks(rawText)
        if (text) {
          sections.push(`<scoped_memory scope="owner">\n${text}\n</scoped_memory>`)
        }
      } else if (typeof router.retrieve === 'function') {
        const retrieved = await router.retrieve({
          query: prompt,
          owner: run.owner, focus,
          caller,
          maxSensitivity: effectiveSensitivity,
          brains: ['work'],
          ...(projectSlug ? { appliesTo: [projectSlug] } : {}),
          limit: 6,
        })
        const items = retrieved.sections.map(s => isScopedPage(s.slug)
          ? `- ${s.sectionContent}`
          : `- [${s.slug}${s.sectionTitle ? ` / ${s.sectionTitle}` : ''}] ${s.sectionContent.slice(0, 300)}`)
        if (items.length > 0) {
          sections.push(`<scoped_memory scope="${projectSlug ? `project:${projectSlug}` : scope}">\n${items.join('\n').slice(0, 3_000)}\n</scoped_memory>`)
        }
      }
    } catch {
      // Best-effort memory retrieval
    }
  }

  return sections.join('\n\n')
}

function isReadOnlySession(core: HarnessCoreState, session: HarnessSession): boolean {
  return session.desiredPermission === 'read_only' || core.sessionToolsDeny.get(session.sessionId)?.has('__READ_ONLY__') === true
}

function sessionRegistryTools(
  core: HarnessCoreState,
  session: HarnessSession,
  spec: AgentSpec | null,
  readOnlyOnly: boolean,
): RegisteredTool[] {
  if (core.toolRegistry instanceof UnifiedToolPlane) {
    return core.toolRegistry.selectForSession({
      tools: spec?.tools,
      toolsDeny: spec?.toolsDeny,
      maxSensitivity: session.maxSensitivity,
      sessionKind: session.kind,
      role: session.role,
      readOnlyOnly,
    })
  }
  return core.toolRegistry?.list(readOnlyOnly ? { readOnly: true } : undefined) ?? []
}

export function computeExternalAllowedTools(
  core: HarnessCoreState,
  session: HarnessSession,
  spec: AgentSpec | null,
  acpPermission?: WorkspacePermission,
): string[] {
  if (spec?.toolsDeny?.includes('*')) {
    return []
  }
  const restricted = spec && ((spec.tools.length > 0 && !spec.tools.includes('*')) || (spec.toolsDeny?.length ?? 0) > 0)
  const readOnly = acpPermission === 'read_only' || isReadOnlySession(core, session)
  if (readOnly || core.sessionToolsDeny.has(session.sessionId) || (core.toolRegistry && (restricted || acpPermission !== undefined))) {
    const candidates = sessionRegistryTools(core, session, spec, readOnly).map(t => t.name)
    return [...core.resolveSessionAllowedTools(session, candidates)]
  }
  if (spec && spec.tools.length > 0 && !spec.tools.includes('*')) {
    const denySet = new Set(spec.toolsDeny ?? [])
    return spec.tools.filter((t) => !denySet.has(t))
  }
  return ['*']
}

export function projectInternalLoopTools(
  core: HarnessCoreState,
  session: HarnessSession,
  run: HarnessRun,
  sessionSpec: AgentSpec | null,
): { loopTools: HarnessLoopTool[]; allowedToolNames: Set<string> } {
  const readOnly = isReadOnlySession(core, session)
  const baseLoopTools = (core.defaultLoopTools?.(session, run) ?? [])
    .filter(t => !readOnly || core.toolRegistry?.get(t.name)?.readOnly !== false)
  const baseToolNames = new Set(baseLoopTools.map((t) => t.name))
  const projectedRegistryTools: HarnessLoopTool[] = []
  if (core.toolRegistry) {
    for (const regTool of sessionRegistryTools(core, session, sessionSpec, readOnly)) {
      if (baseToolNames.has(regTool.name)) continue
      const schemaObj = zodToJsonSchema(regTool.inputSchema, {
        name: regTool.name,
        $refStrategy: 'none',
      }) as { definitions?: Record<string, Record<string, unknown>> } & Record<string, unknown>
      const parameters = schemaObj.definitions?.[regTool.name] ?? schemaObj
      projectedRegistryTools.push({
        name: regTool.name,
        description: regTool.description,
        parameters,
        replay: resolveToolReplayPolicy(regTool),
        execute: async (params) => {
          const latestSess = core.store.getSession(session.sessionId) ?? session
          const parsed = regTool.inputSchema.parse(params ?? {})
          const execCtx: ToolExecutionContext & { egressBroker?: unknown; role?: string; agentSpecId?: string } = {
            runId: session.runId,
            owner: run.owner,
            sessionId: session.sessionId,
            source: 'agent',
            isAgentTurn: true,
            role: session.role,
            ...(session.agentSpecId ? { agentSpecId: session.agentSpecId } : {}),
            maxSensitivity: latestSess.maxSensitivity,
            taintTags: latestSess.taintTags,
            cwd: latestSess.worktreePath ?? latestSess.cwd,
            policyGate: core.policyGate,
            hookBus: core.hookBus,
            memoryRouter: core.memoryRouter,
            dualBrain: core.dualBrain ?? core.memoryRouter?.dualBrain,
            outboundGate: core.outboundGate,
            skillLoader: core.skillLoader,
            store: core.appStore,
            ...(core.egressBroker !== undefined ? { egressBroker: core.egressBroker } : {}),
            onTaintObserved: (_sens, tags) => {
              if (tags && tags.length > 0) {
                core.store.addSessionTaint(
                  session.sessionId,
                  tags as Parameters<HarnessCoreState['store']['addSessionTaint']>[1],
                  core.nowMs(),
                )
              }
            },
          }
          return regTool.execute(parsed, execCtx)
        },
      })
    }
  }
  const mcpSpecTools =
    core.mcpClientHub && sessionSpec
      ? core.mcpClientHub.toLoopTools(core.mcpClientHub.forAgentSpec(sessionSpec).filter(t => !readOnly || t.readOnly))
      : []
  const combinedByName = new Map<string, HarnessLoopTool>()
  for (const tool of [...baseLoopTools, ...projectedRegistryTools, ...mcpSpecTools]) {
    if (!combinedByName.has(tool.name)) {
      combinedByName.set(tool.name, tool)
    }
  }
  const rawLoopTools = [...combinedByName.values()]
  const allowedToolNames = core.resolveSessionAllowedTools(
    session,
    rawLoopTools.map((t) => t.name),
  )
  const loopTools = rawLoopTools.filter((t) => allowedToolNames.has(t.name))
  return { loopTools, allowedToolNames }
}

export function createBeforeToolCallGuard(opts: {
  core: HarnessCoreState
  mailbox: MailboxRouter
  session: HarnessSession
  run: HarnessRun
  allowedToolNames: ReadonlySet<string>
  onApprovalRequired: () => void
}): (toolName: string, args: unknown) => Promise<{ block?: boolean; reason?: string } | undefined> {
  const { core, mailbox, session, run, allowedToolNames, onApprovalRequired } = opts
  return async (toolName, args) => {
    if (!allowedToolNames.has(toolName) || !core.resolveSessionAllowedTools(session, [toolName]).has(toolName)) {
      return { block: true, reason: `Tool '${toolName}' is not permitted by AgentSpec/parent policy` }
    }
    const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
    if (core.policyGate) {
      const latestSess = core.store.getSession(session.sessionId) ?? session
      const verdict = core.policyGate.evaluateToolCall({
        owner: run.owner,
        tool: toolName,
        args: safeArgs,
        toolKind: inferToolKind(toolName),
        cwd: latestSess.worktreePath ?? latestSess.cwd,
        scopeChain: [
          `agent:${session.agentSpecId ?? session.role}`,
          ...(run.originStream ? [`chat:${run.originStream}`] : []),
          'owner',
        ],
        taintTags: latestSess.taintTags,
      })

      // Fail closed on everything except 'always_allow' or a one-shot owner grant for this exact tool.
      const granted = verdict.decision === 'require_approval'
        && core.store.approvals.consumeGrant(session.sessionId, toolName, core.nowMs())
      if (verdict.decision !== 'always_allow' && !granted) {
        if (verdict.decision === 'require_approval') {
          const evNow = core.nowMs()
          const approvalId = `appr_${randomUUID()}`
          core.store.approvals.create({
            approvalId,
            runId: session.runId,
            sessionId: session.sessionId,
            owner: run.owner,
            toolName,
            args: safeArgs,
            reason: verdict.reason,
            source: 'loop',
            createdAt: evNow,
          })
          onApprovalRequired()

          core.store.updateSession(
            session.sessionId,
            {
              state: 'blocked',
              hasLiveExec: false,
              blockedReason: 'policy_approval_required',
              summary: `Blocked awaiting approval for ${toolName}: ${verdict.reason}`.slice(0, 400),
            },
            evNow,
          )

          core.emitAndRecordEvent({
            runId: session.runId,
            sessionId: session.sessionId,
            kind: 'approval.required',
            taintTags: latestSess.taintTags,
            payload: {
              approvalId,
              toolName,
              args: safeArgs,
              reason: verdict.reason,
              blockedReason: 'policy_approval_required',
            },
            nowMs: evNow,
            canonicalSse: {
              event: 'session.state',
              payload: {
                state: 'blocked',
                blockedReason: 'policy_approval_required',
                approvalId,
                toolName,
              },
            },
          })

          if (latestSess.parentSessionId) {
            mailbox.enqueueWakeup({
              targetSessionId: latestSess.parentSessionId,
              sourceSessionId: session.sessionId,
              priority: 10,
              kind: 'approval_required',
              payload: {
                approvalId,
                sessionId: session.sessionId,
                toolName,
                reason: verdict.reason,
              },
              dedupeKey: `approval:${approvalId}`,
            })
          }

          return { block: true, reason: `policy_approval_required: ${verdict.reason}` }
        } else {
          return { block: true, reason: verdict.reason }
        }
      }
    }

    if (core.hookBus) {
      const latestSess = core.store.getSession(session.sessionId) ?? session
      const hookRes = await core.hookBus.emitBeforeToolCall({
        toolName,
        args: safeArgs,
        owner: run.owner,
        sessionId: session.sessionId,
        runId: run.runId,
        cwd: latestSess.worktreePath ?? latestSess.cwd,
        source: 'agent',
        role: session.role,
        ...(session.agentSpecId ? { agentSpecId: session.agentSpecId } : {}),
      })
      if (hookRes.blocked) {
        return { block: true, reason: hookRes.reason }
      }
    }
    return undefined
  }
}

export function emitTrajectoryLearningSignal(
  core: HarnessCoreState,
  input: {
    session: HarnessSession
    run: HarnessRun
    spec: AgentSpec | null
    goal: string
    summaryText: string
    steps: readonly string[]
    toolsUsed: readonly string[]
    stepCount: number
    failedByTool: Map<string, string>
    failedCallsAndFixes: Array<{ tool?: string; error?: string; fix?: string }>
    outcome: 'success' | 'failed' | 'stopped'
    /** Verdict over the host-observed evidence of this turn; only `verified` may teach. */
    verdict?: string
    /** The host's own check of this work, when one ran. Without it a workflow is never published as a skill. */
    hostCheck?: { command: string, exitCode: number }
  },
): void {
  // Do not export an isolated worker's private input or findings to the shared work brain.
  if (input.spec?.memoryScope === 'none') return
  for (const [tool, err] of input.failedByTool.entries()) {
    input.failedCallsAndFixes.push({ tool, error: err })
  }
  input.failedByTool.clear()
  const patternSlug = normalizeTrajectoryPatternSlug({
    taskCategory: input.spec?.specId ?? input.session.role,
    goal: input.goal,
    summary: input.summaryText,
    steps: [...input.steps],
    toolsUsed: [...input.toolsUsed],
  })
  emitLearningSignal(core, {
    kind: 'harness_trajectory',
    owner: input.run.owner,
    brain: 'work',
    sessionId: input.session.sessionId,
    runId: input.session.runId,
    payload: {
      sessionId: input.session.sessionId,
      runId: input.session.runId,
      ...(input.session.agentSpecId ? { agentSpecId: input.session.agentSpecId } : {}),
      role: input.session.role,
      runtimeId: input.session.runtimeId,
      patternSlug,
      patternSource: 'goal_words',
      goal: input.goal.slice(0, 300),
      stepCount: input.stepCount,
      steps: [...input.steps],
      toolsUsed: [...new Set(input.toolsUsed)],
      ...(input.failedCallsAndFixes.length > 0 ? { failedCallsAndFixes: input.failedCallsAndFixes } : {}),
      outcome: input.outcome,
      completed: input.outcome === 'success',
      ...(input.verdict ? { verdict: input.verdict } : {}),
      ...(input.hostCheck ? { verifierReceipt: { ...input.hostCheck, passed: input.hostCheck.exitCode === 0, verifierId: 'host_check' } } : {}),
      summary: input.summaryText.slice(0, 400),
    },
  })
}

/** Persist the failed turn and its parent's notification at the same commit boundary. */
export function recordRunningSessionFailure(core: HarnessCoreState, mailbox: MailboxRouter, sessionId: string, reason: string): void {
  if (core.closed) return
  try {
    const at = core.nowMs()
    const session = core.store.getSession(sessionId)
    if (session?.state !== 'running') return
    const blockedReason = reason.slice(0, 400)
    core.store.runInTransaction(() => {
      core.store.updateSession(sessionId, { state: 'blocked', hasLiveExec: false, abortIntent: null, blockedReason }, at)
      if (session.parentSessionId) {
        mailbox.enqueueWakeup({
          targetSessionId: session.parentSessionId, sourceSessionId: sessionId, kind: 'child_blocked', priority: 8,
          payload: { childSessionId: sessionId, blockedReason },
        })
      }
    })
    core.emitAndRecordEvent({
      runId: session.runId, sessionId, kind: 'runtime.failed', taintTags: session.taintTags,
      payload: { blockedReason }, nowMs: at, canonicalSse: { event: 'session.state', payload: { state: 'blocked', blockedReason } },
    })
  } catch (err) {
    if (!isClosedSqliteError(err)) throw err
  }
}
