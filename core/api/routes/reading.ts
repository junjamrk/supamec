import { readingReceipts } from '../../reading/receipts.ts'
import { readingHistory } from '../../reading/history.ts'
import { sessionId } from '../../sessions/model.ts'
import { sessionStreams } from '../../sessions/streams.ts'
import { ConnectionError } from '../../model/connection-types.ts'
import { reply } from '../contract.ts'
import { ApiError, readJson, resolveRequestProvenance, respond, type ApiRouteContext } from '../context.ts'
import {
  getReadingDepth, getReadingHistory, getReadingLimits, getReadingQuality, getReadingReceipts, measureReader, pinReadingDepth, updateReadingLimits,
} from './reading.contract.ts'

export async function handleReading({ req, res, deps, auth, path, owner, url }:ApiRouteContext):Promise<boolean> {
  if (!auth.isOwnerToken || auth.owner !== owner || resolveRequestProvenance(req,auth).untrusted) throw new ApiError(403, 'Owner token required')
  const services=deps.store.context.services
  const quality=services.readingModels?.quality
  if(!quality || services.usage?.owner!==owner)throw new ApiError(503,'Reading service unavailable')
  if(path.length!==5)throw new ApiError(404,'Unknown resource')
  try{
    const limits=services.usage.limits
    const status=()=>limits.status(services.readingModels?.pool(),services.readingModels?.describe()?.available)
    if (req.method === 'GET' && path[4] === 'receipts') {
      const query = getReadingReceipts.spec.query.safeParse(Object.fromEntries(url.searchParams))
      if (!query.success) throw new ApiError(400, 'Invalid reading filter')
      reply(res, getReadingReceipts, readingReceipts(services.usage, query.data))
    } else if (req.method === 'GET' && path[4] === 'history') {
      reply(res, getReadingHistory, readingHistory(services.usage, deps.sourceService))
    } else if (path[4] === 'depth') {
      const depth = services.readingDepth
      const sessions = () => new Set(sessionStreams(deps.store, owner, deps.sourceService)
        .filter(seed => seed.streams.length > 0).map(seed => sessionId(seed)))
      if (req.method === 'GET') {
        // A workspace without a chat worker has no adjustable conversations.
        reply(res, getReadingDepth, { items: depth ? Array.from(sessions(), id => depth.state(owner, id)) : [] })
      } else if (req.method === 'PATCH') {
        if (!depth) throw new ApiError(503, 'Reading service unavailable')
        const patch = pinReadingDepth.spec.body.safeParse(await readJson(req))
        if (!patch.success) throw new ApiError(400, 'Invalid reading level')
        if (!sessions().has(patch.data.session)) throw new ApiError(404, 'Unknown conversation')
        reply(res, pinReadingDepth, depth.pin(owner, patch.data.session, patch.data.level))
      } else throw new ApiError(405, 'Method not allowed')
    } else if(req.method==='GET' && path[4]==='limits') {
      reply(res,getReadingLimits,status())
    }else if(req.method==='PATCH' && path[4]==='limits'){
      const patch=updateReadingLimits.spec.body.safeParse(await readJson(req))
      if(!patch.success)throw new ApiError(400,'Invalid reading limits')
      if(limits.update(patch.data) && !limits.configuration().settings.paused)services.resumeReading('limits')
      reply(res,updateReadingLimits,status())
    }else if(req.method==='GET' && path[4]==='quality'){
      reply(res,getReadingQuality,quality.report())
    }else if(req.method==='POST' && path[4]==='measure'){
      const body=measureReader.spec.body.safeParse(await readJson(req))
      if(!body.success)throw new ApiError(400,'Invalid measurement request')
      reply(res,measureReader,await quality.measure(body.data))
    }else throw new ApiError(405,'Method not allowed')
  }catch(error){
    if(error instanceof ApiError)throw error
    const known=error instanceof ConnectionError
    const code=known?error.message:'reading_unavailable'
    respond(res,known?error.status:503,{error:code,code})
  }
  return true
}
