import { receiptQuery, receiptReport } from '../../reading/receipts.ts'
import { historyReport } from '../../reading/history.ts'
import { z } from 'zod'
import { depthLevel, depthState } from '../../reading/depth.ts'
import { policyUpdate, readingStatus } from '../../reading/policy.ts'
import { defineRoute } from '../contract.ts'
import { measureBody, measureResult, qualityReport } from '../../reading/quality.ts'

export const getReadingQuality = defineRoute({
  method: 'GET', path: '/api/models/reading/quality',
  summary: 'Review paired decisions and current responsibility for each question.',
  response: qualityReport,
})
export const measureReader = defineRoute({
  method:'POST', path:'/api/models/reading/measure',
  summary:'Run one paid batch of the bilingual benchmark. Resume at the returned offset.',
  body: measureBody, response: measureResult,
})

export const getReadingLimits = defineRoute({
  method:'GET', path:'/api/models/reading/limits',
  summary:'Show reserved and settled usage, current reading depth and pending work.',
  response:readingStatus,
})
export const updateReadingLimits = defineRoute({
  method:'PATCH', path:'/api/models/reading/limits',
  summary:'Change reading allowances or pause reading. Owner conversations are independent.',
  body:policyUpdate, response:readingStatus,
})

export const getReadingDepth = defineRoute({
  method: 'GET', path: '/api/models/reading/depth',
  summary: 'Reading level, cadence and recent results for each source conversation.',
  response: z.object({ items: z.array(depthState) }),
})

export const pinReadingDepth = defineRoute({
  method: 'PATCH', path: '/api/models/reading/depth',
  summary: 'Pin the reading level of an owner conversation. Null resumes automatic allocation.',
  body: z.object({ session: z.string().min(1).max(512), level: depthLevel.nullable() }).strict(),
  response: depthState,
})

export const getReadingHistory = defineRoute({
  method: 'GET', path: '/api/models/reading/history',
  summary: 'Estimate daily reading before connecting a source and follow the separate archive queue.',
  response: historyReport,
})

export const getReadingReceipts = defineRoute({
  method: 'GET', path: '/api/models/reading/receipts',
  summary: 'Reading results and usage by source, with owner-initiated usage shown separately.',
  query: receiptQuery, response: receiptReport,
})
