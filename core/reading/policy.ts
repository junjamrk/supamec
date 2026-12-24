import { z } from 'zod'

const amount = z.number().int().min(0).max(1_000_000_000)
const percent = z.number().int().min(0).max(80)

export const readingPolicy = z.object({
  paused: z.boolean().default(false),
  dailyTokens: amount.default(500_000),
  historyTokens: amount.default(100_000),
  // Subscriptions count calls, not tokens, because the programs do not report a share. One message with a draft takes
  // two or three small calls, so the live share (360 in five hours) covers drafts for about 90 messages.
  dailyEvents: amount.default(500),
  historyEventBudget: amount.default(200),
  maxInitialHistoryDays: z.number().int().min(1).max(90).default(14),
  maxInitialHistoryItems: z.number().int().min(10).max(10_000).default(500),
  subscriptionPercent: percent.default(30),
  subscriptionHistoryPercent: percent.default(10),
  reservePercent: percent.default(25),
  estimatedCalls: z.number().int().min(1).max(100_000).default(1_200),
  windowMinutes: z.number().int().min(1).max(43_200).default(300),
  slowFactor: z.number().int().min(2).max(24).default(4),
}).strict()
export const policyUpdate = readingPolicy.partial().extend({ revision:z.number().int().nonnegative().optional() })
  .refine(input => Object.keys(input).some(key => key !== 'revision'))
export type ReadingPolicy = z.infer<typeof readingPolicy>
export const unavailableReason = z.enum([
  'no_reading_source', 'limit', 'paused', 'deadline', 'invalid_response', 'provider_error',
  'privacy', 'permission', 'unsupported', 'depth',
])
export const mode = z.enum(['full','no_deep','slow','judge','rules','paused'])
export type Mode = z.infer<typeof mode>
export const poolKind = z.enum(['metered','subscription','local'])
export const lane = z.enum(['live','history'])
export const poolState = z.object({
  pool:z.string(), sourceKind:poolKind, lane, mode,
  used:z.number(), reserved:z.number(), ceiling:z.number().nullable(), renews:z.number().nullable(),
  unit:z.enum(['tokens','calls','unlimited']), estimated:z.boolean(),
  reportedPercent:z.number().nullable(),
})
export type PoolState = z.infer<typeof poolState>
export type PoolKey = Pick<PoolState,'pool'|'lane'|'sourceKind'>
export const transition = z.object({
  seq:z.number(), at:z.number(), pool:z.string(), lane, mode, reason:z.string(),
  used:z.number(), ceiling:z.number().nullable(), renews:z.number().nullable(),
})
export const readingStatus = z.object({
  settings:readingPolicy, revision:z.number(), pool:z.string().nullable(), available:z.boolean(),
  current:z.array(poolState), changes:z.array(transition),
  waiting:z.array(z.object({lane, stage:z.enum(['judge','deep','digest']), reason:z.string(), count:z.number()})),
})

export function keyFor(sourceKind:PoolKey['sourceKind'], lane:PoolKey['lane'], program?:string):PoolKey {
  return { sourceKind, lane, pool: sourceKind==='subscription' ? 'subscription:'+(program ?? 'cli') : sourceKind }
}

export function allowed(mode:Mode, stage:'judge'|'digest'|'deep') {
  if(mode==='paused' || mode==='rules')return false
  if(stage==='judge')return true
  if(stage==='digest')return mode!=='judge'
  return mode==='full'
}

export function level(policy:ReadingPolicy, used:number, ceiling:number|null):Mode {
  if(policy.paused)return 'paused'
  if(ceiling===null)return 'full'
  if(used>=ceiling)return 'rules'
  const available=ceiling-Math.ceil(ceiling*policy.reservePercent/100)
  if(used>=available)return 'judge'
  if(used>=available*0.85)return 'slow'
  if(used>=available*2/3)return 'no_deep'
  return 'full'
}
