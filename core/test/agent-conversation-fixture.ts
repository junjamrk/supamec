import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { bootBrain } from './brain-daemon-fixture.ts'

/** How the stand-in behaves for one kind of message. `quote` replaces every line it cites. */
export interface Script {
  delayMs?: number
  /** Answers by message text. Anything not listed is a question that needs a reply. */
  labels?: Record<string, Record<string, string | boolean>>
  /** What it cites instead of the words of the message, the way an agent translates a line it was asked to quote. */
  quote?: string
  /** Cites the message correctly once the question says the earlier line was not found. */
  corrects?: boolean
  style?: { edited: string; principle: string }
  reply?: string | null
  risk?: string
  /** Whether the drafted reply leaves nothing owed. */
  settles?: boolean
}

/**
 * A stand-in for a logged-in Claude Code that takes its time, as the real one does. It is a program on PATH, so
 * everything between the source and the agent process is the production path.
 */
const program = `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2)
if (args.includes('--version')) { console.log('9.9.9 (Claude Code)'); process.exit(0) }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0) }
const request = JSON.parse(fs.readFileSync(0, 'utf8'))
const script = JSON.parse(fs.readFileSync(__dirname + '/script.json', 'utf8'))
const instruction = args[args.indexOf('--system-prompt') + 1]
fs.appendFileSync(__dirname + '/calls.jsonl', JSON.stringify({ instruction, ...request }) + '\\n')
const cite = text => script.quote && !(script.corrects && instruction.includes('was not found')) ? script.quote : text
let output
if (request.items) output = { items: request.items.map(item => {
  const line = JSON.parse(item.evidence)
  const own = !!line.ownerSpeaking
  const reusable_style = !!script.style && line.original === script.reply && line.edited === script.style.edited
  const labels = { reusable_style, needs_owner: !own, should_speak: !own, worth_knowing: false, commitment: false, answered: false,
    urgency: 'normal', same_matter: 'none', progress: 'unrelated', relation: 'none', ...script.labels?.[line.text] }
  const answers = {}, quotes = {}
  for (const [key, question] of Object.entries(request.questions)) {
    answers[key] = labels[key] ?? false
    if (question.quoteFor) quotes[key] = question.quoteFor.includes(String(answers[key])) ? [{ from: item.id, quote: cite(line.text) }] : []
    // The reviewer of a draft clears it by quoting what the draft rests on, never the draft itself.
    if (key === 'permitted' && answers[key] === true) quotes[key] = [{ from: request.background[0].id, quote: JSON.parse(request.background[0].evidence).text }]
  }
  return { id: item.id, answers, quotes }
}) }
else if (script.style && request.evidence?.edited === script.style.edited) output = { principles: [script.style.principle] }
else if (request.evidence?.text) {
  const drafting = instruction.includes('propose')
  output = { summary: request.evidence.text.slice(0, 40), quote: cite(request.evidence.text), dueAt: null,
    replyText: drafting ? script.reply === undefined ? '在共享目录里。' : script.reply : null, ...(drafting && { replyRisk: script.risk ?? 'clear', ...(args.join().includes('settles') && { settles: script.settles ?? false }) }) }
} else output = { findings: [] }
setTimeout(() => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false,
  usage: { input_tokens: 10, output_tokens: 5 }, structured_output: output })), script.delayMs ?? 0)
`

/** Core with one connected conversation and a logged-in agent program, on default settings. */
export async function agentConversation(t: TestContext, script: Script = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-program-'))
  const { PATH } = process.env
  process.env.PATH = dir + ':' + PATH
  t.after(() => { process.env.PATH = PATH; rmSync(dir, { recursive: true, force: true }) })
  writeFileSync(join(dir, 'claude'), program)
  chmodSync(join(dir, 'claude'), 0o755)
  const configure = (next: Script) => writeFileSync(join(dir, 'script.json'), JSON.stringify(next))
  configure(script)
  const core = await bootBrain(t, () => assertUnused())
  const { adapter, say } = core.conversation
  const delivered: string[] = []
  adapter.capabilities = { ...adapter.capabilities, send: true, realtime: true }
  // A delivery comes back on the source as the owner's own message, as it does on Slack.
  const source = adapter.connect(undefined as never) as unknown as { backfill(): Promise<{ items: { id: string }[] }> }
  Object.assign(source, {
    confirmHead: async (_target: unknown, row: { id: string }) => (await source.backfill()).items.at(-1)?.id === row.id,
    ownerDeliveryEnabled: true,
    probe: async () => ({ live: 'push', history: 'range', actions: { send: 'user' } }),
    write: async (_target: unknown, op: { text: string }) => {
      delivered.push(op.text)
      return { state: 'confirmed', receipt: say('owner', op.text) }
    },
  })
  await core.connectConversation()
  await core.api('/api/outbound/mode', { body: { liveWrites: true } })
  await core.api('/api/models/connections/uses', { method: 'PUT', body: {
    purpose: 'reading', selected: { kind: 'program', id: 'claude-code', model: '' }, subscriptionAcknowledged: true } })
  const calls = (): { instruction: string; evidence?: { text?: string }; items?: unknown[]; questions?: object }[] => {
    try { return readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) } catch { return [] }
  }
  const reading = (event: string) => core.store.rawDb.prepare('SELECT * FROM reading_items WHERE event=?').get(event)
  /** The conversation as the client opens it. */
  const session = async () => {
    const { sessions } = await core.api('/api/sessions') as { sessions: { id: string; kind: string }[] }
    return core.api('/api/sessions/' + encodeURIComponent(sessions.find(s => s.kind === 'person')!.id))
  }
  return { ...core, delivered, configure, calls, reading, session }
}

function assertUnused(): never { throw Error('the scripted reader is not connected in this fixture') }
