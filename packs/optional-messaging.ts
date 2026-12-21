import { z } from 'zod'
import { slackConfig } from './slack/manifest.ts'
import { telegramConfig } from './telegram/manifest.ts'

const retiredPacks = ['slack', 'telegram']

// This is the only pre-load policy needed by the catalog. It does not import a
// provider, inspect the environment, read account data or construct a client.
export function isOptionalMessagingPack(id: string): boolean {
  return id === 'feishu' || id === 'im-ingress' || retiredPacks.includes(id)
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

export function explicitlyConfigured(value: unknown, kind: 'cli' | 'larkx'): boolean {
  const config = record(value)
  if (!config) return false
  if (config.enabled !== undefined) return config.enabled === true
  const fields = kind === 'cli' ? ['profile', 'appId', 'openId'] : ['account', 'home', 'userId']
  return fields.some(key => typeof config[key] === 'string' && config[key].trim())
    || Boolean(config.transport || (kind === 'cli' ? config.runner : config.client))
}

type Configs = Record<string, Record<string, unknown>>
type SourceSettings = {
  connectors?: Configs
  packs?: { config: Configs }
}

const repositoryList = z.array(z.string()).catch([])

function migrateMessagingSettings(current?: Configs, file?: Configs) {
  let connectors = current
  for (const id of retiredPacks) {
    const key = id + '.user'
    const scopes = [file?.[id], file?.[key], current?.[id], current?.[key]].filter(scope => scope !== undefined)
    if (!scopes.length) continue
    connectors = { ...connectors }
    delete connectors[id]
    const schema = id === 'slack' ? slackConfig : telegramConfig
    const parsed = z.array(schema).safeParse(scopes)
    if (!parsed.success) {
      connectors[key] = { enabled: false }
      continue
    }
    const merged = { ...(current?.[key] ?? current?.[id]) }
    if (parsed.data.some(scope => scope.enabled === false)) merged.enabled = false
    if (id === 'telegram' && scopes.some(scope => scope.includeBroadcastChannels === false)) {
      merged.includeBroadcastChannels = false
    }
    const excluded = parsed.data.flatMap(scope => 'excludePeers' in scope ? scope.excludePeers : scope.excludeConversations)
    if (excluded.length) merged[id === 'slack' ? 'excludeConversations' : 'excludePeers'] = [...new Set(excluded)]
    connectors[key] = merged
  }
  return connectors
}

// SourceService selects the first matching key. An alias or a host override
// must never hide a restriction stored under another key in the file.
function migrateSourceSettings(current: SourceSettings, file?: SourceSettings) {
  const connectors = migrateMessagingSettings(current.connectors, file?.connectors)
  const packConfigs = { ...current.packs?.config }
  // Leaving the list on the pack would also schedule the CLI capability.
  if (packConfigs.github?.repositories !== undefined) {
    const { repositories, ...other } = packConfigs.github
    if (Object.keys(other).length) packConfigs.github = other
    else delete packConfigs.github
  }
  const keys = ['github.user', 'github-read', 'github']
  const scopes = [file, current].flatMap(settings => [
    settings?.packs?.config.github, ...keys.map(key => settings?.connectors?.[key]),
  ])
  let repositories: string[] | undefined
  for (const scope of scopes) {
    if (scope?.repositories === undefined) continue
    const list = repositoryList.parse(scope.repositories)
    const allowed = new Set(list.map(repo => repo.toLowerCase()))
    repositories = repositories?.filter(repo => allowed.has(repo.toLowerCase())) ?? list
  }
  const disabled = repositories?.length === 0 || scopes.some(scope => scope?.enabled === false)
  if (repositories === undefined && !disabled) return { connectors, packConfigs }
  const source = keys.map(key => connectors?.[key]).find(Boolean)
  return {
    packConfigs,
    connectors: {
      ...connectors,
      'github.user': { ...source, repositories, ...(disabled && { enabled: false }) },
    },
  }
}

export function selectConfiguredPacks(options: SourceSettings & {
  enabled: readonly string[]
  file?: SourceSettings
  explicitList: boolean
  legacyTools?: unknown
  saved: ReadonlyMap<string, boolean>
}): { ids: string[], connectors?: Configs, packConfigs: Configs, notice?: string } {
  const ids = new Set(options.enabled)
  const { connectors, packConfigs } = migrateSourceSettings(options, options.file)
  const detected = record(record(options.legacyTools)?.detectedBinaries)
  const wizard = detected && ['coding', 'research', 'voice'].every(id => ids.has(id))
  for (const id of retiredPacks) {
    if (!ids.delete(id) || options.saved.get(id) === false) continue
    if (connectors?.[id + '.user']?.enabled !== false) ids.add('work')
  }
  if (wizard) ids.add('work')
  const config = connectors?.feishu
  const hasAccount = config?.enabled !== false &&
    (explicitlyConfigured(config?.cli, 'cli') || explicitlyConfigured(config?.larkx, 'larkx'))
  if (!options.explicitList) {
    // Prior daemon configs could specify an account without writing a pack list.
    if (hasAccount) ids.add('feishu')
    const ingress = connectors?.['im-ingress']
    if (ingress && ingress.enabled !== false && ['dingtalk', 'wechat'].some(platform => {
      const accounts = ingress[platform]
      return Array.isArray(accounts) ? accounts.length > 0 : Boolean(record(accounts))
    })) ids.add('im-ingress')
  }
  // Older init wizards wrote this entry merely because the binary was on PATH.
  // Keep the file intact. A stored owner choice or explicit account resolves it.
  let notice: string | undefined
  if (ids.has('feishu') && detected?.['lark-cli'] && !hasAccount && !options.saved.has('feishu')) {
    ids.delete('feishu')
    notice = 'Paused legacy auto-detected feishu pack. Configure connectors.feishu.cli or connectors.feishu.larkx and restart Core. No account was probed.'
  }
  return { ids: [...ids], connectors, packConfigs, notice }
}
