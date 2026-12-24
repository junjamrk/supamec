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

export function hasTelegramRuntime() {
  try {
    const entry = new URL(import.meta.resolve('@mtcute/node'))
    return entry.protocol === 'file:' && statSync(entry, { throwIfNoEntry: false })?.isFile() === true
  } catch { return false }
}

/** F8: Structured `@mtcute/node` setup helper reporting install status and non-terminal install guidance. */
export function telegramRuntimeStatus() {
  const installed = hasTelegramRuntime()
  return {
    packageName: '@mtcute/node',
    installed,
    installCommand: 'npm install --no-save @mtcute/node',
    hint: installed
      ? 'Telegram runtime (@mtcute/node) is ready.'
      : 'Install optional dependency @mtcute/node to enable native Telegram user sessions.',
  }
}

export const TELEGRAM_SOURCE_DECLARATION: NonNullable<SourceAdapter['declaration']> = {
  id: 'telegram.user',
  platform: 'telegram',
  name: 'Telegram',
  version: '1.0.0',
  origin: 'builtin',
  transport: 'builtin_connector',
  configFields: [
    { key: 'apiId', label: 'Telegram api_id', kind: 'secret', required: true, secret: true },
    { key: 'apiHash', label: 'Telegram api_hash', kind: 'secret', required: true, secret: true },
    { key: 'phone', label: 'Phone number with country code', kind: 'secret', required: true, secret: true, placeholder: '+44…' },
  ],
  itemSchema: {
    idField: 'id',
    statusField: 'status',
    refField: 'ref',
    titleField: 'title',
    bodyField: 'text',
    occurredAtField: 'occurredAt',
  },
  risk: {
    level: 'high',
    readOnly: false,
    allowedDomains: [],
    identityMode: 'owner',
    note: 'Uses your personal Telegram account. Frequent or unwanted messages can lead to limits or a permanent ban.',
  },
  trusted: true,
  localOnly: false,
  sessionProjection: {
    unit: 'per-stream',
    surface: 'builtin:conversation',
    supportsOutboundReply: true,
    supportedActions: ['send'],
  },
}

export function createTelegramSource(options: TelegramSourceOptions = {}): SourceAdapter {
  return defineSource({
    id: 'telegram.user', platform: 'telegram', connectorId: 'telegram', name: 'Telegram', identity: 'owner',
    capabilities: { history: true, realtime: true, send: true, media: true },
    risk: { level: 'high', note: 'Uses your personal Telegram account. Frequent or unwanted messages can lead to limits or a permanent ban.' },
    trusted: true,
    localOnly: false,
    declaration: TELEGRAM_SOURCE_DECLARATION,
    ...(!options.login && !hasTelegramRuntime() && { missingDependency: '@mtcute/node' }),
    setup: createTelegramSetup(options.login),
    connect: ctx => connect(ctx, options.api),
  })
}
