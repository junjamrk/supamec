import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir, loadavg, cpus, release } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AcpRuntimeAdapter } from '../../core/runtime/acp-adapter.ts'
import { programTable } from '../../core/runtime/programs/catalog.ts'
import { oneShot } from '../../core/reading/one-shot.ts'
import { chatDecision, decodeChat } from '../../core/reading/codecs.ts'
import { conversationDecision } from '../../core/reading/rubric.ts'
import { UsageLedger } from '../../core/model/usage.ts'
import { Store } from '../../core/storage/store.ts'

const now = () => Number(process.hrtime.bigint()) / 1e6
const round = n => Number(n.toFixed(3))
const codex = programTable.find(p=>p.id==='codex').oneShot
const peer = fileURLToPath(new URL('check-peer.mjs',import.meta.url))

function sample(index) {
  const id = 'probe_'+(1000+index)
  const evidence = JSON.stringify({ A:'蓝桥发布说明', speaker:'小乔', direct:true,
    text: index%2===0 ? '蓝桥发布说明放在哪个目录？' : '明天我会发你蓝桥发布说明。' })
  const req = conversationDecision([{id,evidence}])
  const request = chatDecision(req)
  const text = JSON.stringify({...JSON.parse(request.prompt),instructions:request.instruction})
  const decode = payload => {
    decodeChat(req,payload)
    const answer=payload.items[0].answers
    return answer.needs_owner===(index%2===0) && answer.commitment===(index%2!==0) &&
      answer.should_speak===answer.needs_owner && answer.same_matter==='A' && !answer.answered &&
      answer.worth_knowing===answer.commitment && answer.urgency==='normal'
  }
  return {id,request,text,decode}
}
async function completed(events) {
  for (;;) {
    const {done,value:event}=await events.next()
    if(done) throw new Error('会话已结束')
    if(event.type==='completed' && event.stopReason==='end_turn') return event
    if(['completed','error','aborted','exited','tool_call'].includes(event.type)) throw new Error('未得到独立的判断')
  }
}
function stats(numbers) {
  if(numbers.includes(null)) return null
  const s = [...numbers].sort((a,b)=>a-b)
  return [s[0],round((s[Math.floor((s.length-1)/2)]+s[Math.floor(s.length/2)])/2),s.at(-1)]
}

export async function measure({pairs=9,variant='normal',owner}) {
  // 缺省只能启动本目录的测试替身。本人脚本另需显式传入独立的 ACP 程序。
  assert.ok(Number.isInteger(pairs) && pairs>=1 && pairs<=31)
  if (owner) assert.ok(isAbsolute(owner.command))
  else assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'agent-check-')))
  const store=new Store(':memory:')
  const ledger=new UsageLedger({db:store.rawDb,owner:'benchmark',now:Date.now})
  const log=join(cwd,'turns.jsonl')
  const args=[peer,log,variant]
  const adapter = new AcpRuntimeAdapter({
    id:'acp:check',command:owner?.command??process.execPath,args:owner?.args??args,
    getUsage:()=>ledger, rpcTimeoutMs:owner?60000:5000,
  })
  const rows=[]
  let session, cursor
  console.log('环境',JSON.stringify({node:process.version,os:release(),cpu:cpus()[0].model,threads:cpus().length,
    load:loadavg(),source:owner?'本人指定 ACP':'本地协议替身',variant,pairs}))
  async function run(kind,index) {
    const {id,request,text,decode}=sample(index)
    const checksum=createHash('sha256').update(text).digest('hex')
    const start=now()
    let valid, pid, teardown=null
    if(kind==='cli') {
      valid=await oneShot({ ...request, decode, model:'',program:'codex',ledger,context:{origin:'owner',purpose:'conversation'},
        signal:AbortSignal.timeout(5000),
        reader:{...codex,command:process.execPath,searchPath:process.env.PATH,args:[...args,...codex.args]} })
    } else {
      let handle, handleCursor
      try {
        if(kind==='resident') {
          handle=session
          await adapter.steer(handle,{message:text})
        } else {
          handle=await adapter.start({sessionId:randomUUID(),runId:'bench',cwd,prompt:text,timeoutMs:owner?120000:5000,
            sandboxTier:'seatbelt_ro', workspacePermission:'read_only',permissionBridge:async()=>'reject'})
          if(kind==='first') session=handle
        }
        pid=handle.pid
        if(kind!=='resident') {
          const events=adapter.events(handle)[Symbol.asyncIterator]()
          if(kind==='first') cursor=events
          else handleCursor=events
        }
        const event=await completed(handleCursor??cursor)
        valid=decode(JSON.parse(event.text))
      } finally {
        if(kind==='fresh' && handle) {
          teardown=now()
          await adapter.dispose(handle)
        }
      }
    }
    const end=now()
    const usage=ledger.report({limit:'1'}).items[0]
    assert.equal(usage.outcome,'ok')
    const reported=usage.measurement==='measured'
    const row={kind,index,id,checksum,valid,pid,ms:round((teardown??end)-start),
      disposeMs:teardown?round(end-teardown):null,receipt:usage.id,input:reported?usage.input:null,
      output:reported?usage.output:null,cached:reported && usage.cacheHitRatio!==null?usage.cached:null}
    if(!owner) {
      const calls=readFileSync(log,'utf8').trim().split('\n')
      assert.equal(calls.length,rows.length+1)
      const trace=JSON.parse(calls.at(-1))
      assert.equal(trace.checksum,checksum)
      assert.equal(trace.id,id)
      if(pid) assert.equal(pid,trace.pid)
      row.pid=trace.pid
      row.turn=trace.turn
      if(reported) assert.deepEqual([row.input,row.output],[trace.input,trace.output])
      if(variant==='profile') row.profile={startToPeer:kind==='resident'?null:round(trace.boot-start),toPrompt:round(trace.at-Math.max(trace.boot,start)),
        judge:round(trace.ready-trace.at),return:round((teardown??end)-trace.ready)}
    }
    rows.push(row)
    console.log('样本',JSON.stringify(row))
  }
  // 回收进程组使用不保活的定时器。留住事件循环，直到最后一次清理结束。
  const deadline=setTimeout(()=>{ throw new Error('计量超时') },(2*pairs+1)*(owner?190000:12000))
  try {
    await run('first',-1)
    for(let i=0;i<pairs;i++) {
      const order=i%2===0?['fresh','resident']:['resident','fresh']
      if(!owner) order.splice(i%3,0,'cli')
      for(const mode of order) await run(mode,i)
    }
    for(const kind of new Set(rows.map(r=>r.kind))) {
      const selected=rows.filter(r=>r.kind===kind)
      console.log('极小值、中位数、极大值',kind,JSON.stringify({n:selected.length,correct:selected.filter(r=>r.valid).length,
        ...Object.fromEntries(['ms','input','output','cached','disposeMs'].map(k=>[k,stats(selected.map(r=>r[k]))]))}))
    }
    return rows
  } finally {
    try { if(session) await adapter.dispose(session) } finally { clearTimeout(deadline) }
    store.close()
    rmSync(cwd,{recursive:true,force:true})
  }
}
