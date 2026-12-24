import { createHash, randomUUID } from 'node:crypto'
import type { WakeupQueueItem } from '../harness/store.ts'
import type { ChatModelPort } from '../ports.ts'
import {
  buildChiefInstructions,
  buildToolFreeSynthesisMessages,
  ContextAssembler,
  createSanitizedChunkForwarder,
  DEFAULT_CHIEF_MEMORY_TOKEN_BUDGET,
  stripLeakedToolCallXml,
  wrapUntrustedData,
} from './context-assembler.ts'
import { ChiefSpecError } from './dispatch.ts'
import { mainQuestion, postChildResults } from './main-conversation.ts'
import { IntentRouter } from './intent-router.ts'
import type {
  ActiveSessionEntry,
  ChiefAgentOptions,
  ChiefAnswerValidation,
  ChiefAskInput,
  ChiefAskResult,
  ChiefLimits,
  ChiefMeterSnapshot,
  ChiefReadonlyHelperRunner,
  ChiefStreamChunk,
  ChiefSwarmSubtask,
  ChiefToolTrace,
  ChiefVerificationBadge,
  PostTurnEvolutionPayload,
} from './stage-types.ts'
import { AdaptivePlanStage } from './stages/adaptive-plan.ts'
import { LoopExecutionStage } from './stages/loop-execution.ts'
import { TurnContextStage } from './stages/turn-context.ts'
import { VerifyAndLearnStage } from './stages/verify-and-learn.ts'
import {
  createChiefTools,
  isLocalActionGroundedTurn,
  toModelToolSpecs,
  type ChiefToolContext,
  type McpShapeTool,
} from './tools.ts'

export {
  buildChiefInstructions,
  DEFAULT_CHIEF_MEMORY_TOKEN_BUDGET,
  isLocalActionGroundedTurn,
  type ChiefAgentOptions,
  type ChiefAnswerValidation,
  type ChiefAskInput,
  type ChiefAskResult,
  type ChiefLimits,
  type ChiefMeterSnapshot,
  type ChiefReadonlyHelperRunner,
  type ChiefStreamChunk,
  type ChiefSwarmSubtask,
  type ChiefToolTrace,
  type ChiefVerificationBadge,
  type PostTurnEvolutionPayload,
}

export class ChiefAgent {
  readonly bootEpoch: string
  private readonly model: ChatModelPort
  private readonly tools: readonly McpShapeTool[]
  private readonly toolSpecs: ReturnType<typeof toModelToolSpecs>
  private readonly now: () => number
  private readonly options: ChiefAgentOptions
  private readonly turnContextStage: TurnContextStage
  private readonly adaptivePlanStage = new AdaptivePlanStage()
  private readonly loopExecutionStage = new LoopExecutionStage()
  private readonly verifyAndLearnStage = new VerifyAndLearnStage()
  private readonly inflightRequests = new Map<string, { question?: string; result: Promise<ChiefAskResult> }>()
  private readonly activeConversations = new Set<string>()
  private readonly activeSessions = new Map<string, ActiveSessionEntry>()
  private readonly sessionContextCache = new Map<string, Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>>()

  constructor(
    model: ChatModelPort,
    tools: readonly McpShapeTool[] = createChiefTools(),
    now: () => number = () => Date.now(),
    bootEpoch?: string,
    options: ChiefAgentOptions = {},
  ) {
    this.model = model
    this.tools = tools
    this.toolSpecs = toModelToolSpecs(this.tools)
    this.now = now
    this.bootEpoch = bootEpoch ?? `chief_boot_${randomUUID()}`
    this.options = options
    this.turnContextStage = new TurnContextStage(new ContextAssembler(), new IntentRouter())
  }

  async steerSession(
    sessionId: string,
    message: string,
    action: 'steer' | 'conclude_now' | 'rethink' | 'interrupt' = 'steer',
  ): Promise<void> {
    const active = this.activeSessions.get(sessionId)
    if (!active) throw new Error(`No active Chief session '${sessionId}'`)
    await active.harness.steerSession(sessionId, message, action)
  }

  async interruptSession(sessionId: string, reason = 'Interrupted by owner'): Promise<void> {
    const active = this.activeSessions.get(sessionId)
    if (!active) return
    active.aborted = true
    await active.harness.interruptSession(sessionId, reason)
  }

  async abortSession(sessionId: string, reason = 'Cancelled on disconnect'): Promise<void> {
    const active = this.activeSessions.get(sessionId)
    if (!active) return
    active.aborted = true
    active.loop?.abort()
    await active.harness.interruptSession(sessionId, reason).catch(() => {})
  }

