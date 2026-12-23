import { z } from 'zod'
import type { Store } from '../../storage/store.ts'
import type { HarnessEngine } from '../../harness/engine.ts'
import { CanvasConflict, fingerprint, lineSchema, TaskLines } from '../../storage/task-lines.ts'
import { detectCommitmentCues, hasSensitiveText } from '../../outbound/intent-policy.ts'
import type { taskCanvas } from './task-canvas.ts'

const id = lineSchema.shape.from
export const dispatchRequest = z.object({
  requestId: z.string().uuid(), baseVersion: id, cards: z.array(id).min(1).max(100),
  assistantId: z.string().trim().min(1).max(256), acknowledgedRedLines: z.boolean().optional(),
}).strict()
export const dispatchReceipt = z.object({
  runId: z.string(), tasks: z.array(z.object({ card: id, taskId: z.string(), sessionId: z.string() })),
})
type Request = z.infer<typeof dispatchRequest>
type Board = Awaited<ReturnType<typeof taskCanvas>>

/** 先后线只排序，不占用等待名额。组外只要求明确的前件已办结。 */
function plan(board: Board, request: Request, taskId: (card: string) => string) {
  const remaining = new Set(request.cards)
  if (remaining.size !== request.cards.length) throw new CanvasConflict(400, '一张卡只能派一次')
  const visible = new Map(board.cards.map(card => [card.id, card]))
  const tasks = []
  for (const id of remaining) {
    const card = visible.get(id)
    if (!card) throw new CanvasConflict(404, '未找到卡片')
    if (card.readiness === 'done' || card.readiness === 'paused') throw new CanvasConflict(409, '只能派发未完成的任务')
    if (board.needsOwner.includes(id)) throw new CanvasConflict(409, '请先处理冲突或待审核的回复')
    if (card.unverifiedWait || card.waitingFor.some(parent => !remaining.has(parent)))
      throw new CanvasConflict(409, '还有组外前件未办完')
    if (!request.acknowledgedRedLines && (hasSensitiveText(card.title) || detectCommitmentCues(card.title).length))
      throw new CanvasConflict(409, '这组任务涉及敏感内容、金额或承诺，请本人先核对')
  }
  while (remaining.size) {
    const id = [...remaining].find(card => !board.lines.some(line =>
      line.kind !== 'conflict' && line.to === card && remaining.has(line.from)))
    if (!id) throw new CanvasConflict(409, '任务先后关系成环，请先改线')
    const card = visible.get(id)!
    tasks.push({
      taskId: taskId(id), title: card.title,
      description: '卡片标题仅供参考，请只读整理要点给本人。不对外联系、不操作账号、不代签或代付。',
      dependsOn: card.waitingFor.map(taskId),
    })
    remaining.delete(id)
  }
  return tasks
}

export async function dispatchTasks(store: Store, harness: HarnessEngine, owner: string, request: Request,
  now: Date, canvas: () => Promise<Board>) {
  const registry = new TaskLines(store.rawDb, owner)
  const { requestId, assistantId, cards } = request
  const identity = fingerprint([owner, requestId])
  const runId = 'run_' + identity
  const key = 'canvas-' + identity
  const taskId = (id: string) => 'task_' + fingerprint([identity, id])
  const byId = new Map(cards.map(id => [taskId(id), id]))
  const receipt = (tasks: string[], sessions: string[]) => {
    if (sessions.length !== cards.length || tasks.length !== cards.length ||
        !tasks.every(id => byId.has(id))) throw new CanvasConflict(409, '任务尚未全部派出，请查原运行')
    return { runId, tasks: tasks.map((id, i) => ({ taskId: id, card: byId.get(id)!, sessionId: sessions[i]! })) }
  }
  const prior = () => {
    if (!registry.replay(requestId, request)) return
    const saved = harness.store.getDurableRequest(owner, 'harness_spawn', key)
    if (saved?.runId === runId && saved.status === 'completed' && saved.responseJson) {
      const result = z.object({ taskIds: z.array(z.string()), sessionIds: z.array(z.string()) }).parse(JSON.parse(saved.responseJson))
      return receipt(result.taskIds, result.sessionIds)
    }
    if (saved?.status === 'failed' && harness.store.listTasks(runId).length)
      throw new CanvasConflict(409, '已有部分任务派出，请查原运行')
  }
  const done = prior()
  if (done) return done
  const board = await canvas()
  const replay = prior()
  if (replay) return replay
  if (board.version !== request.baseVersion) throw new CanvasConflict(409, '画布已更新')
  const assistant = harness.store.getAgentSpec(assistantId)
  if (!assistant?.enabled || assistant.owner !== owner) throw new CanvasConflict(404, '助手不存在或已停用')
  if (!harness.canLaunchRuntime(assistant.runtimeId)) throw new CanvasConflict(409, '助手的程序暂不可用')
  const tasks = plan(board, request, taskId)
  if (!registry.replay(requestId, request)) registry.record(requestId, request, now.getTime())
  const run = harness.store.getRun(runId)
  if (run && (run.owner !== owner || run.originRef !== key)) throw new CanvasConflict(409, '运行归属不匹配')
  if (!run) harness.startRun({ runId, owner, title: '画布派工', goal: '按卡片顺序整理工作材料', originRef: key })
  const created = await harness.spawn({
    runId, requestId: key, mode: 'tasks', source: 'owner_ui', agentSpecId: assistantId, tasks,
    readOnly: true, toolsDeny: ['*'], autonomy: 'observe', postResultToBoard: true, autoStart: true,
  })
  return receipt(created.tasks.map(task => task.taskId), created.sessions.map(session => session.sessionId))
}
