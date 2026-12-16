import type { ScenarioPack } from '../../core/sdk/index.ts'
import { createSlackApi } from './api.ts'
import { SlackUserConnector } from './connector.ts'
import { slackConfig } from './manifest.ts'
import { createSlackSetup, readSlackInstallation, type SlackApiFactory } from './setup.ts'

export { slackConnectorManifest } from './manifest.ts'

/** Slack as the owner's own user session: Web API history plus Socket Mode live events. */
export function createSlackPack(options: { api?: SlackApiFactory } = {}): ScenarioPack {
  const api = options.api ?? createSlackApi
  return {
    id: 'slack',
    displayName: 'Slack',
    version: '1.0.0',
    description: 'Your Slack conversations through a private Slack app you own.',
    connectors: [{ id: 'slack', displayName: 'Slack', kind: 'im', requireExplicitMount: true }],
    connectorSetups: [createSlackSetup(api)],
    createRuntimeConnectors(ctx) {
      // Only the live daemon (or an injected fake API) may contact Slack.
      if (ctx.enabledInConfig === false || !ctx.vault || (!ctx.liveCliMode && !options.api)) return
      const installation = readSlackInstallation(ctx.vault)
      if (!installation) return
      const connector = new SlackUserConnector({
        installation, config: slackConfig.parse(ctx.connectorConfig ?? {}), api: api(installation),
        owner: ctx.owner, writeEnabled: ctx.writeEnabled,
      })
      return { connectors: { slack: connector } }
    },
  }
}

export const slackPack = createSlackPack()
