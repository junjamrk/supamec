// This is the only pre-load policy needed by the catalog. It does not import a
// provider, inspect the environment, read account data or construct a client.
export function isOptionalMessagingPack(id: string): boolean {
  return id === 'feishu' || id === 'im-ingress' || id === 'slack' || id === 'telegram'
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

export function selectConfiguredPacks(options: {
  enabled: readonly string[]
  connectors?: Record<string, Record<string, unknown>>
  explicitList: boolean
  legacyTools?: unknown
  saved: ReadonlyMap<string, boolean>
}): { ids: string[], notice?: string } {
  const ids = new Set(options.enabled)
  const config = options.connectors?.feishu
  const hasAccount = config?.enabled !== false &&
    (explicitlyConfigured(config?.cli, 'cli') || explicitlyConfigured(config?.larkx, 'larkx'))
  if (!options.explicitList) {
    // Prior daemon configs could specify an account without writing a pack list.
    if (hasAccount) ids.add('feishu')
    const ingress = options.connectors?.['im-ingress']
    if (ingress && ingress.enabled !== false && ['dingtalk', 'wechat'].some(platform => {
      const accounts = ingress[platform]
      return Array.isArray(accounts) ? accounts.length > 0 : Boolean(record(accounts))
    })) ids.add('im-ingress')
  }
  // Older init wizards wrote this entry merely because the binary was on PATH.
  // Keep the file intact. A stored owner choice or explicit account resolves it.
  const detected = record(record(options.legacyTools)?.detectedBinaries)
  if (ids.has('feishu') && detected?.['lark-cli'] && !hasAccount && !options.saved.has('feishu')) {
    ids.delete('feishu')
    return { ids: [...ids], notice: 'Paused legacy auto-detected feishu pack. Configure connectors.feishu.cli or connectors.feishu.larkx and restart Core. No account was probed.' }
  }
  return { ids: [...ids] }
}