  async continueFromWakeup(
    sessionId: string,
    wakeups: readonly WakeupQueueItem[],
    overrideCtx?: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>,
  ): Promise<void> {
    if (wakeups.length === 0) return
    const ctx = overrideCtx
      ?? this.sessionContextCache.get(sessionId)
      ?? this.options.resolveWakeupContext?.(sessionId)
      ?? this.options.defaultContext
    if (!ctx) throw new Error('Wakeup context unavailable')
    const durableSession = ctx.store.harness.getSession(sessionId)
    if (!durableSession || durableSession.state === 'stopped' || ctx.store.harness.getRun(durableSession.runId)?.owner !== ctx.owner) throw new Error('Wakeup session unavailable')
    const batch = createHash('sha256').update(JSON.stringify(wakeups.map(w => w.id).sort())).digest('hex')
    const notify = ctx.onProactiveTurn ?? this.options.onProactiveTurn
    if (ctx.store.context.services.connections?.allowsUnattended(durableSession.runtimeId) === false) {
      const answer = postChildResults(ctx.store.harness, ctx.owner, durableSession, wakeups, `wakeup_${batch}`, this.now())
      if (answer) notify?.({ sessionId, runId: durableSession.runId, owner: ctx.owner, answer, wakeups: wakeups.length })
      return
    }
    const wakeupLines = wakeups.map(
      (w, idx) => `${idx + 1}. [${w.kind}${w.sourceSessionId ? ` from ${w.sourceSessionId}` : ''}] ${JSON.stringify(w.payload ?? {}).slice(0, 400)}`,
    )
    const prompt = ['后台协作子任务触发了唤醒事件（Wakeup），请结合会话上下文继续处理并给出简要汇报：', wrapUntrustedData(wakeupLines.join('\n'), {
      nonce: ctx.store.harness.contextNonce(sessionId), source: 'wakeup',
    }).wrapped].join('\n')
    const summarizingWakeup = wakeups.every(w => w.kind === 'child_completed' || w.kind === 'child_blocked' || w.kind === 'child_quiet')
    const result = await this.ask({ question: prompt, sessionId, requestId: `wakeup_${batch}`, runId: durableSession.runId, limits: { maxTurns: 6 } }, { ...ctx, summarizingWakeup })
    if (!result.deduplicated) notify?.({ sessionId, runId: result.runId ?? durableSession.runId, owner: ctx.owner, answer: result.answer, wakeups: wakeups.length })
  }

  async ask(input: ChiefAskInput, baseCtx: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>): Promise<ChiefAskResult> {
    if (this.options.configuredOwner && this.options.configuredOwner !== baseCtx.owner) {
      throw new ChiefSpecError(404, 'Chief unavailable')
    }
    const requestId = input.requestId?.trim() || undefined
    if (input.mainConversation && !requestId) throw new ChiefSpecError(400, 'Main conversation requires a request ID')
    if (requestId) {
      const inflightKey = `${baseCtx.owner}\0chief_ask\0${requestId}`
      const pending = this.inflightRequests.get(inflightKey)
      const question = mainQuestion(input, baseCtx.summarizingWakeup) ?? undefined
      if (pending) {
        if (question !== pending.question) throw new ChiefSpecError(409, 'Chief request ID already used')
        return { ...(await pending.result), requestId, deduplicated: true }
      }
      if (question !== undefined) {
        if (this.activeConversations.has(baseCtx.owner)) throw new ChiefSpecError(409, 'Chief is still answering')
        this.activeConversations.add(baseCtx.owner)
      }
      const result = this.executeAsk(input, baseCtx, requestId)
      this.inflightRequests.set(inflightKey, { question, result })
      try {
        return await result
      } finally {
        this.inflightRequests.delete(inflightKey)
        if (question !== undefined) this.activeConversations.delete(baseCtx.owner)
      }
    }
    return this.executeAsk(input, baseCtx, undefined)
  }

  async *askStream(
    input: Omit<ChiefAskInput, 'onChunk'>,
    baseCtx: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>,
  ): AsyncIterable<ChiefStreamChunk> {
    const queue: ChiefStreamChunk[] = []
    let notify: (() => void) | null = null
    let finished = false
    let failure: unknown
    const wakeUp = () => {
      const w = notify
      notify = null
      w?.()
    }
    const push = (chunk: ChiefStreamChunk) => {
      queue.push(chunk)
      wakeUp()
    }
    const donePromise = this.ask({ ...input, onChunk: push }, baseCtx).then(
      result => {
        // A replayed main-conversation request streams no chunks; its stored answer still ends the stream.
        if (input.mainConversation && result.deduplicated) push({ type: 'done', result })
        finished = true
        wakeUp()
      },
      err => { failure = err; finished = true; wakeUp() },
    )
    while (!finished || queue.length > 0) {
      if (queue.length > 0) {
        yield queue.shift()!
        continue
      }
      await new Promise<void>(resolve => { notify = resolve })
    }
    await donePromise
    if (failure !== undefined) throw failure
  }

