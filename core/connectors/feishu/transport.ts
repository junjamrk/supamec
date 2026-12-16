import { spawnSync } from 'node:child_process'
import { createLark } from '@byted/lark-chat-ops'
import type { FeedClient } from './connector.ts'
import { takeFeedLease } from './lease.ts'

/** SDK reads have no cancellation handle. Keep timed-out reads counted until the SDK settles. */
export function readTransport(settings: {account:string, home:string, python:string}): FeedClient {
  const sdk = createLark(settings)
  let outstanding = 0
  async function read<T>(work:()=>Promise<T>): Promise<T> {
    if (outstanding >= 6) throw Error('Feishu read capacity exhausted')
    outstanding++
    let timer: ReturnType<typeof setTimeout> | undefined
    const operation = Promise.resolve().then(work).finally(()=>{outstanding--})
    try {
      return await Promise.race([operation,new Promise<never>((_,reject)=>{
        timer = setTimeout(()=>reject(Error('Feishu read timed out')),10_000)
      })])
    } catch { throw Error('Feishu read unavailable') }
    finally { clearTimeout(timer) }
  }
  return { me:()=>read(()=>sdk.me()), chats:options=>read(()=>sdk.chats(options)), history:(id,range)=>read(()=>sdk.history(id,range)),
    messages:(id,range)=>read(()=>sdk.messages(id,range)),listen:options=>sdk.listen(options) }
}

export function acquireAccountFeed(identity:string) {
  if (process.platform==='darwin' && process.getuid) {
    const result=spawnSync('/bin/launchctl',['print','gui/'+process.getuid()+'/com.supamec.engine'],{stdio:'ignore',timeout:2000})
    if (result.error || result.status===null) throw Error('Unable to check the original Spy listener')
    if (result.status===0) throw Error('The original Spy listener is configured')
  }
  return takeFeedLease(identity)
}
