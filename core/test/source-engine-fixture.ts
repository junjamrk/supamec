import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TestContext } from 'node:test'
import { VirtualClock } from '../clock.ts'
import type { SourceAdapter } from '../connectors/source-adapter.ts'
import { createEngine } from '../main.ts'
import type { ModelPort, ModelRequest } from '../ports.ts'
import { InMemoryTestVault } from '../security/vault.ts'
import { loopbackClient } from './loopback.ts'

export const SOURCE_NOW = Date.parse('2026-12-05T04:00:00.000Z')

type Item = { id: string; evidence?: unknown }

/** The real engine with a source installed through the public API. Only the platform and the model are stand-ins. */
export async function sourceEngine(t: TestContext, adapter: SourceAdapter, answers: Record<string, unknown> = {}) {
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
        same_matter: 'none', answered: false, should_speak: false, ...answers,
      } })) })
    },
  }
  const dbPath = join(dir, 'state.sqlite')
  const engine = createEngine({
    connectors: {}, capabilities: [], clock, dbPath, apiPort: 0,
    security: { vault: new InMemoryTestVault() },
    sourceCatalog: { live: false, writeEnabled: false, adapters: [adapter] },
    personalAccess: { owner, token, canView: () => true },
    personalWorker: {
      owner,
      policy: { knowledgeEnabled: true, settings: () => ({ version: 'v2', privateEnabled: true }), canRead: () => true, readSource: async () => null },
      proactivity: { initialSyncMode: 'backfill' },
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
  const request = await loopbackClient(t)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  t.after(async () => { db.close(); await engine.stop(); rmSync(dir, { recursive: true, force: true }) })
  return {
    clock, db, owner, asked,
    async call(method: string, path: string, body?: unknown) {
      const response = await request(url + path, {
        method, headers: { 'X-Mec-Token': token, 'Content-Type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }),
      })
      return { status: response.status, body: await response.json().catch(() => null) as Record<string, unknown> | null }
    },
    /** Real timers and the reader's own promises both need a turn after the clock moves. */
    async settle(ms: number) {
      await clock.advanceBy(ms)
      for (let i = 0; i < 20; i++) await new Promise<void>(resolve => setImmediate(resolve))
    },
  }
}
