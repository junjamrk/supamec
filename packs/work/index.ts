import { immutableMap } from '../../core/sdk/collections.ts'
import { PeopleIndex } from './people-index.ts'
import { scenarioManifestSchema, type ScenarioPack } from '../../core/sdk/index.ts'

const manifest = scenarioManifestSchema.parse({
  protocol: 'supamec.scenario.v1', id: 'work', name: 'Work', author: 'SupaMec', version: '1.0.0',
  description: 'Conversations with people and groups on connected messaging sources.',
  trust: 'trusted-worker',
  worker: { kind: 'pack', entrypoint: 'index.ts', permissions: ['memory', 'outbound'] },
  sources: { reads: ['im.*'], brings: [] },
  sessions: [
    { kind: 'person', unit: 'per-counterpart-per-source', surface: 'builtin:conversation' },
    { kind: 'group', unit: 'per-stream', surface: 'builtin:conversation' },
  ],
  assistants: [], tools: { mcp: [] }, automations: [], skills: [],
  actions: [{ id: 'reply', audience: 'from-session', defaultLevel: 'ask', delivery: 'source', kind: 'reply' }],
})

export const workPack: ScenarioPack = {
  archivePlatforms: immutableMap<string, string>([
    ['feishu', 'Feishu'], ['slack', 'Slack'], ['telegram', 'Telegram'],
    ['dingtalk', 'DingTalk'], ['wechat', 'WeChat'], ['wecom', 'WeCom'],
  ]),
  createPeopleDirectory: host => new PeopleIndex(host),
  id: manifest.id, displayName: manifest.name, version: manifest.version, description: manifest.description, manifest,
}
