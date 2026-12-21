import { z } from 'zod'
import { accessChange, computerBackend } from '../../computer/access.ts'
import { computerActionSchema } from '../../computer/provider.ts'
import { computerDecision, computerRequest } from '../../computer/service.ts'
import { defineRoute } from '../contract.ts'

const state = z.object({
  provider: computerBackend, available: z.boolean(), allowlist: z.array(z.string()),
  pending: z.array(z.object({
    id: z.string(), appId: z.string(), action: computerActionSchema, target: z.string(),
    version: z.number().int(), createdAt: z.number().int(), redLines: z.array(z.string()),
  })),
})

export const getComputer = defineRoute({
  method: 'GET', path: '/api/computer', summary: 'Computer access and pending owner decisions.', response: state,
})
export const configureComputer = defineRoute({
  method: 'PUT', path: '/api/computer', summary: 'Set an application permission or choose a provider.',
  body: accessChange, response: state,
})

export const proposeComputer = defineRoute({
  method: 'POST', path: '/api/computer/requests', summary: 'Observe an allowed app or prepare one operation for approval.',
  body: computerRequest,
  response: z.discriminatedUnion('state', [
    z.object({ state: z.literal('pending'), id: z.string() }),
    z.object({
      state: z.literal('observed'), observationId: z.string(),
      view: z.object({
        appId: z.string(), windowId: z.string(), title: z.string(),
        elements: z.array(z.object({
          index: z.number().int(), role: z.string(), label: z.string(),
          identifier: z.string().optional(), value: z.string().optional(),
        })),
      }),
    }),
  ]),
})

export const decideComputer = defineRoute({
  method: 'POST', path: '/api/computer/decisions', summary: 'Approve or reject one current application operation.',
  body: computerDecision, response: z.object({ state: z.enum(['confirmed', 'denied', 'unknown']) }),
})
