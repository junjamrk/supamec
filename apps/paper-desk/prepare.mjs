import { readFileSync, writeFileSync } from 'node:fs'
import { catalogScenarioSchema } from '../../core/sdk/index.ts'
import { messagesFor } from '../../clients/supamec-web/public/i18n.js'

// The signed artifact contains all assets. No modules or translations are fetched by the guest.
export function buildPaperDesk(output) {
  const messages = messagesFor('paper_')
  const asset = name => readFileSync(new URL(name, import.meta.url), 'utf8')
  const html = asset('index.html')
    .replace('/* STYLE */', () => asset('desk.css'))
    .replace('/* STRINGS */', () => JSON.stringify(messages).replaceAll('<', '\\u003c'))
    .replace('/* SCRIPT */', () => asset('desk.js'))
  const resource = 'ui://paper-desk/index.html'
  const app = catalogScenarioSchema.parse({
    protocol: 'supamec.scenario.v1', id: 'paper-desk', version: '1.0.0', author: 'Paper Desk',
    name: messages.zh.title, description: messages.zh.description, trust: 'sandboxed-ui',
    sources: { reads: [], brings: [], observation: { protocol: 'observation.v1', pollIntervalMs: 60000 } },
    sessions: [{ kind: 'app', unit: 'per-installation', surface: resource }],
    assistants: [], tools: { mcp: [] }, automations: [], skills: [],
    actions: [{ id: 'limit-order', kind: 'order', audience: 'from-session', defaultLevel: 'ask', delivery: 'simulation' }],
    ui: { resource, html },
  })
  writeFileSync(output, JSON.stringify(app), { flag: 'wx', mode: 0o600 })
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw Error('Usage: node apps/paper-desk/prepare.mjs <output.json>')
  buildPaperDesk(process.argv[2])
}
