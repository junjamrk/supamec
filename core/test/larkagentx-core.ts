import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSuperAgentDaemon } from '../main.ts'
import { createLarkAgentSource } from '../../packs/office-sources/lark-agent.ts'

export const token = 'larkagentx-core-token'

/**
 * Core with the LarkAgentX source. The files in `dir` play the server: `rows.json` is the conversation, `sends.log` every
 * message it was asked to post, and `answer` what it does then: `lost` (posted, but the reply gets lost) or `hangs`.
 */
export async function larkAgentCore(dir: string) {
  const file = (name: string) => join(dir, name)
  const rows = () => existsSync(file('rows.json')) ? JSON.parse(readFileSync(file('rows.json'), 'utf8')) as Record<string, unknown>[] : []
  const post = (sender: string, content: string) => {
    const position = rows().length + 1
    writeFileSync(file('rows.json'), JSON.stringify([...rows(), { chat_id: '42', msg_id: String(1000 + position), sender_id: sender,
      sender_name: sender === '11' ? 'Owner' : 'Lin', msg_type_name: 'TEXT', content, position, create_time: Math.floor(Date.now() / 1000) }]))
  }
  if (!rows().length) post('12', 'Which edition of the manual?')
  const client = {
    async me() { return { account: 'default', region: 'feishu', hasLogin: true, userId: '11' } },
    async chats() { return [{ chatId: '42', type: 1, name: 'Lin' }] },
    async history(_chat: string, { start, count }: { start?: number; count: number }) {
      return start === undefined ? rows().slice(-count) : rows().slice(start - 1, start - 1 + count)
    },
    async messages(_chat: string, { limit }: { limit: number }) { return rows().slice(-limit) },
    async *listen({ signal }: { signal: AbortSignal }) { await new Promise(done => signal.addEventListener('abort', done)) },
    async send(_chat: string, { markdown }: { markdown: string }) {
      post('11', markdown)
      appendFileSync(file('sends.log'), markdown + '\n')
      if (readFileSync(file('answer'), 'utf8') === 'hangs') await new Promise(() => {})
      throw new Error('send_unconfirmed')
    },
    close() {},
  }
  const daemon = createSuperAgentDaemon({
    token, sourceAdapters: [createLarkAgentSource(() => client as never)],
    config: { owner: 'owner', stateDir: join(dir, 'state'), apiPort: 0, observeOnly: false },
  })
  return { daemon, url: await daemon.start() }
}

if (import.meta.main) console.log((await larkAgentCore(process.argv[2]!)).url)
