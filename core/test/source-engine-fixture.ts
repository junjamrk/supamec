import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import type { TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { VirtualClock } from '../clock.ts'
import { CoreContext } from '../context.ts'
import type { SourceAdapter } from '../connectors/source-adapter.ts'
import { createEngine } from '../main.ts'
import type { Ref } from '../domain.ts'
import type { ModelPort, ModelRequest } from '../ports.ts'
import type { DecisionRequest } from '../reading/decision.ts'
import type { DecisionResult, ReadingModels } from '../reading/models.ts'
import type { Judgment } from '../reading/rubric.ts'
import { InMemoryTestVault } from '../security/vault.ts'
import { loopbackClient } from './loopback.ts'

export const SOURCE_NOW = Date.parse('2026-12-05T04:00:00.000Z')

type Item = { id: string; evidence?: unknown }

/** The real engine with a source installed through the public API. Only the platform and the model are stand-ins. */
export async function sourceEngine(t: TestContext, adapter: SourceAdapter, opts: {
  /** What the reader concludes about a message, where it differs from "nothing to do". */
  answers?: (id: string) => Record<string, unknown>
  alerts?: boolean
  /** What the owner's own agent concludes about an item of a declared source. */
  judge?: (evidence: string) => Partial<Judgment>
} = {}) {
  // The engine's own housekeeping runs on real intervals. Tests step them instead of sleeping.
  t.mock.timers.enable({ apis: ['setInterval'] })
  const dir = mkdtempSync(join(tmpdir(), 'mec-source-engine-'))
  const clock = new VirtualClock(new Date(SOURCE_NOW).toISOString())
  const owner = 'owner_test', token = 'source-engine-token-1'
  const asked: Array<{ sensitivity: string; stage?: string; ids: string[] }> = []
  const model: ModelPort = {
    model: 'mock-reader',
    async generate<T>(req: ModelRequest<T>): Promise<T> {
      const items = (JSON.parse(req.context) as { items?: Item[] }).items ?? []
      asked.push({ sensitivity: req.sensitivity, stage: req.usageContext?.stage, ids: items.map(i => i.id) })
      if (req.usageContext?.stage === 'deep') return req.output.parse({ summary: 's', quote: 'q', dueAt: null, replyText: null })
      return req.output.parse({ items: items.map(({ id }) => ({ id, answers: {
        needs_owner: false, worth_knowing: false, commitment: false, urgency: 'normal',
        same_matter: 'none', answered: false, should_speak: false, ...opts.answers?.(id),
      } })) })
    },
  }
  const judged: string[] = []
  const context = new CoreContext()
  const dbPath = join(dir, 'state.sqlite')
  const engine = createEngine({
    context, connectors: {}, capabilities: [], clock, dbPath, apiPort: 0,
    security: { vault: new InMemoryTestVault() },
    sourceCatalog: { live: false, writeEnabled: false, adapters: [adapter] },
    personalAccess: { owner, token, canView: () => true },
    personalWorker: {
      owner,
      policy: { knowledgeEnabled: true, settings: () => ({ version: 'v2', privateEnabled: true }), canRead: () => true, readSource: async () => null },
      proactivity: { initialSyncMode: 'backfill', ...(opts.alerts && { alertDelivery: 'native' as const }) },
      ...(opts.alerts && { onProactiveDecision: () => {} }),
      outbound: { connector: { async write() { return { state: 'unsupported' as const } }, async reconcile() { return { state: 'unknown' as const } } } as never, observeOnly: true },
      chatIntake: { model },
      chief: {
        defaultProject: 'P',
        model: {
          model: 'mock-chief',
          async turn() {
            return { text: 'ok', toolCalls: [], model: 'mock-chief', latencyMs: 1,
              usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 } }
          },
        },
      },
    },
  })
  const url = await engine.start()
  if (opts.judge) {
    const judge = opts.judge
    // Stands in for the owner's agent program, which is not installed here.
    context.services.readingModels = {
      async decide(request: DecisionRequest) {
        const answers = Object.fromEntries(request.items.map(({ id, evidence }) => {
          judged.push(evidence)
          const verdict: Judgment = { needs_owner: false, worth_knowing: false, commitment: false, urgency: 'normal', same_matter: 'none', answered: false, should_speak: false, ...judge(evidence) }
          return [id, Object.fromEntries(Object.entries(verdict).map(([key, value]) => [key, typeof value === 'boolean' ? { type: 'boolean', value } : { type: 'choice', choice: value }]))]
        }))
        return { status: 'answered', answers } as unknown as DecisionResult
      },
      close() {},
    } as unknown as ReadingModels
  }
  const request = await loopbackClient(t)
  const db = new DatabaseSync(dbPath)
  t.after(async () => { db.close(); await engine.stop(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await request(url + path, {
      method, headers: { 'X-Mec-Token': token, 'Content-Type': 'application/json', ...headers }, ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    return { status: response.status, body: await response.json().catch(() => null) as Record<string, unknown> | null }
  }
  let heartbeat: { locked: boolean } | undefined
  const beat = async () => { if (heartbeat) await call('POST', '/api/presence', { ...heartbeat, idleSeconds: 0, canNotify: true, frontApp: 'Finder' }) }
  return {
    clock, db, owner, asked, judged,
    call,
    /** A tool the chief calls, over the MCP server its agent program is connected to. */
    async tool(name: string, args: Record<string, unknown>) {
      const client = new Client({ name: 'chief', version: '1.0.0' })
      await client.connect(new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
        fetch: request, requestInit: { headers: { Authorization: 'Bearer ' + token, 'X-Mec-Token': token } },
      }))
      try {
        const result = await client.callTool({ name, arguments: args })
        return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
      } finally { await client.close() }
    },
    /** The reader's agent has read a message and proposes a reply. This source cannot send, so its sender is then waiting for the owner. */
    async propose(message: string, replyText: string) {
      const row = db.prepare('SELECT source, member, version, event, stream FROM reading_items WHERE event LIKE ?').get('%' + message)!
      await context.services.readingDraft!({ owner, connector: String(row.source), member: row.member as Ref, stream: row.stream as Ref,
        version: String(row.version), event: row.event as Ref, rev: undefined, receivedAt: clock.now().getTime(), replyText, replyRisk: 'clear',
        model: 'mock-reader', needsOwner: true })
    },
    /** What both clients do: connect, then send the owner's one answer about recent history. */
    async connect(id: string, history: 'approved' | 'declined') {
      assert.equal((await call('POST', `/api/sources/${id}/install`, {})).status, 200)
      assert.equal((await call('POST', `/api/sources/${id}/history-consent`, { decision: history })).status, 200)
    },
    /** The owner allows asking in the installed source's only conversation. */
    async askIn(kind: 'person' | 'group') {
      const { sessions } = (await call('GET', '/api/sessions')).body as { sessions: Array<{ id: string; kind: string }> }
      const { id } = sessions.find(row => row.kind === kind)!
      await call('PATCH', '/api/sessions/' + encodeURIComponent(id), { level: 'ask' })
      return id
    },
    /** What an open Mac client receives, until the test ends. */
    async listen() {
      const alerts: Array<{ kind: string; sessionId?: string }> = []
      const abort = new AbortController()
      const stream = await request(url + '/api/events', { headers: { 'X-Mec-Token': token }, signal: abort.signal })
      t.after(() => abort.abort())
      void (async () => {
        let text = ''
        for await (const chunk of Readable.fromWeb(stream.body as never)) {
          text += Buffer.from(chunk as Uint8Array).toString()
          for (const frame of text.split('\n\n').slice(0, -1)) {
            if (frame.includes('event: session.alert')) alerts.push(JSON.parse(frame.split('data: ')[1]!) as { kind: string })
          }
          text = text.slice(text.lastIndexOf('\n\n') + 2)
        }
      })().catch(() => {})
      return alerts
    },
    /** The Mac client's heartbeat. It repeats as time passes, as the real one does. */
    async presence(state: { locked: boolean }) { heartbeat = state; await beat() },
    /** Real timers and the reader's own promises both need a turn after the clock moves. */
    async settle(ms: number) {
      for (let left = ms; left > 0; left -= 20_000) {
        const step = Math.min(left, 20_000)
        await clock.advanceBy(step)
        await beat()
        t.mock.timers.tick(step)
        for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve))
      }
    },
  }
}
