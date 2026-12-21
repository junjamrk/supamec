import { scenarioTrust } from '../../extensions/scenario-manifest.ts'
import { z } from 'zod'
import { defineRoute } from '../contract.ts'
import { eventReceipt, lookupEvent, publishEvent } from '../../extensions/app-events.ts'
import { appAction, appReview } from '../../extensions/app-market.ts'

const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const appPredicate = z.object({ field: z.string(), equals: z.union([z.string(), z.number(), z.boolean()]) })

/** A catalog or installed application, with the permissions the owner approves by digest. */
export const appCatalogEntrySchema = z.object({
  trust: scenarioTrust,
  id: z.string(),
  name: z.string(),
  description: z.string(),
  version: z.string(),
  author: z.string(),
  publisher: z.string().optional().describe('Fingerprint of the catalog publisher.'),
  memory: z.object({ recent: z.number().int() }).optional(),
  acceptance: appPredicate.extend({ agent: z.string() }).optional(),
  learning: z.object({
    feature: z.string(),
    allowed: z.array(z.string()),
    fallback: z.string(),
    autoBatchSize: z.number().int().optional(),
  }).optional(),
  workflow: z.object({ capability: z.string(), transfer: z.boolean().optional() }).optional(),
  producerEnabled: z.boolean(),
  maxRunsPerHour: z.number().int(),
  installedDigest: z.string().optional(),
  agents: z.array(z.object({
    id: z.string(),
    name: z.string(),
    task: z.string(),
    after: z.array(z.string()).optional(),
    when: appPredicate.optional(),
    route: z.string().optional(),
  })),
  pollIntervalMs: z.number().int(),
  permissions: z.array(z.string()),
  digest: z.string().describe('Digest of the manifest the catalog offers.'),
  installed: z.boolean(),
  enabled: z.boolean(),
  active: z.boolean(),
  restartRequired: z.boolean(),
  updateAvailable: z.boolean(),
  installedVersion: z.string().optional(),
  journalPath: z.string(),
  localInputDir: z.string().optional(),
  localExecutionAvailable: z.boolean().optional(),
})

export const appCatalogSchema = z.object({ items: z.array(appCatalogEntrySchema), catalogDir: z.string() })

/** Approves exactly the manifest the owner reviewed. */
export const appApprovalSchema = z.object({ digest }).strict()

export const appEventPublishRequestSchema = publishEvent
export const appEventLookupRequestSchema = lookupEvent
export const appEventReceiptSchema = eventReceipt

export const listApps = defineRoute({
  method: 'GET', path: '/api/apps', summary: 'Catalog and installed applications.',
  response: appCatalogSchema,
})

export const applyAppAction = defineRoute({
  method: 'POST', path: '/api/apps/{appId}/{action}', summary: 'Installs, enables, disables, updates or uninstalls an application.',
  params: z.object({ action: appAction }),
  body: appApprovalSchema,
  response: appCatalogSchema,
})

export const getAppActivity = defineRoute({
  method: 'GET', path: '/api/apps/{appId}/activity', summary: 'Health, recent observations and learning state of an active application.',
  response: z.unknown().describe('Defined by the application host.'),
})

export const setAppProducer = defineRoute({
  method: 'POST', path: '/api/apps/{appId}/producer', summary: 'Issues, rotates or revokes the event producer token of an active application.',
  body: appApprovalSchema.extend({ revoke: z.boolean().optional() }),
  response: z.object({
    id: z.string(),
    digest: z.string(),
    version: z.string(),
    token: z.string().optional().describe('The new producer token. Shown once; absent when revoked.'),
    revoked: z.boolean(),
  }),
})

export const reviewApp = defineRoute({
  method: 'POST', path: '/api/apps/{appId}/review', summary: 'Verifies, forgets, advances or rolls back an application decision.',
  body: appReview,
  response: z.unknown().describe('Defined by the application host for each operation.'),
})

export const publishAppEvent = defineRoute({
  method: 'POST', path: '/api/app-events/{appId}/publish',
  summary: 'Publishes an observation from a local producer. Authenticated by `X-MEC-Producer`, loopback only.',
  body: appEventPublishRequestSchema,
  response: appEventReceiptSchema,
})

export const lookupAppEventReceipt = defineRoute({
  method: 'POST', path: '/api/app-events/{appId}/receipt',
  summary: 'The receipt of a published observation. Authenticated by `X-MEC-Producer`, loopback only.',
  body: appEventLookupRequestSchema,
  response: appEventReceiptSchema,
})
