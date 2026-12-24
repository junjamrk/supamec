import { z } from 'zod'
import { READONLY_WORKER_TOOLS_DENY } from '../../chief/tools/harness-tools.ts'
import type { MatterLedgerPort } from '../../contracts/plan-to-nine.ts'
import type { HarnessEngine } from '../../harness/engine.ts'
import { isWritableWorkspacePermission } from '../../harness/helper-spec.ts'
import type { Store } from '../../storage/store.ts'
import { CanvasConflict, fingerprint, lineSchema, TaskLines } from '../../storage/task-lines.ts'
import { detectCommitmentCues, hasSensitiveText } from '../../outbound/intent-policy.ts'
import type { taskCanvas } from './task-canvas.ts'

const id = lineSchema.shape.from
const cardIdSchema = z.union([id, z.string().regex(/^mat_[\w:-]{1,120}$/u)])
export const dispatchRequest = z.object({
  requestId: z.string().uuid(),
  baseVersion: id,
  cards: z.array(cardIdSchema).min(1).max(100).optional(),
  clueFrameId: z.string().trim().min(1).max(160).optional(),
  frameId: z.string().trim().min(1).max(160).optional(),
  assistantId: z.string().trim().min(1).max(256),
  acknowledgedRedLines: z.boolean().optional(),
}).strict().refine(r => Boolean((r.cards && r.cards.length > 0) || r.clueFrameId || r.frameId), {
  message: 'Either cards, clueFrameId, or frameId must be provided',
})
export const dispatchReceipt = z.object({
  runId: z.string(), tasks: z.array(z.object({ card: cardIdSchema, taskId: z.string(), sessionId: z.string() })),
})
type Request = z.infer<typeof dispatchRequest>
type Board = Awaited<ReturnType<typeof taskCanvas>>

function resolveDispatchedCards(board: Board, request: Request, matterLedger?: MatterLedgerPort, owner?: string): string[] {
  if (request.cards && request.cards.length > 0) return [...request.cards]
  const targetFrameId = request.clueFrameId ?? request.frameId
  if (targetFrameId) {
    const visibleById = new Set(board.cards.map(c => c.id))
    const ledgerMatters = matterLedger && owner
      ? matterLedger.listMatters(owner, { clueFrameId: targetFrameId }).map(m => m.matterId).filter(mid => visibleById.has(mid))
      : []
    const matched = ledgerMatters.length > 0
      ? ledgerMatters
      : board.cards
          .filter((c) => {
            const fc = c as { frameId?: string | null; clueFrameId?: string | null; frame?: string | null }
            return fc.frameId === targetFrameId
              || fc.clueFrameId === targetFrameId
              || fc.frame === targetFrameId
          })
          .map(c => c.id)
    const actionable = matched.filter((cid) => {
      const card = board.cards.find(c => c.id === cid)
      return card && card.readiness !== 'done' && card.readiness !== 'paused'
    })
    if (actionable.length === 0) throw new CanvasConflict(404, '未找到该线索框内可派发的卡片')
    return actionable
  }
  throw new CanvasConflict(400, '未指定待派发卡片')
}

/**
 * G1 Single Dynamic Harness Scheduler:
 * Every dispatched card or clue frame becomes a real `Harness` DAG task inheriting BOTH `wait` lines
 * AND in-batch `order` lines as `dependsOn` edges. When an upstream task succeeds and passes `HOST_FACTS`,
 * `TaskDagScheduler` automatically unlocks and launches ready downstream tasks.
 */
