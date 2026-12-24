import { z } from 'zod'
import { defineRoute } from '../contract.ts'
import { obligationStates } from '../../domain.ts'
import { dispatchRequest, dispatchReceipt } from '../../perception/clues/task-dispatch.ts'
import { canvasAction, canvasLayout, cardPositions, lineSchema } from '../../storage/task-lines.ts'

const card=z.object({
  id:z.string(),title:z.string(),state:z.enum(obligationStates),category:z.string(),
  project:z.string(),source:z.string(),streams:z.array(z.string()),pendingSince:z.string(),dueAt:z.string().optional(),scheduledAt:z.string().optional(),
  person:z.object({ref:z.string(),name:z.string()}).optional(),actionVersion:z.string().optional(),
  progress:z.object({kind:z.enum(['done','progress','rescheduled']),event:z.string(),quote:z.string()}).optional(),
  scheduleChanges:z.array(z.object({from:z.string(),previous:z.string(),current:z.string()})),
  readiness:z.enum(['waiting','ready','paused','done']),waitingFor:z.array(z.string()),unverifiedWait:z.boolean(),
  evidence:z.array(z.object({kind:z.string(),ref:z.string()})),detached:z.boolean(),
  work:z.enum(['running','finished']).optional().describe('What an assistant this was handed to is doing with it.'),
})
export const taskCanvasSchema=z.object({
  version:z.string(),verificationIncomplete:z.boolean(),cards:z.array(card),needsOwner:z.array(z.string()),
  frames:z.array(z.object({id:z.string(),title:z.string(),cards:z.array(z.string())})),
  lines:z.array(lineSchema.extend({origin:z.enum(['agent','owner','reply','overlap','closure']),event:z.string().optional()})),
  positions:cardPositions,
})
export const dispatchTaskCanvas=defineRoute({
  method:'POST',path:'/api/canvas/dispatch',summary:'按任务先后派给本人的助手。',body:dispatchRequest,response:dispatchReceipt,
})
export const getTaskCanvas=defineRoute({
  method:'GET',path:'/api/canvas',summary:'返回本人的任务、线索框和任务关系。',response:taskCanvasSchema,
})
export const arrangeTaskCanvas=defineRoute({
  method:'PUT',path:'/api/canvas/positions',summary:'保存本人摆放卡片的位置，各客户端共用。',body:canvasLayout,response:z.object({positions:cardPositions}),
})
export const updateTaskCanvas=defineRoute({
  method:'POST',path:'/api/canvas/actions',summary:'本人连线、删线或将任务移出线索框。',body:canvasAction,response:taskCanvasSchema,
})
