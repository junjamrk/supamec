import { profileName } from '../../adapters/lark-read-fields.ts'
import { formatRef } from '../../domain.ts'
import type { WriteResult } from '../../ports.ts'

const openChatIdPattern = /^oc_[A-Za-z0-9_]+$/u
const numericChatIdPattern = /^[1-9]\d{0,31}$/u
const openMessageIdPattern = /^om_[A-Za-z0-9_-]+$/u
const controlOrSpacePattern = /[\s\x00-\x1f\x7f]/u
const fallbackReadbackLimit = 20

export class FeishuPermissionError extends Error {
  readonly code = 'permission_denied' as const

  constructor(message = 'Feishu write permission denied') {
    super(message)
    this.name = 'FeishuPermissionError'
  }
}

export function isPermissionError(error: unknown): boolean {
  if (error instanceof FeishuPermissionError) return true
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  return (error as { code: unknown }).code === 'permission_denied'
}

export function isOpenChatId(value: string): boolean {
  return openChatIdPattern.test(value)
}

export function isNumericChatId(value: string): boolean {
  return numericChatIdPattern.test(value)
}

export function isOpenMessageId(value: string): boolean {
  return openMessageIdPattern.test(value)
}

export interface FallbackCommand {
  command: 'lark-cli'
  args: string[]
}

export interface FallbackSendInput {
  openChatId: string
  text: string
  idempotencyKey: string
  profile?: string
  replyMessageId?: string
  inThread?: boolean
}

export interface FallbackWriteInput extends FallbackSendInput {
  tenant: string
}

export interface FallbackMessage {
  messageId: string
  isSelf: boolean
  text?: string
  chatId?: string
}

export interface FeishuFallbackClient {
  send(input: FallbackSendInput): Promise<{ messageId?: string }>
  recentMessages(openChatId: string, limit: number): Promise<readonly FallbackMessage[]>
}

function assertValidFallbackInput(input: FallbackSendInput): void {
  if (typeof input.openChatId !== 'string' || !openChatIdPattern.test(input.openChatId)) {
    throw new TypeError('Invalid Feishu openChatId')
  }
  if (input.profile !== undefined && !profileName.safeParse(input.profile).success) {
    throw new TypeError('Invalid lark-cli profile name')
  }
  if (input.replyMessageId !== undefined && (typeof input.replyMessageId !== 'string' || !openMessageIdPattern.test(input.replyMessageId))) {
    throw new TypeError('Invalid Feishu replyMessageId')
  }
  if (typeof input.text !== 'string' || input.text.length === 0 || input.text.includes('\0')) {
    throw new TypeError('Fallback text must be non-empty without NUL bytes')
  }
  if (
    typeof input.idempotencyKey !== 'string' ||
    input.idempotencyKey.length === 0 ||
    input.idempotencyKey.length > 50 ||
    input.idempotencyKey.startsWith('-') ||
    controlOrSpacePattern.test(input.idempotencyKey)
  ) {
    throw new TypeError('Invalid Feishu fallback idempotency key')
  }
}

function assertValidTenant(tenant: string): void {
  if (typeof tenant !== 'string' || tenant.length === 0 || controlOrSpacePattern.test(tenant)) {
    throw new TypeError('Invalid tenant')
  }
}

function validReceiptId(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || controlOrSpacePattern.test(value)) return undefined
  return value
}

/**
 * RFC 7.8: write-side lark-cli argv stays exclusively in this module, outside core/adapters/commands.ts.
 * Uses --idempotency-key to match lark-cli im +messages-send (max 50 chars).
 */
export function buildFallbackSendCommand(input: FallbackSendInput): FallbackCommand {
  assertValidFallbackInput(input)
  const args: string[] = []
  if (input.profile !== undefined) args.push(`--profile=${input.profile}`)
  if (input.replyMessageId !== undefined) {
    args.push('im', '+messages-reply', '--message-id', input.replyMessageId, '--text', input.text)
    if (input.inThread) args.push('--reply-in-thread')
  } else {
    args.push('im', '+messages-send', '--chat-id', input.openChatId, '--text', input.text)
  }
  args.push('--idempotency-key', input.idempotencyKey, '--as', 'user', '--format', 'json')
  return { command: 'lark-cli', args }
}

export function feishuChatDeeplink(chatId: string): string {
  if (openChatIdPattern.test(chatId)) {
    return `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
  }
  if (numericChatIdPattern.test(chatId)) {
    return `https://applink.feishu.cn/client/chat/open?chatId=${encodeURIComponent(chatId)}`
  }
  throw new TypeError('Invalid Feishu chat ID')
}

export async function reconcileFallbackMessage(
  client: Pick<FeishuFallbackClient, 'recentMessages'>,
  openChatId: string,
  receiptId: string | undefined,
  tenant: string,
): Promise<WriteResult> {
  if (!openChatIdPattern.test(openChatId)) throw new TypeError('Invalid Feishu openChatId')
  assertValidTenant(tenant)
  const verifiedId = validReceiptId(receiptId)
  if (!verifiedId) return { state: 'unknown', degraded: true }
  let rows: readonly FallbackMessage[]
  try {
    rows = await client.recentMessages(openChatId, fallbackReadbackLimit)
  } catch {
    // Once send has been invoked, readback errors cannot prove the send was rejected.
    return { state: 'unknown', degraded: true }
  }
  const matches = rows.filter(
    row => row.messageId === verifiedId && row.isSelf === true && (row.chatId === undefined || row.chatId === openChatId),
  )
  if (matches.length !== 1) return { state: 'unknown', degraded: true }
  return {
    state: 'confirmed',
    receipt: formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: verifiedId }),
    degraded: true,
  }
}

export async function submitFallbackWrite(
  client: FeishuFallbackClient,
  input: FallbackWriteInput,
): Promise<{ result: WriteResult, receiptId?: string }> {
  assertValidFallbackInput(input)
  assertValidTenant(input.tenant)
  const payload: FallbackSendInput = {
    openChatId: input.openChatId,
    text: input.text,
    idempotencyKey: input.idempotencyKey,
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
    ...(input.replyMessageId !== undefined ? { replyMessageId: input.replyMessageId } : {}),
    ...(input.inThread !== undefined ? { inThread: input.inThread } : {}),
  }
  let receipt: { messageId?: string }
  try {
    receipt = await client.send(payload)
  } catch (error) {
    return { result: { state: isPermissionError(error) ? 'denied' : 'unknown', degraded: true } }
  }
  const receiptId = validReceiptId(receipt?.messageId)
  if (!receiptId) return { result: { state: 'unknown', degraded: true } }
  const result = await reconcileFallbackMessage(client, input.openChatId, receiptId, input.tenant)
  return { result, receiptId }
}

export async function executeFallbackWrite(
  client: FeishuFallbackClient,
  input: FallbackWriteInput,
): Promise<WriteResult> {
  return (await submitFallbackWrite(client, input)).result
}
