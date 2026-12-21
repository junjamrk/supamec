import { statSync } from 'node:fs'
import {
  ConnectorSetupError, defineSource, type SourceAdapter, type SourceContext, type UserSessionConnector,
} from '../../core/sdk/index.ts'
import { reduceTelegramError, type TelegramApi } from './api.ts'
import { TelegramUserConnector } from './connector.ts'
import { type TelegramInstallation, telegramConfig } from './manifest.ts'
import { connectTelegram } from './mtcute.ts'
import { createTelegramSetup, readTelegramInstallation, type TelegramLoginFactory } from './setup.ts'

export type { TelegramApi } from './api.ts'
export type { TelegramLoginFactory } from './setup.ts'

interface TelegramSourceOptions {
  api?: (installation: TelegramInstallation) => TelegramApi
  login?: TelegramLoginFactory
}

function connect(ctx: SourceContext, api?: TelegramSourceOptions['api']): UserSessionConnector {
  const config = telegramConfig.safeParse(ctx.config ?? {})
  if (!config.success || config.data.enabled === false || (!ctx.live && !api) || !ctx.owner?.trim()) {
    throw new Error('Telegram source is disabled or not configured')
  }
  const installation = readTelegramInstallation(ctx.vault)
  if (!installation) throw new ConnectorSetupError(409, 'Reconnect your Telegram account.')
  const options = {
    installation, config: config.data, owner: ctx.owner, writeEnabled: ctx.writeEnabled,
    now: () => ctx.clock.now().getTime(),
    isCurrent: () => {
      const current = readTelegramInstallation(ctx.vault)
      return current?.userId === installation.userId && current.session === installation.session &&
        current.apiId === installation.apiId && current.apiHash === installation.apiHash
    },
  }
  if (!api) return connectTelegram(options)
  try { return new TelegramUserConnector({ ...options, api: api(installation) }) }
  catch (error) { throw reduceTelegramError(error) }
}

function hasTelegramRuntime() {
  try {
    const entry = new URL(import.meta.resolve('@mtcute/node'))
    return entry.protocol === 'file:' && statSync(entry, { throwIfNoEntry: false })?.isFile() === true
  } catch { return false }
}

export function createTelegramSource(options: TelegramSourceOptions = {}): SourceAdapter {
  return defineSource({
    id: 'telegram.user', platform: 'telegram', connectorId: 'telegram', name: 'Telegram', identity: 'owner',
    capabilities: { history: true, realtime: true, send: true, media: true },
    risk: { level: 'high', note: 'Uses your personal Telegram account. Frequent or unwanted messages can lead to limits or a permanent ban.' },
    ...(!options.login && !hasTelegramRuntime() && { missingDependency: '@mtcute/node' }),
    setup: createTelegramSetup(options.login),
    connect: ctx => connect(ctx, options.api),
  })
}