function plan(
  board: Board,
  selectedCards: readonly string[],
  request: Request,
  isReadOnlyAssistant: boolean,
  taskId: (card: string) => string,
) {
  const selectedSet = new Set(selectedCards)
  const remaining = new Set(selectedCards)
  if (remaining.size !== selectedCards.length) throw new CanvasConflict(400, '一张卡只能派一次')
  const visible = new Map(board.cards.map(card => [card.id, card]))
  const tasks = []
  for (const cardId of remaining) {
    const card = visible.get(cardId)
    if (!card) throw new CanvasConflict(404, '未找到卡片')
    if (card.readiness === 'done' || card.readiness === 'paused') throw new CanvasConflict(409, '只能派发未完成的任务')
    if (board.needsOwner.includes(cardId)) throw new CanvasConflict(409, '请先处理冲突或待审核的回复')
    if (card.unverifiedWait || card.waitingFor.some(parent => !remaining.has(parent)))
      throw new CanvasConflict(409, '还有组外前件未办完')
    if (!request.acknowledgedRedLines && (hasSensitiveText(card.title) || detectCommitmentCues(card.title).length))
      throw new CanvasConflict(409, '这组任务涉及敏感内容、金额或承诺，请本人先核对')
  }
  while (remaining.size) {
    const nextCardId = [...remaining].find(card => !board.lines.some(line =>
      line.kind !== 'conflict' && line.to === card && remaining.has(line.from)))
    if (!nextCardId) throw new CanvasConflict(409, '任务先后关系成环，请先改线')
    const card = visible.get(nextCardId)!
    const orderPredecessors = board.lines
      .filter(line => line.kind === 'order' && line.to === nextCardId && selectedSet.has(line.from))
      .map(line => line.from)
    const combinedDeps = [...new Set([...card.waitingFor, ...orderPredecessors])]
    tasks.push({
      taskId: taskId(nextCardId),
      title: card.title,
      description: isReadOnlyAssistant
        ? '卡片标题仅供参考，请只读整理要点给本人。不对外联系、不操作账号、不代签或代付。'
        : '按助手已授权的工作树与工具边界完成该事项并产出可核验结果；不直接对外发信、不代签或代付。',
      dependsOn: combinedDeps.map(taskId),
    })
    remaining.delete(nextCardId)
  }
  return tasks
}

