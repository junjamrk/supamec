import { z } from 'zod'
import { defineRoute } from '../contract.ts'

const relation = z.object({ kind: z.enum(['blocks', 'blocked_by', 'follows', 'followed_by']), clueId: z.string(), title: z.string() })
const loop = z.object({ loopId: z.string(), title: z.string(), state: z.string(), direction: z.string() })
export const clueSummarySchema = z.object({
  id: z.string(), title: z.string(), lifecycle: z.string(), firstSeenAt: z.number().int(), lastActivityAt: z.number().int(),
  streams: z.array(z.string()), anchors: z.array(z.string()).describe('Hard anchors (issues, commits, tickets, links) that define the clue.'),
  openLoops: z.array(loop), relations: z.array(relation),
})
export const clueDetailSchema = clueSummarySchema.extend({
  aliases: z.array(z.object({ id: z.string(), reason: z.string(), mergedAt: z.number().int() })),
  evidence: z.array(z.object({
    node: z.string(), kind: z.enum(['episode', 'artifact']), streamId: z.string(), at: z.number().int(), digest: z.string(),
    why: z.string().describe('Why the agent attached this evidence to the clue.'),
  })),
})

export const listClues = defineRoute({
  method: 'GET', path: '/api/clues', summary: 'Open clues: related messages, artifacts and loops joined across sources.',
  query: z.object({ limit: z.coerce.number().int().min(1).max(200).optional(), resolved: z.enum(['true', 'false']).optional() }),
  response: z.object({ clues: z.array(clueSummarySchema) }),
})

export const getClue = defineRoute({
  method: 'GET', path: '/api/clues/{clueId}', summary: 'One clue with its evidence, the reason for each link, and merged aliases.',
  params: z.object({ clueId: z.string().min(1) }),
  response: z.object({ clue: clueDetailSchema }),
})

export const unlinkClueEvidence = defineRoute({
  method: 'POST', path: '/api/clues/{clueId}/unlink', summary: 'Detaches evidence from a clue for good; it never re-links automatically.',
  params: z.object({ clueId: z.string().min(1) }),
  body: z.object({ node: z.string().regex(/^(?:ep|art|sit):.+$/u) }).strict(),
  response: z.object({ clue: clueDetailSchema.nullable() }),
})
