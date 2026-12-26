import type { z } from 'zod'
import type { MemoryCitation, TrustTag } from '../../knowledge/trust.ts'
import type { HarnessFacade } from '../facade.ts'
import {
  messageAgentSchema,
  postBoardSchema,
  readBoardSchema,
  taskClaimSchema,
  taskCreateSchema,
  taskUpdateSchema,
  taskVerifySchema,
  waitSchema,
} from './schemas.ts'
import { requireBoundSessionId, type HarnessTool, type HarnessToolContext } from './types.ts'

export function createCoordinationTools(
  engine: HarnessFacade,
  recordSessionTrustTag: (ctx: HarnessToolContext, tag: TrustTag, citation?: MemoryCitation) => void,
): HarnessTool[] {
  const postBoard: HarnessTool<z.infer<typeof postBoardSchema>> = {
    name: 'post_board',
    description: 'Post a structured message to the shared run board (automatically stamps sender taint tags).',
    inputSchema: postBoardSchema,
    readOnly: false,
    execute(input, ctx) {
      const fromSessionId = ctx.isAgentTurn === true
        ? requireBoundSessionId(ctx, 'post_board')
        : (input.fromSessionId ?? ctx.sessionId)
      if (!fromSessionId) {
        throw new Error('post_board requires fromSessionId or active ctx.sessionId')
      }
      return engine.postBoard({
        runId: ctx.runId,
        fromSessionId,
        toSessionId: input.toSessionId ?? null,
        topic: input.topic,
        body: input.body,
        trustTag: input.trustTag,
        taintTags: input.taintTags,
      })
    },
  }

  const readBoard: HarnessTool<z.infer<typeof readBoardSchema>> = {
    name: 'read_board',
    description: 'Read shared board messages for a session (enforces taint propagation and L4 board isolation).',
    inputSchema: readBoardSchema,
    readOnly: true,
    replay: 'unsafe',
    execute(input, ctx) {
      const sessionId = ctx.isAgentTurn === true
        ? requireBoundSessionId(ctx, 'read_board')
        : (input.sessionId ?? ctx.sessionId)
      if (!sessionId) {
        throw new Error('read_board requires sessionId or active ctx.sessionId')
      }
      const res = engine.readBoard({
        runId: ctx.runId,
        sessionId,
        topic: input.topic,
        sinceMs: input.sinceMs,
        unackedOnly: input.unackedOnly,
        ack: input.ack,
        limit: input.limit,
      })
      for (const msg of res.messages) {
        recordSessionTrustTag(
          { ...ctx, sessionId },
          msg.trustTag,
          { trustTag: msg.trustTag, sourceRef: `board:${msg.msgId}` },
        )
      }
      return res
    },
  }

  const messageAgent: HarnessTool<z.infer<typeof messageAgentSchema>> = {
    name: 'message_agent',
    description: 'Send a direct board message to a specific peer or child session (supports 5-tier addressing).',
    inputSchema: messageAgentSchema,
    readOnly: false,
    execute(input, ctx) {
      const fromSessionId = ctx.isAgentTurn === true
        ? requireBoundSessionId(ctx, 'message_agent')
        : (input.fromSessionId ?? ctx.sessionId)
      if (!fromSessionId) {
        throw new Error('message_agent requires fromSessionId or active ctx.sessionId')
      }
      const resolved = engine.resolveAddressingTarget({
        runId: ctx.runId,
        owner: ctx.owner,
        target: input.toSessionId,
      })
      const targetSessionId = resolved?.broadcast
        ? null
        : (resolved?.session?.sessionId ?? input.toSessionId)
      return engine.postBoard({
        runId: ctx.runId,
        fromSessionId,
        toSessionId: targetSessionId,
        topic: input.topic,
        body: input.body,
        trustTag: input.trustTag,
        taintTags: input.taintTags,
      })
    },
  }

  const waitTool: HarnessTool<z.infer<typeof waitSchema>> = {
    name: 'wait',
    description: 'Zero-token async wait on board messages, task updates, or child session state transitions.',
    inputSchema: waitSchema,
    readOnly: true,
    replay: 'unsafe',
    execute(input, ctx) {
      const forSessionId =
        ctx.isAgentTurn === true
          // An agent reads with its own clearance, never with that of a session it names.
          ? (input.waitFor === 'board_message' ? requireBoundSessionId(ctx, 'wait') : ctx.sessionId)
          : (input.forSessionId ?? ctx.sessionId)
      return engine.wait({
        runId: ctx.runId,
        forSessionId,
        waitFor: input.waitFor,
        targetSessionId: input.targetSessionId,
        targetTaskId: input.targetTaskId,
        targetState: input.targetState,
        topic: input.topic,
        afterSeq: input.afterSeq,
        timeoutMs: input.timeoutMs,
      })
    },
  }

  const taskCreate: HarnessTool<z.infer<typeof taskCreateSchema>> = {
    name: 'task_create',
    description: 'Create a shared task node in the run task DAG.',
    inputSchema: taskCreateSchema,
    readOnly: false,
    execute(input, ctx) {
      return engine.createTask({
        taskId: input.taskId,
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        title: input.title,
        description: input.description,
        requiredRole: input.requiredRole,
        dependsOn: input.dependsOn,
        requiresVerification: input.requiresVerification,
      })
    },
  }

  const taskClaim: HarnessTool<z.infer<typeof taskClaimSchema>> = {
    name: 'task_claim',
    description: 'Atomically claim an open task using optimistic CAS on version.',
    inputSchema: taskClaimSchema,
    readOnly: false,
    execute(input, ctx) {
      const sessionId = ctx.isAgentTurn === true
        ? requireBoundSessionId(ctx, 'task_claim')
        : (input.sessionId ?? ctx.sessionId)
      if (!sessionId) {
        throw new Error('task_claim requires sessionId or active ctx.sessionId')
      }
      return engine.claimTask({
        runId: ctx.runId,
        taskId: input.taskId,
        sessionId,
        expectedVersion: input.expectedVersion,
      })
    },
  }

  const taskUpdate: HarnessTool<z.infer<typeof taskUpdateSchema>> = {
    name: 'task_update',
    description: 'Atomically update a shared task status/result using optimistic CAS on expectedVersion.',
    inputSchema: taskUpdateSchema,
    readOnly: false,
    execute(input, ctx) {
      return engine.updateTask({
        runId: ctx.runId,
        taskId: input.taskId,
        sessionId: ctx.sessionId,
        expectedVersion: input.expectedVersion,
        status: input.status,
        resultSummary: input.resultSummary,
        claimedBySessionId: input.claimedBySessionId,
        requiresVerification: input.requiresVerification,
        verificationReceipt: input.verificationReceipt,
      })
    },
  }

  const taskVerify: HarnessTool<z.infer<typeof taskVerifySchema>> = {
    name: 'task_verify',
    description: 'Independently verify or reject a task in ready_for_verification state with an evidence receipt.',
    inputSchema: taskVerifySchema,
    readOnly: false,
    execute(input, ctx) {
      const verifierSessionId = ctx.isAgentTurn === true
        ? requireBoundSessionId(ctx, 'task_verify')
        : (input.verifierSessionId ?? ctx.sessionId)
      if (!verifierSessionId) throw new Error('task_verify requires verifierSessionId or active ctx.sessionId')
      return engine.verifyTask({
        runId: ctx.runId,
        taskId: input.taskId,
        verifierSessionId,
        verifierRole: input.verifierRole,
        decision: input.decision,
        evidence: input.evidence,
        evidenceRefs: input.evidenceRefs,
        groundingScore: input.groundingScore,
        rejectionReason: input.rejectionReason,
        expectedVersion: input.expectedVersion,
      })
    },
  }

  return [
    postBoard as HarnessTool,
    readBoard as HarnessTool,
    messageAgent as HarnessTool,
    waitTool as HarnessTool,
    taskCreate as HarnessTool,
    taskClaim as HarnessTool,
    taskUpdate as HarnessTool,
    taskVerify as HarnessTool,
  ]
}
