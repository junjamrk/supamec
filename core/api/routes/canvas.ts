import { dispatchTasks } from '../../perception/clues/task-dispatch.ts'
import { extendedCanvasAction, taskCanvas } from '../../perception/clues/task-canvas.ts'
import { CanvasConflict, TaskLines } from '../../storage/task-lines.ts'
import { ApiError, readJson, resolveRequestProvenance, type ApiRouteContext } from '../context.ts'
import { reply } from '../contract.ts'
import { arrangeTaskCanvas, dispatchTaskCanvas, getTaskCanvas, updateTaskCanvas } from './canvas.contract.ts'

export async function handleCanvas({ req, res, path, deps, auth, owner, now }: ApiRouteContext) {
  if (!auth.isOwnerToken || resolveRequestProvenance(req, auth).untrusted) throw new ApiError(403, '仅限本人操作')
  if (!deps.ledger) throw new ApiError(503, '账本暂不可用')
  if (path.length === 3 && req.method === 'GET') {
    reply(res, getTaskCanvas, await taskCanvas(deps.store, deps.ledger, owner, now))
  } else if (path.length === 4 && path[3] === 'dispatch' && req.method === 'POST') {
    const input = dispatchTaskCanvas.spec.body.safeParse(await readJson(req))
    if (!input.success) throw new ApiError(400, '派工选择无效')
    if (!deps.harness) throw new ApiError(503, '派工暂不可用')
    const ledger = deps.ledger
    try {
      reply(res, dispatchTaskCanvas, await dispatchTasks(deps.store, deps.harness, owner, input.data, now,
        () => taskCanvas(deps.store, ledger, owner, now)))
    } catch (error) {
      if (error instanceof CanvasConflict) throw new ApiError(error.status, error.message)
      throw error
    }
  } else if (path.length === 4 && path[3] === 'positions' && req.method === 'PUT') {
    const input = arrangeTaskCanvas.spec.body.safeParse(await readJson(req))
    if (!input.success) throw new ApiError(400, '卡片位置无效')
    const lines = new TaskLines(deps.store.rawDb, owner)
    deps.store.transaction(() => { lines.arrange(input.data) })
    reply(res, arrangeTaskCanvas, { positions: lines.positions() })
  } else if (path.length === 4 && path[3] === 'actions' && req.method === 'POST') {
    const input = extendedCanvasAction.safeParse(await readJson(req))
    if (!input.success) throw new ApiError(400, '画布操作无效')
    try {
      reply(res, updateTaskCanvas, await taskCanvas(deps.store, deps.ledger, owner, now, input.data))
    } catch (error) {
      if (error instanceof CanvasConflict) throw new ApiError(error.status, error.message)
      throw error
    }
  } else throw new ApiError(405, '不支持此画布操作')
  return true
}
