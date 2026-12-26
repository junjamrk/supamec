import { z } from 'zod'
import { defineRoute } from '../contract.ts'

const relation = z.object({ kind: z.enum(['blocks', 'blocked_by', 'follows', 'followed_by']), clueId: z.string(), title: z.string() })
const loop = z.object({ loopId: z.string(), title: z.string(), state: z.string(), direction: z.string() })
export const clueSummarySchema = z.object({
  id: z.string(), title: z.string(), lifecycle: z.string(), firstSeenAt: z.number().int(), lastActivityAt: z.number().int(),
  streams: z.array(z.string()), anchors: z.array(z.string()).describe('Hard anchors (issues, commits, tickets, links) that define the clue.'),
  openLoops: z.array(loop), relations: z.array(relation),
})

export const listClues = defineRoute({
  method: 'GET', path: '/api/clues', summary: 'Open clues: related messages, artifacts and loops joined across sources.',
  query: z.object({ limit: z.coerce.number().int().min(1).max(200).optional(), resolved: z.enum(['true', 'false']).optional() }),
  response: z.object({ clues: z.array(clueSummarySchema) }),
})
