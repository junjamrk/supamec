import { z } from 'zod'
import { defineConnectorManifest } from '../../core/sdk/index.ts'

export const telegramVaultKey = 'telegram/session'
const peerId = z.string().regex(/^-?[1-9]\d{0,19}$/u)

export const telegramConfig = z.object({
  enabled: z.boolean().optional(),
  /** Broadcast channels are one-to-many feeds and are skipped unless requested. */
  includeBroadcastChannels: z.boolean().default(false),
  /** Chats never read, listed or archived. Marked peer ids, e.g. -1001234567890. */
  excludePeers: z.array(peerId).default([]),
  /** Chats that may receive owner-approved sends. Empty keeps the connector read-only. */
  sendTargets: z.array(peerId).default([]),
}).strict()
export type TelegramConfig = z.infer<typeof telegramConfig>

export const telegramInstallation = z.object({
  apiId: z.number().int().positive(),
  apiHash: z.string().regex(/^[a-f0-9]{32}$/u),
  session: z.string().min(1),
  userId: z.string().regex(/^[1-9]\d{0,19}$/u),
  label: z.string().max(256),
}).strict()
export type TelegramInstallation = z.infer<typeof telegramInstallation>

export const telegramConnectorManifest = defineConnectorManifest({
  id: 'telegram',
  packId: 'telegram',
  packScope: 'dedicated',
  sourceIds: ['telegram'],
  name: 'Telegram',
  platform: 'telegram',
  summary: 'Reads your private chats, groups, supergroups and forum topics as your own Telegram account, through an MTProto session stored on this Mac.',
  access: {
    reads: [
      'Messages, replies, forum topics, edits and deletions in your dialogs',
      'Chat titles and sender ids',
      'Photo, file and link metadata attached to messages (not file contents)',
    ],
    writes: ['Messages you approve one by one, only to chats listed in sendTargets'],
    writeGate: 'owner_approval',
  },
  auth: {
    method: 'user_session',
    steps: [
      { id: 'api-credentials', title: 'Create Telegram API credentials',
        detail: 'Sign in at my.telegram.org → API development tools and create an application. Copy api_id and api_hash.',
        url: 'https://my.telegram.org/apps',
        fields: [
          { name: 'apiId', label: 'api_id', secret: false },
          { name: 'apiHash', label: 'api_hash', secret: true },
          { name: 'phone', label: 'Phone number with country code', secret: false, placeholder: '+44…' },
        ] },
      { id: 'code', title: 'Enter the login code',
        detail: 'Telegram sends a code to your other Telegram apps (or by SMS).',
        fields: [{ name: 'code', label: 'Login code', secret: true }] },
      { id: 'password', title: 'Two-step verification',
        detail: 'Only if your account has a cloud password.',
        fields: [{ name: 'password', label: 'Cloud password', secret: true }] },
    ],
    secrets: [{ vaultKey: telegramVaultKey, holds: 'api_id, api_hash and the MTProto session string' }],
  },
  capabilities: {
    live: 'push', history: 'range', initialHistoryDays: 90, actions: ['send'],
    nativeThreads: true, edits: true, deletions: true,
  },
  config: telegramConfig,
  privacy: {
    stores: ['Message text, senders, timestamps, reply and topic ids and attachment metadata in the local private archive',
      'The session string in the system keychain vault'],
    location: 'This Mac only',
    deletion: 'Disconnect logs the SupaMec session out at Telegram and deletes it from the vault. You can also end it under Settings → Devices in any Telegram app. It also erases every archived message, derived memory, clue and open loop that only this source contributed.',
    network: ['Telegram MTProto data centers, as your own account'],
  },
  risks: [
    'Automating a user account is subject to the Telegram Terms of Service; unusual activity can trigger limits or account bans. SupaMec only reads and never marks messages read.',
    'The session string grants full access to your account. It never leaves the vault and this Mac.',
  ],
})
