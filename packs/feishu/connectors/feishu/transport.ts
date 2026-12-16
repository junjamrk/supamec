import type { FeedClient } from './connector.ts'
import { takeFeedLease } from './lease.ts'
import { createLarkxBridgeClient } from './larkx-client.ts'

// Only the local transport talks to LarkAgentX. The user installs it; SupaMec ships the
// bridge script alone, and other IM adapters never start it.
type Account = { account: string; home: string; python: string }
type Message = { chat_id: string; msg_id: string; sender_id: string; content: string }
type Body = { markdown: string }
type Options = { mentions?: {userId: string; name: string}[]; inThread?: boolean }
export interface Lark {
  me(): Promise<{account: string; region: 'feishu'|'lark'; userId: string|null; hasLogin: boolean}>
  chats(options: {limit: number}): Promise<{chatId: string; type: number; name?: string}[]>
  history(id: string, range: {start?: number; count?: number}): Promise<{chat_id: string; position: number}[]>
  messages(id: string, range: {limit: number}): Promise<Message[]>
  listen(options: {signal: AbortSignal}): AsyncIterable<{chatId: string; messageId: string; position: number}>
  send(id: string, body: Body, options?: Options): Promise<{messageId: string}>
  reply(id: string, parent: string, body: Body, options?: Options): Promise<{messageId: string}>
  recall(messageId: string): Promise<unknown>
}

export async function loadAccountClient(settings: Account): Promise<Lark & { close(): void }> {
  return createLarkxBridgeClient(settings)
}

/** SDK reads have no cancellation handle. Keep timed-out reads counted until the SDK settles. */
export function readTransport(settings: Account): FeedClient {
  let sdk: Promise<Lark & { close?(): void }> | undefined
  const client = () => sdk ??= loadAccountClient(settings)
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
  return {
    me:()=>read(async ()=>(await client()).me()),
    chats:options=>read(async ()=>(await client()).chats(options)),
    history:(id,range)=>read(async ()=>(await client()).history(id,range)),
    messages:(id,range)=>read(async ()=>(await client()).messages(id,range)),
    async *listen(options) { yield* (await client()).listen(options) },
    close() {
      const started = sdk
      sdk = undefined
      void started?.then(lark => lark.close?.(), () => {})
    },
  }
}

export function acquireAccountFeed(identity:string) {
  return takeFeedLease(identity)
}
