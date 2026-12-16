import type { ScenarioPack } from '../../core/sdk/index.ts'
import { createTelegramApi, type TelegramApi } from './api.ts'
import { TelegramUserConnector } from './connector.ts'
import { type TelegramInstallation, telegramConfig } from './manifest.ts'
import { createTelegramSetup, readTelegramInstallation, type TelegramLoginFactory } from './setup.ts'

export { telegramConnectorManifest } from './manifest.ts'

/** Telegram as the owner's own MTProto user session: dialog history plus live updates. */
export function createTelegramPack(options: { api?: (install: TelegramInstallation) => TelegramApi, login?: TelegramLoginFactory } = {}): ScenarioPack {
  const api = options.api ?? createTelegramApi
  return {
    id: 'telegram',
    displayName: 'Telegram',
    version: '1.0.0',
    description: 'Your Telegram chats through your own account session.',
    connectors: [{ id: 'telegram', displayName: 'Telegram', kind: 'im', requireExplicitMount: true }],
    connectorSetups: [createTelegramSetup(options.login)],
    createRuntimeConnectors(ctx) {
      // Only the live daemon (or an injected fake API) may contact Telegram.
      if (ctx.enabledInConfig === false || !ctx.vault || (!ctx.liveCliMode && !options.api)) return
      const installation = readTelegramInstallation(ctx.vault)
      if (!installation) return
      const connector = new TelegramUserConnector({
        installation, config: telegramConfig.parse(ctx.connectorConfig ?? {}), api: api(installation),
        owner: ctx.owner, writeEnabled: ctx.writeEnabled,
      })
      return { connectors: { telegram: connector } }
    },
  }
}

export const telegramPack = createTelegramPack()
