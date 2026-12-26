import { ConnectorSetupError, defineSource, type SourceAdapter, type SourceContext } from '../../core/sdk/index.ts'
import { createSlackApi, type SlackApi } from './api.ts'
import { SlackUserConnector } from './connector.ts'
import { slackConfig, slackReadScopes, slackVaultKey } from './manifest.ts'
import { createSlackSetup, readSlackInstallation, type SlackApiFactory } from './setup.ts'

export type { SlackApi, SlackEnvelope } from './api.ts'
export type { SlackApiFactory } from './setup.ts'

function connectSlack(context: SourceContext, api?: SlackApiFactory) {
  const config = slackConfig.safeParse(context.config ?? {})
  if (!config.success || config.data.enabled === false || !context.owner.trim() || (!api && !context.live)) {
    throw new Error('Slack authorization unavailable')
  }
  const installation = readSlackInstallation(context.vault)
  if (!installation || !slackReadScopes.every(scope => installation.scopes.includes(scope))) {
    try {
      if (context.vault.hasSecret(slackVaultKey)) context.vault.deleteSecret(slackVaultKey)
    } catch { throw new ConnectorSetupError(503, 'Could not clear the Slack connection.') }
    throw new ConnectorSetupError(401, 'Reconnect Slack to authorize this account.')
  }
  let client: SlackApi
  try { client = (api ?? createSlackApi)({ userToken: installation.userToken, appToken: installation.appToken }) }
  catch { throw new Error('Slack client unavailable') }
  return new SlackUserConnector({
    installation, api: client, config: config.data, owner: context.owner, writeEnabled: context.writeEnabled,
    now: () => context.clock.now().getTime(),
    current: () => {
      const active = readSlackInstallation(context.vault)
      return active?.userToken === installation.userToken && active.appToken === installation.appToken &&
        active.teamId === installation.teamId && active.userId === installation.userId &&
        JSON.stringify(active.scopes) === JSON.stringify(installation.scopes)
    },
  })
}

export const SLACK_SOURCE_DECLARATION: NonNullable<SourceAdapter['declaration']> = {
  id: 'slack.user',
  platform: 'slack',
  name: 'Slack',
  version: '1.0.0',
  origin: 'builtin',
  transport: 'builtin_connector',
  configFields: [
    {
      key: 'oauth',
      label: 'Sign in with Slack (OAuth2 PKCE)',
      kind: 'oauth2_pkce',
      required: false,
      secret: true,
      oauth2: {
        authorizationEndpoint: 'https://slack.com/oauth/v2/authorize',
        tokenEndpoint: 'https://slack.com/api/oauth.v2.access',
        revocationEndpoint: 'https://slack.com/api/auth.revoke',
        scopes: [...slackReadScopes, 'chat:write'],
        codeChallengeMethod: 'S256',
        redirectMode: 'loopback',
        extraAuthParams: {
          user_scope: [...slackReadScopes, 'chat:write'].join(','),
        },
      },
    },
    { key: 'appToken', label: 'App-level token (xapp-…)', kind: 'secret', required: true, secret: true, placeholder: 'xapp-' },
    { key: 'userToken', label: 'User OAuth token (xoxp-…)', kind: 'secret', required: true, secret: true, placeholder: 'xoxp-' },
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
    level: 'low',
    readOnly: false,
    allowedDomains: ['slack.com', 'wss-primary.slack.com'],
    identityMode: 'oauth_user',
    note: 'A private Slack app reads your conversations and can send as you when granted chat:write.',
  },
  trusted: true,
  localOnly: false,
  sessionProjection: {
    unit: 'per-stream',
    surface: 'builtin:conversation',
    supportsOutboundReply: true,
    supportedActions: ['send', 'reply'],
  },
}

export function createSlackSource(api?: SlackApiFactory): SourceAdapter {
  return defineSource({
    id: 'slack.user', platform: 'slack', connectorId: 'slack', name: 'Slack', identity: 'owner',
    capabilities: { history: true, realtime: true, send: true, media: false },
    risk: { level: 'low', note: 'A private Slack app reads your conversations and can send as you when granted chat:write.' },
    trusted: true,
    localOnly: false,
    declaration: SLACK_SOURCE_DECLARATION,
    setup: createSlackSetup(api),
    connect: context => connectSlack(context, api),
  })
}