export async function dispatchTasks(store: Store, harness: HarnessEngine, owner: string, request: Request,
  now: Date, canvas: () => Promise<Board>) {
  const registry = new TaskLines(store.rawDb, owner)
  const { requestId, assistantId } = request
  const identity = fingerprint([owner, requestId])
  const runId = 'run_' + identity
  const key = 'canvas-' + identity
  const taskId = (cardId: string) => 'task_' + fingerprint([identity, cardId])
  const svcs = store.context.services as {
    matterLedger?: MatterLedgerPort
    inboxSourceRuntime?: { matterLedger?: MatterLedgerPort }
  }
  const matterLedger = svcs.matterLedger ?? svcs.inboxSourceRuntime?.matterLedger

  const parseReplayReceipt = (rawJson: string, fallbackCards?: readonly string[]) => {
    const parsed = z.object({
      cardIds: z.array(z.string()).optional(),
      taskIds: z.array(z.string()),
      sessionIds: z.array(z.string()),
    }).parse(JSON.parse(rawJson))
    const resolvedCards = parsed.cardIds && parsed.cardIds.length > 0 ? parsed.cardIds : fallbackCards
    if (!resolvedCards || parsed.sessionIds.length !== resolvedCards.length || parsed.taskIds.length !== resolvedCards.length) {
      throw new CanvasConflict(409, '任务尚未全部派出，请查原运行')
    }
    const replayById = new Map(resolvedCards.map(cid => [taskId(cid), cid]))
    if (
      !parsed.taskIds.every(tid => replayById.has(tid) && Boolean(harness.store.getTask(tid)))
      || !parsed.sessionIds.every(sid => Boolean(harness.store.getSession(sid)))
    ) {
      throw new CanvasConflict(409, '任务尚未全部派出，请查原运行')
    }
    return {
      runId,
      tasks: parsed.taskIds.map((tid, i) => ({
        taskId: tid,
        card: replayById.get(tid)!,
        sessionId: parsed.sessionIds[i]!,
      })),
    }
  }
  const prior = (fallbackCards?: readonly string[]) => {
    if (!registry.replay(requestId, request)) return
    const saved = harness.store.getDurableRequest(owner, 'harness_spawn', key)
    if (saved?.runId === runId && saved.status === 'completed' && saved.responseJson) {
      return parseReplayReceipt(saved.responseJson, fallbackCards ?? request.cards)
    }
    if (saved?.status === 'failed' && harness.store.listTasks(runId).length)
      throw new CanvasConflict(409, '已有部分任务派出，请查原运行')
  }
  const doneBeforeBoard = prior()
  if (doneBeforeBoard) return doneBeforeBoard

  const board = await canvas()
  const doneAfterBoard = prior()
  if (doneAfterBoard) return doneAfterBoard

  const cards = resolveDispatchedCards(board, request, matterLedger, owner)
  const byId = new Map(cards.map(cardId => [taskId(cardId), cardId]))
  const receipt = (tasks: string[], sessions: string[]) => {
    if (sessions.length !== cards.length || tasks.length !== cards.length ||
        !tasks.every(tid => byId.has(tid))) throw new CanvasConflict(409, '任务尚未全部派出，请查原运行')
    return { runId, tasks: tasks.map((tid, i) => ({ taskId: tid, card: byId.get(tid)!, sessionId: sessions[i]! })) }
  }
  const replay = prior(cards)
  if (replay) return replay
  if (board.version !== request.baseVersion) throw new CanvasConflict(409, '画布已更新')
  const assistant = harness.store.getAgentSpec(assistantId)
  if (!assistant?.enabled || assistant.owner !== owner) throw new CanvasConflict(404, '助手不存在或已停用')
  if (!harness.canLaunchRuntime(assistant.runtimeId)) throw new CanvasConflict(409, '助手的程序暂不可用')

  const isWritableAssistant = assistant.workspacePermission !== 'read_only'
    && (assistant.sandboxTier === 'seatbelt_rw' || isWritableWorkspacePermission(assistant.workspacePermission))
  const isReadOnlyAssistant = !isWritableAssistant && (assistant.sandboxTier === 'seatbelt_ro' || assistant.workspacePermission === 'read_only')
  const effectiveSandboxTier = isWritableAssistant && assistant.sandboxTier === 'seatbelt_ro' ? 'seatbelt_rw' : assistant.sandboxTier
  const effectiveToolsDeny = isReadOnlyAssistant
    ? [...new Set([...(assistant.toolsDeny ?? []), ...READONLY_WORKER_TOOLS_DENY])]
    : (assistant.toolsDeny ?? undefined)
  const effectiveWorkspaceMode = !isReadOnlyAssistant && assistant.workspaceMode !== 'worktree'
    ? 'worktree'
    : assistant.workspaceMode

  const tasks = plan(board, cards, request, isReadOnlyAssistant, taskId)
  if (!registry.replay(requestId, request)) registry.record(requestId, request, now.getTime())
  const run = harness.store.getRun(runId)
  if (run && (run.owner !== owner || run.originRef !== key)) throw new CanvasConflict(409, '运行归属不匹配')
  if (!run) {
    harness.startRun({
      runId,
      owner,
      title: '画布派工',
      goal: '按卡片等待与先后依赖执行任务',
      originRef: key,
      maxChildren: Math.max(16, tasks.length + 4),
    })
  }
  const created = await harness.spawn({
    runId,
    requestId: key,
    mode: 'tasks',
    source: 'owner_ui',
    agentSpecId: assistantId,
    tasks,
    readOnly: isReadOnlyAssistant,
    workspaceMode: effectiveWorkspaceMode,
    sandboxTier: effectiveSandboxTier,
    ...(effectiveToolsDeny ? { toolsDeny: effectiveToolsDeny } : {}),
    autonomy: assistant.autonomy ?? 'observe',
    postResultToBoard: true,
    autoStart: true,
  })
  const createdTaskIds = created.tasks.map(task => task.taskId)
  const createdSessionIds = created.sessions.map(session => session.sessionId)
  harness.store.upsertDurableRequest({
    owner,
    scope: 'harness_spawn',
    requestId: key,
    status: 'completed',
    bootEpoch: harness.bootEpoch,
    runId,
    sessionId: createdSessionIds[0] ?? null,
    responseJson: JSON.stringify({
      cardIds: cards,
      taskIds: createdTaskIds,
      sessionIds: createdSessionIds,
    }),
    nowMs: now.getTime(),
  })
  if (matterLedger) {
    for (const t of created.tasks) {
      const cid = byId.get(t.taskId)
      if (cid) {
        try {
          matterLedger.linkHarnessTask({ owner, matterId: cid, harnessTaskId: t.taskId, nowMs: now.getTime() })
        } catch { /* matter may come from legacy canvas card without matter row */ }
      }
    }
  }
  return receipt(created.tasks.map(task => task.taskId), created.sessions.map(session => session.sessionId))
}
