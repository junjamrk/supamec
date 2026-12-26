import { z } from 'zod'
import type { ToolDefinitionSpec } from '../../ports.ts'
import { grepForkAwareTranscriptAndSummaries } from '../lcm-fork.ts'
import type { HarnessStore } from '../store/harness-store.ts'
import type { SummaryNodeRecord } from '../store/types.ts'

export const lcmGrepSchema = z.object({
  sessionId: z.string().trim().min(1).optional(),
  query: z.string().trim().min(1),
  limit: z.number().int().min(1).max(100).default(20),
}).strict()

export const lcmDescribeSchema = z.object({
  nodeId: z.string().trim().min(1),
}).strict()

export const lcmExpandSchema = z.object({
  nodeId: z.string().trim().min(1).optional(),
  sessionId: z.string().trim().min(1).optional(),
  startSeq: z.number().int().min(1).optional(),
  endSeq: z.number().int().min(1).optional(),
  includeTranscript: z.boolean().default(true),
}).strict()

export interface LcmToolSpec<I = Record<string, unknown>> extends ToolDefinitionSpec {
  inputSchema: z.ZodType<I, z.ZodTypeDef, unknown>
  readOnly: true
  execute: (rawArgs: Record<string, unknown>, defaultSessionId?: string) => unknown
}

export function createLcmTools(store: HarnessStore): LcmToolSpec[] {
  return [
    {
      name: 'lcm_grep',
      description: 'Search across lossless durable_transcript history and LCM summary_nodes without losing compacted details.',
      readOnly: true,
      inputSchema: lcmGrepSchema,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', description: 'Optional current sessionId.' },
          query: { type: 'string', description: 'Substring to match across transcript and summary nodes.' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
        required: ['query'],
      },
      execute: (rawArgs, defaultSessionId) => {
        const parsed = lcmGrepSchema.parse(rawArgs)
        if (!defaultSessionId || (parsed.sessionId && parsed.sessionId !== defaultSessionId)) {
          throw new Error('LCM access requires the current session')
        }
        const sessionId = defaultSessionId
        const res = grepForkAwareTranscriptAndSummaries(store, sessionId, parsed.query, { limit: parsed.limit })
        return {
          sessionId,
          query: parsed.query,
          summaryMatches: res.summaryMatches.map((s) => ({
            nodeId: s.nodeId,
            sourceSessionId: s.sessionId,
            level: s.level,
            startSeq: s.startSeq,
            endSeq: s.endSeq,
            summaryText: s.summaryText,
            metadata: s.metadata,
          })),
          transcriptMatches: res.transcriptMatches.map((t) => ({
            seq: t.seq,
            sourceSessionId: t.sourceSessionId ?? t.sessionId,
            role: t.role,
            toolName: t.toolName ?? null,
            toolCallId: t.toolCallId ?? null,
            content: t.content,
          })),
        }
      },
    },
    {
      name: 'lcm_describe',
      description: 'Inspect metadata, seq bounds, parent/child DAG links, and safety metadata of an LCM summary node.',
      readOnly: true,
      inputSchema: lcmDescribeSchema,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          nodeId: { type: 'string' },
        },
        required: ['nodeId'],
      },
      execute: (rawArgs, defaultSessionId) => {
        const parsed = lcmDescribeSchema.parse(rawArgs)
        const node = store.getSummaryNode(parsed.nodeId)
        if (!node || node.sessionId !== defaultSessionId) {
          throw new Error(`Summary node not found: ${parsed.nodeId}`)
        }
        const children = node.childIds
          .map((id) => store.getSummaryNode(id))
          .filter((c): c is SummaryNodeRecord => c !== null && c.sessionId === defaultSessionId)
          .map((c) => ({
            nodeId: c.nodeId,
            level: c.level,
            startSeq: c.startSeq,
            endSeq: c.endSeq,
            tokenCount: c.tokenCount,
          }))
        return {
          ...node,
          children,
        }
      },
    },
    {
      name: 'lcm_expand',
      description: 'Expand an LCM summary node or seq range back into child summary nodes and original durable_transcript turns.',
      readOnly: true,
      inputSchema: lcmExpandSchema,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          nodeId: { type: 'string' },
          sessionId: { type: 'string' },
          startSeq: { type: 'integer', minimum: 1 },
          endSeq: { type: 'integer', minimum: 1 },
          includeTranscript: { type: 'boolean' },
        },
      },
      execute: (rawArgs, defaultSessionId) => {
        const parsed = lcmExpandSchema.parse(rawArgs)
        if (parsed.nodeId) {
          const node = store.getSummaryNode(parsed.nodeId)
          if (!node || node.sessionId !== defaultSessionId) {
            throw new Error(`Summary node not found: ${parsed.nodeId}`)
          }
          const children = node.childIds
            .map((id) => store.getSummaryNode(id))
            .filter((c): c is SummaryNodeRecord => c !== null && c.sessionId === defaultSessionId)
          const transcript = parsed.includeTranscript
            ? store.listTranscriptRange(node.sessionId, node.startSeq, node.endSeq)
            : []
          return {
            node,
            children,
            transcript,
          }
        }
        if (!defaultSessionId || (parsed.sessionId && parsed.sessionId !== defaultSessionId)) {
          throw new Error('LCM access requires the current session')
        }
        const sessionId = defaultSessionId
        if (parsed.startSeq === undefined || parsed.endSeq === undefined) {
          throw new Error('lcm_expand requires nodeId or (sessionId, startSeq, endSeq)')
        }
        return {
          sessionId,
          startSeq: parsed.startSeq,
          endSeq: parsed.endSeq,
          transcript: store.listTranscriptRange(sessionId, parsed.startSeq, parsed.endSeq),
        }
      },
    },
  ]
}
