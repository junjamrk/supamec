import { z } from 'zod'

export const telegramVaultKey = 'telegram/session'
const peerId = z.string().regex(/^-?[1-9]\d{0,19}$/u)

export const telegramConfig = z.object({
  enabled: z.boolean().optional(),
  /** Broadcast channels are one-to-many feeds and are skipped unless requested. */
  includeBroadcastChannels: z.boolean().default(false),
  /** Chats never read, listed or archived. Marked peer ids, e.g. -1001234567890. */
  excludePeers: z.array(peerId).default([]),
}).strict()
export type TelegramConfig = z.infer<typeof telegramConfig>

export const telegramInstallation = z.object({
  format: z.literal('mtcute'),
  apiId: z.number().int().positive(),
  apiHash: z.string().regex(/^[a-f0-9]{32}$/u),
  session: z.string().min(1),
  userId: z.string().regex(/^[1-9]\d{0,19}$/u),
  label: z.string().max(256),
}).strict()
export type TelegramInstallation = z.infer<typeof telegramInstallation>
