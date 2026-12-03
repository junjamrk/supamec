import { lstat, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Change, Conversation, Participant, Ref } from '../../domain.ts'
import { feishuId, feishuRef, normalizeFeishuRow } from './normalize.ts'
import type { FeishuContext } from './normalize.ts'

type Row = Record<string, unknown>
type Source = { row: Row, line: string, n: number }

async function rows(dir: string, filename: string): Promise<Source[]> {
  const body = await readFile(join(dir, filename), 'utf8')
  const result: Source[] = []
  for (const [i, line] of body.split(/\r?\n/u).entries()) {
    if (!line.trim()) continue
    try {
      // The recorder emits SQLite integers as unquoted JSON numeric literals.
      // Node 24 supplies source text even when the JS number has already rounded.
      const row: unknown = JSON.parse(line, (_key: string, v: unknown, ctx?: { source?: string }) =>
        typeof v === 'number' && !Number.isSafeInteger(v) && ctx?.source && /^-?\d+$/u.test(ctx.source) ? ctx.source : v)
      if (!row || Array.isArray(row) || typeof row !== 'object') throw new Error()
      result.push({ row: row as Row, line, n: i + 1 })
    } catch { throw new Error(`Invalid row at ${filename}:${i + 1}`) }
  }
  return result
}

function kindOf(value: unknown): Conversation['kind'] | undefined {
  switch (typeof value === 'string' ? value.toLowerCase() : value) {
    case 1: case '1': case 'p2p': case 'dm': return 'dm'
    case 2: case '2': case 'group': return 'group'
    case 'topic': return 'topic'
    case 'agent': return 'agent'
  }
}

type BundleOptions = { mirrorDir: string, outputDir: string, context: FeishuContext }

/** Input is the recorder directory containing messages.jsonl and chats.jsonl.
 * Output is a new private fixture directory consumed directly by ReplayConnector. */
export async function buildFeishuReplayBundle({ mirrorDir, outputDir, context }: BundleOptions) {
  if (!context.ownerId.trim() || !context.tenant.trim()) throw new Error('Require tenant and owner ID')
  const [messages, chats] = await Promise.all([rows(mirrorDir, 'messages.jsonl'), rows(mirrorDir, 'chats.jsonl')])
  const ownerRef = feishuRef(context, 'participant', context.ownerId)
  const people = new Map<Ref, Participant & { isOwner?: boolean }>([
    [ownerRef, { ref: ownerRef, displayName: context.ownerId, kind: 'human', isOwner: true }],
  ])
  const chatRows = new Map<string, Row>()
  for (const source of chats) {
    const id = feishuId(source.row.chat_id)
    if (!id || chatRows.has(id)) throw new Error(`Missing or duplicate chat ID at chats.jsonl:${source.n}`)
    chatRows.set(id, source.row)
  }
  const conversations = new Map<Ref, Conversation>()
  for (const { row } of messages) {
    const id = feishuId(row.chat_id)
    if (!id) continue // normalizeFeishuRow reports the line number below.
    const chat = chatRows.get(id)
    chatRows.set(id, { ...chat, chat_id: id, chat_type: chat?.chat_type ?? row.chat_type,
      chat_name: chat?.chat_name || chat?.name || row.chat_name })
  }
  for (const [id, chat] of chatRows) {
    const kind = kindOf(chat.chat_type)
    if (!kind) throw new Error('Unknown Feishu chat type in recorder input')
    const ref = feishuRef(context, 'conversation', id)
    const title = chat.chat_name || chat.name
    conversations.set(ref, { ref, title: typeof title === 'string' && title ? title : id, kind })
  }
  const events = new Map<Ref, { change: Change, position: bigint, line: string }>()
  for (const { row, line, n } of messages) {
    let change: Change
    try { change = normalizeFeishuRow(row, context) }
    catch { throw new Error(`Incomplete Feishu message at messages.jsonl:${n}`) }
    const previous = events.get(change.id)
    if (previous && previous.line !== line) throw new Error(`Conflicting message identity at messages.jsonl:${n}`)
    if (previous) continue
    // Keep the exact archival line private. In particular, do not reserialize rounded long IDs.
    change.raw = line
    const position = feishuId(row.position) ?? ''
    events.set(change.id, { change, line, position: /^\d+$/u.test(position) ? BigInt(position) : -1n })
    const existing = people.get(change.author)
    const name = row.msg_type_name === 'SYSTEM' ? '系统' : row.sender_name
    people.set(change.author, { ref: change.author,
      displayName: typeof name === 'string' && name ? name : existing?.displayName ?? feishuId(row.sender_id ?? row.from_id) ?? '系统',
      kind: change.authorKind, ...(change.isSelf ? { isOwner: true } : {}) })
  }
  const ordered = [...events.values()].sort((a, b) => {
    const cmp = a.change.occurredAt.localeCompare(b.change.occurredAt) || a.change.stream.localeCompare(b.change.stream)
    return cmp || (a.position < b.position ? -1 : a.position > b.position ? 1 : 0)
  })
  const probes = Object.fromEntries([...conversations.keys()].map(ref => [ref, { live: 'push', history: 'range', actions: {} }]))
  const target = resolve(outputDir)
  if (await lstat(target).then(() => true, (e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return false; throw e })) {
    throw new Error('Replay output directory already exists')
  }
  const temp = await mkdtemp(join(dirname(target), '.' + basename(target) + '-'))
  try {
    const files: Record<string, string> = {
      'changes.jsonl': ordered.map(x => JSON.stringify(x.change) + '\n').join(''),
      'conversations.json': JSON.stringify([...conversations.values()]) + '\n',
      'participants.json': JSON.stringify([...people.values()]) + '\n',
      'probe.json': JSON.stringify(probes) + '\n',
    }
    for (const [name, content] of Object.entries(files)) await writeFile(join(temp, name), content, { flag: 'wx', mode: 0o600 })
    await rename(temp, target)
  } finally { await rm(temp, { recursive: true, force: true }) }
  return { changes: events.size, conversations: conversations.size, participants: people.size }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mirrorDir, outputDir, tenant, ownerId, ...rest] = process.argv.slice(2)
  if (!mirrorDir || !outputDir || !tenant || !ownerId || rest.length) {
    console.error('Usage: node core/connectors/feishu/bundle.ts <mirror-dir> <new-fixture-dir> <tenant> <owner-id>')
    process.exitCode = 2
  } else {
    try { console.log(JSON.stringify(await buildFeishuReplayBundle({ mirrorDir, outputDir, context: { tenant, ownerId } }))) }
    catch (error) { console.error(error instanceof Error ? error.message : 'Bundle conversion failed'); process.exitCode = 1 }
  }
}