  private async executeAsk(
    input: ChiefAskInput,
    baseCtx: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>,
    requestId: string | undefined,
  ): Promise<ChiefAskResult> {
    // Stage 1: TurnContextStage (idempotency, taint merging, MemoryRouter fast_path, IntentRouter)
    const stage1 = await this.turnContextStage.execute({
      input,
      baseCtx,
      requestId,
      bootEpoch: this.bootEpoch,
      model: this.model,
      configuredOwner: this.options.configuredOwner,
      modelRouter: this.options.modelRouter,
      baseTools: this.tools,
      baseToolSpecs: this.toolSpecs,
      now: this.now,
      policyGate: this.options.policyGate,
      hookBus: this.options.hookBus,
      toolRegistry: this.options.toolRegistry,
      workspaceSensor: this.options.workspaceSensor,
      triageModel: this.options.triageModel,
      harness: this.options.harness,
    })
    if ('earlyResult' in stage1) return stage1.earlyResult
    const turn = stage1.state

    if (this.sessionContextCache.size >= 200) {
      const oldest = this.sessionContextCache.keys().next().value
      if (oldest !== undefined) this.sessionContextCache.delete(oldest)
    }
    this.sessionContextCache.set(turn.sessionId, baseCtx)

    try {
      // Stage 2: AdaptivePlanStage (DAG task_generate -> task_verify lock or seatbelt_ro readonly plan)
      const plan = this.adaptivePlanStage.execute({
        turn,
        precreateDag: input.precreateDag === true || input.enforceIndependentVerification === true,
      })

      const sanitizedInput = input.onChunk
        ? { ...input, onChunk: createSanitizedChunkForwarder(input.onChunk) }
        : input

      // Stage 3: LoopExecutionStage (fast_path + 1-wave escalation + 75% slow-tail abort / DAG)
      const exec = await this.loopExecutionStage.execute({
        input: sanitizedInput,
        turn,
        plan,
        now: this.now,
        activeSessions: this.activeSessions,
      })

      const stripped = stripLeakedToolCallXml(exec.loopRes.text)
      if (stripped.strippedCount > 0) {
        exec.loopRes.text = stripped.cleaned
        if (
          !exec.loopRes.text
          && turn.dispatch.kind === 'model'
          && !exec.aborted
          && !exec.approvalBlockedReason
          && exec.loopRes.stoppedReason === 'completed'
        ) {
          const remainingMs = turn.timeoutMs - Math.max(0, this.now() - turn.startedAt)
          if (exec.loopRes.turns >= turn.maxTurns) exec.loopRes.stoppedReason = 'max_turns'
          else if (remainingMs <= 0) exec.loopRes.stoppedReason = 'timeout'
          else {
            try {
              const synthMessages = buildToolFreeSynthesisMessages(
                turn.durableStore.loadTranscript(turn.sessionId, turn.modelContext.scope),
                turn.question,
              )
              const synthSensitivity = turn.resolvedCtx.maxSensitivity === 'normal'
                ? 'normal'
                : (turn.getTurnSensitivity() === 'l4' ? 'l4' : (input.sensitivity ?? 'normal'))
              const synthResp = await turn.dispatch.port.turn({
                instructions: turn.instructions,
                messages: synthMessages,
                tools: [],
                sensitivity: synthSensitivity,
                model: turn.effectiveModel,
                timeoutMs: remainingMs,
              })
              exec.loopRes.turns++
              exec.usage.inputTokens += synthResp.usage.inputTokens
              exec.usage.cachedInputTokens += synthResp.usage.cachedInputTokens
              exec.usage.outputTokens += synthResp.usage.outputTokens
              exec.usage.totalTokens += synthResp.usage.totalTokens
              if (exec.usage.totalTokens >= turn.maxTotalTokens) exec.loopRes.stoppedReason = 'budget_exceeded'
              if (this.now() - turn.startedAt >= turn.timeoutMs) exec.loopRes.stoppedReason = 'timeout'
              const synthClean = stripLeakedToolCallXml(synthResp.text).cleaned
              exec.loopRes.text = synthClean || (turn.draftKeys.length > 0 ? '草稿已生成，等待你确认后才会发送。' : '')
            } catch {
              if (turn.draftKeys.length > 0) {
                exec.loopRes.text = '草稿已生成，等待你确认后才会发送。'
              }
            }
          }
        }
      }

      // Stage 4: VerifyAndLearnStage (Verdict, Verifier receipt freeze fallback, checkpoint, 0ms setImmediate evolution)
      return await this.verifyAndLearnStage.execute({
        input: sanitizedInput,
        turn,
        exec,
        now: this.now,
        onLearningSignal: this.options.onLearningSignal,
        onAsyncEvolutionDispatch: this.options.onAsyncEvolutionDispatch,
      })
    } catch (error) {
      if (!this.activeSessions.has(turn.sessionId) && turn.durableStore.getSession(turn.sessionId)?.state === 'running') {
        turn.durableStore.updateSession(turn.sessionId, { state: 'waiting', hasLiveExec: false }, this.now())
      }
      if (requestId) {
        turn.durableStore.upsertDurableRequest({
          owner: baseCtx.owner,
          scope: 'chief_ask',
          requestId,
          status: 'failed',
          bootEpoch: this.bootEpoch,
          sessionId: turn.sessionId,
          errorMessage: error instanceof Error ? error.message : String(error),
          nowMs: this.now(),
        })
      }
      throw error
    }
  }
}
