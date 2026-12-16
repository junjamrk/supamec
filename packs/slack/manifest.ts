import { z } from 'zod'
import { defineConnectorManifest } from '../../core/sdk/index.ts'

export const slackVaultKey = 'slack/installation'
export const slackReadScopes = [
  'channels:history', 'channels:read', 'groups:history', 'groups:read',
  'im:history', 'im:read', 'mpim:history', 'mpim:read', 'users:read',
] as const
export const slackWriteScope = 'chat:write'
export const slackUserEvents = ['message.channels', 'message.groups', 'message.im', 'message.mpim'] as const

const conversationId = z.string().regex(/^[CDG][A-Z0-9]{2,}$/u)
export const slackConfig = z.object({
  enabled: z.boolean().optional(),
  /** Conversations that may receive owner-approved sends. Empty keeps the connector read-only. */
  sendTargets: z.array(conversationId).default([]),
  /** Conversations never read, listed or archived. */
  excludeConversations: z.array(conversationId).default([]),
}).strict()
export type SlackConfig = z.infer<typeof slackConfig>

export const slackInstallation = z.object({
  teamId: z.string().regex(/^[TE][A-Z0-9]{2,}$/u),
  teamName: z.string().max(256),
  userId: z.string().regex(/^[UW][A-Z0-9]{2,}$/u),
  userName: z.string().max(256),
  userToken: z.string().regex(/^xoxp-[A-Za-z0-9-]+$/u),
  appToken: z.string().regex(/^xapp-[A-Za-z0-9-]+$/u),
  scopes: z.array(z.string().regex(/^[a-z:.]+$/u)),
}).strict()
export type SlackInstallation = z.infer<typeof slackInstallation>

/** Internal app manifest. Socket Mode apps cannot be listed in the public Slack Marketplace. */
export function slackAppManifest(options: { writes: boolean }) {
  return {
    display_information: {
      name: 'SupaMec',
      description: 'Private mirror of your own Slack conversations for your local SupaMec agent.',
    },
    oauth_config: { scopes: { user: [...slackReadScopes, ...(options.writes ? [slackWriteScope] : [])] } },
    settings: {
      event_subscriptions: { user_events: [...slackUserEvents] },
      interactivity: { is_enabled: false },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  }
}

export function slackAppCreationUrl(options: { writes: boolean }): string {
  return 'https://api.slack.com/apps?new_app=1&manifest_json=' + encodeURIComponent(JSON.stringify(slackAppManifest(options)))
}

export const slackConnectorManifest = defineConnectorManifest({
  id: 'slack',
  packId: 'slack',
  packScope: 'dedicated',
  sourceIds: ['slack'],
  name: 'Slack',
  platform: 'slack',
  summary: 'Reads the channels, private channels, group DMs and DMs you are a member of, as you, through a private Slack app you create in your workspace.',
  access: {
    reads: [
      'Messages, thread replies, edits and deletions in conversations you belong to',
      'Conversation names and member display names',
      'File and link metadata attached to messages (not file contents)',
    ],
    writes: ['Messages you approve one by one, only to conversations listed in sendTargets'],
    writeGate: 'owner_approval',
  },
  auth: {
    method: 'user_token',
    steps: [
      { id: 'create-app', title: 'Create your private Slack app',
        detail: 'Open the prefilled link, pick your workspace and create the app from the SupaMec manifest. The app stays internal to your workspace.',
        url: 'https://api.slack.com/apps?new_app=1' },
      { id: 'app-token', title: 'Create an app-level token',
        detail: 'Basic Information → App-Level Tokens → Generate, with the connections:write scope. It starts with xapp-.',
        fields: [{ name: 'appToken', label: 'App-level token (xapp-…)', secret: true }] },
      { id: 'user-token', title: 'Install to your workspace',
        detail: 'OAuth & Permissions → Install to Workspace. Copy the User OAuth Token. It starts with xoxp-. Your workspace admin may need to approve the app.',
        fields: [{ name: 'userToken', label: 'User OAuth token (xoxp-…)', secret: true }] },
    ],
    secrets: [{ vaultKey: slackVaultKey, holds: 'User OAuth token, app-level token, workspace and user ids' }],
  },
  capabilities: {
    live: 'push', history: 'range', initialHistoryDays: 90, actions: ['send'],
    nativeThreads: true, edits: true, deletions: true,
  },
  config: slackConfig,
  privacy: {
    stores: ['Message text, authors, timestamps, thread ids and attachment metadata in the local private archive',
      'Tokens in the system keychain vault'],
    location: 'This Mac only',
    deletion: 'Disconnect revokes the live session and deletes both tokens from the vault. Uninstall the Slack app in your workspace to invalidate them at Slack. It also erases every archived message, derived memory, clue and open loop that only this source contributed.',
    network: ['slack.com Web API with your user token', 'Slack Socket Mode WebSocket with the app-level token'],
  },
  risks: [
    'Workspace admins can restrict or audit custom apps; installing may require admin approval.',
    'Everything you can read in Slack becomes readable by your local agent and the model provider you configure.',
  ],
})
