import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, linkSync, mkdtempSync, openSync, readFileSync, realpathSync,
  rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { PrepareLocalWorkflow } from '../../core/sdk/index.ts'
import { repair } from './ci.ts'
import { commitments } from './commitments.ts'

const input=z.object({
  subject:z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/u),
  category:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/u),
  data:z.unknown(),
}).strict()
const hash=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex')

function read(path:string) {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const info=fstatSync(fd)
    if (!info.isFile() || info.size>64*1024) throw new Error('Invalid local workflow file')
    return readFileSync(fd)
  } finally { closeSync(fd) }
}

// A restart between publishing and recording a receipt can only recover the
// identical copy. Never overwrite an existing file, even if it is a symlink.
function publish(path:string,body:string,checkSource:()=>void) {
  const pending=path+'.'+randomUUID()+'.tmp'
  writeFileSync(pending,body,{flag:'wx',mode:0o600})
  try {
    checkSource()
    try { linkSync(pending,path) }
    catch (err) { if ((err as NodeJS.ErrnoException).code!=='EEXIST') throw err }
    if (!read(path).equals(Buffer.from(body))) throw new Error('Conflicting verified copy')
  } finally { unlinkSync(pending) }
}

async function isolated<T>(run:(dir:string)=>Promise<T>) {
  const dir=mkdtempSync(join(tmpdir(),'supamec-workflow-'))
  try { return await run(dir) }
  finally { rmSync(dir,{recursive:true,force:true}) }
}

function decode(body:string) {
  try { return JSON.parse(body) as unknown } catch { return null }
}

export const prepareLocalWorkflow:PrepareLocalWorkflow=async ({owner,grant,signal,inputDir,active})=>{
  const {workflow,assistants,learning,acceptance}=grant.manifest
  const capability=workflow?.capability
  const [first,second]=assistants
  if (capability!=='ci-repair' && capability!=='commitment-audit' ||
      first?.id!=='propose' || second?.id!=='review' || second.route!=='review' ||
      second.after?.length!==1 || second.after[0]!=='propose' || assistants.length!==2 ||
      acceptance?.agent!=='propose' || acceptance.field!=='verified' ||
      learning?.feature!=='category' || learning.fallback!=='review' ||
      learning.allowed.length!==2 || !learning.allowed.includes('direct')) {
    throw new Error('Unsupported local workflow contract')
  }
  const subject=input.shape.subject.parse(signal.subject)
  const root=realpathSync(inputDir)
  const path=join(root,subject+'.json')
  const snapshot=()=>{
    if (!active() || realpathSync(inputDir)!==root) throw new Error('Local grant or directory changed')
    const bytes=read(path)
    if (hash(bytes)!==signal.revision) throw new Error('Source changed, submit its new revision')
    return bytes
  }
  const original=input.parse(JSON.parse(snapshot().toString('utf8')))
  if (original.subject!==subject || original.category!==signal.fields.category) {
    throw new Error('Signal does not match local input')
  }
  const job=capability==='ci-repair' ? await repair(original.data,snapshot) : commitments(owner,original.data)
  const context='diagnose' in job ? await isolated(job.diagnose) : job.context
  return {
    context,
    features:{category:original.category,...job.features},
    async executeAndVerify(route,results,currentStrategy) {
      snapshot()
      if (route!=='review' && route!=='direct') throw new Error('Unexpected local route')
      const check=(id:string)=>isolated(dir=>job.check(dir,decode(results[id]!.body)))
      const direct=await check('propose')
      const reviewed=route==='review' ? await check('review') : null
      let accepted=direct ?? reviewed
      // One bounded fallback after the workers failed. The job resolves a
      // strategy against this input only. Never replay prior code or rows.
      const key=!accepted && currentStrategy?.()
      const extra=key && job.replay(key,decode(results.propose!.body))
      if (extra) {
        accepted=await isolated(dir=>job.check(dir,extra))
        if (currentStrategy?.()!==key) throw new Error('Experience withdrawn during verification')
      }
      snapshot()
      if (accepted===null) {
        // An untested alternative does not earn a win. A failed direct
        // attempt requires escalation, even when there is no valid repair.
        return {passed:false,reference:subject+'.json',version:signal.revision,replayed:!!extra,
          expectedDecision:!extra && route==='direct' ? 'review' : undefined}
      }
      const reference=subject+'.'+signal.revision+'.verified.'+job.extension
      const {copy,lesson}=accepted
      publish(join(root,reference),copy,snapshot)
      if (extra) return {passed:true,reference,version:hash(copy),replayed:true}
      return {passed:true,reference,version:hash(copy),lesson,expectedDecision:direct!==null?'direct':'review'}
    },
  }
}
