import { z } from 'zod'

export const slackVaultKey = 'slack/installation'
export const slackReadScopes = [
  'channels:history', 'channels:read', 'groups:history', 'groups:read',
  'im:history', 'im:read', 'mpim:history', 'mpim:read', 'users:read',
] as const
export const slackWriteScope = 'chat:write'
export const slackUserEvents = ['message.channels', 'message.groups', 'message.im', 'message.mpim'] as const

export const conversationId = z.string().regex(/^[CDG][A-Z0-9]{2,63}$/u)
export const slackConfig = z.object({
  enabled: z.boolean().optional(),
  /** Excluded from discovery, history, live events and delivery. */
  excludeConversations: z.array(conversationId).default([]),
}).strict()
export type SlackConfig = z.infer<typeof slackConfig>

const accountLabel = z.string().max(256).refine(value => !/(?:xoxp|xapp)-/iu.test(value))
export const slackInstallation = z.object({
  teamId: z.string().regex(/^[TE][A-Z0-9]{2,}$/u),
  teamName: accountLabel,
  userId: z.string().regex(/^[UW][A-Z0-9]{2,}$/u),
  userName: accountLabel,
  userToken: z.string().regex(/^xoxp-[A-Za-z0-9-]+$/u),
  appToken: z.string().regex(/^xapp-[A-Za-z0-9-]+$/u),
  scopes: z.array(z.string().regex(/^[a-z0-9:._-]+$/u)),
}).strict()
export type SlackInstallation = z.infer<typeof slackInstallation>

/** Internal app manifest. Socket Mode apps cannot be listed in the public Slack Marketplace. */
export function slackAppManifest(options: { writes: boolean }) {
  return {
    display_information: {
      name: 'SupaMec',
      description: 'Read your Slack conversations and send messages as you with your authorization.',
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
