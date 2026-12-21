import { scenarioManifestSchema } from '../../core/sdk/index.ts'

export const githubScenario = scenarioManifestSchema.parse({
  protocol: 'supamec.scenario.v1', id: 'github', name: 'GitHub', author: 'SupaMec', version: '4.0.0',
  description: 'One review feed per connected GitHub account.',
  trust: 'trusted-worker',
  worker: { kind: 'pack', entrypoint: 'index.ts', permissions: ['tools', 'network', 'outbound'] },
  sources: { reads: ['github-read'], brings: ['github-read'] },
  sessions: [{ kind: 'connection', unit: 'per-connection', surface: 'builtin:review' }],
  assistants: [], tools: { mcp: [] }, automations: [], skills: [],
  actions: [{ id: 'review', audience: 'from-session', defaultLevel: 'ask', delivery: 'source', kind: 'review' }],
})
