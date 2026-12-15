import { sha256Hex, type Op, type OutboundIntentRecord, type Ref,
  type UserSessionConnector, type WriteResult } from '../../core/sdk/index.ts'
import type { NativeClient, Room } from './live.ts'

export interface Target extends Room { message:(id:string)=>Ref }

export function manualDelivery(
  rooms:Map<Ref,Target>, grantVersion:string, client:NativeClient|undefined,
  owner:string|undefined, writable:boolean, check:()=>void,
): NonNullable<UserSessionConnector['manualDelivery']> {
  // The approval ledger persists idempotency across restarts. Never re-send
  // when reconciling a provider timeout, even if the read-back reference is lost.
  type Pending = { target:Ref; textHash:string; id?:string; result?:Promise<WriteResult> }
  const pending=new Map<string,Pending>()
  const allowed=(i:OutboundIntentRecord)=> {
    const room=rooms.get(i.target)
    return client && writable && room?.allowSend && room.kind===i.targetKind &&
      i.owner===owner && i.grantVersion===grantVersion && i.approvedAt!=null &&
      !i.sendMode?.startsWith('auto-') && (!i.redLines.length || i.acknowledgedRedLines) ? room : undefined
  }
  async function inspect(intent:OutboundIntentRecord):Promise<WriteResult> {
    const entry=pending.get(intent.idempotencyKey)
    const room=allowed(intent)
    if (!entry || entry.target!==intent.target || !room) return {state:'unknown'}
    try { check() } catch { return {state:'unknown'} }
    if (!entry.id) return {state:'unknown'}
    const receipt=room.message(entry.id)
    try {
      if (await client?.verify?.(room,entry.id,entry.textHash)) {
        check()
        return {state:'confirmed',receipt,evidence:{kind:'read_back',reference:receipt,version:entry.id}}
      }
    } catch { /* Provider acceptance alone never confirms delivery. */ }
    return {state:'unknown',evidence:{kind:'provider_accepted',reference:receipt}}
  }

  async function deliver(intent:OutboundIntentRecord,room:Target,text:string,entry:Pending):Promise<WriteResult> {
    try {
      const receipt=await client!.send(room,text,intent.idempotencyKey,intent.audience)
      check()
      if (!receipt) return {state:'unknown',evidence:{kind:'provider_accepted'}}
      entry.id=receipt
      return await inspect(intent)
    } catch { return {state:'unknown'} }
  }
  return {
    targets:[...rooms.keys()],grantVersion,
    async submit(i:OutboundIntentRecord,op:Op):Promise<WriteResult> {
      const room=allowed(i)
      if (!room || i.state!=='submitted' || !i.idempotencyKey || op.kind!=='send' || op.mentions?.length ||
          !op.text.trim() || op.text.length>4000 || i.op.kind!=='send' || i.op.text!==op.text) return {state:'denied'}
      try { check() } catch { return {state:'denied'} }
      const textHash=sha256Hex(op.text)
      const previous=pending.get(i.idempotencyKey)
      if (previous) return previous.target===i.target && previous.textHash===textHash ? previous.result! : {state:'denied'}
      const entry:Pending={target:i.target,textHash}
      pending.set(i.idempotencyKey,entry)
      entry.result=deliver(i,room,op.text,entry)
      return entry.result
    },
    inspect,
  }
}
