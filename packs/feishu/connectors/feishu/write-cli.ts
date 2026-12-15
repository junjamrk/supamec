import { spawn } from 'node:child_process'
import { createFeishuCommands } from '../../adapters/commands.ts'
import { commandFor, type Result, type Runner } from '../../adapters/commands.ts'
import { profileName } from '../../adapters/lark-read-fields.ts'
import {
  buildFallbackSendCommand,
  FeishuPermissionError,
  isOpenChatId,
  isOpenMessageId,
} from './fallback.ts'
import type { FallbackMessage, FallbackSendInput, FeishuFallbackClient } from './fallback.ts'
import type { FeishuWriteTransport } from './write-types.ts'

const CLI_WRITE_TIMEOUT_MS = 12_000
const CLI_WRITE_MAX_BYTES = 2 * 1024 * 1024

function runWriteProcess(command: string, args: readonly string[]): Promise<Result> {
  return new Promise(resolve => {
    const child = spawn(command, args, {
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BYTEDCLI_NO_AUTO_UPGRADE: '1' },
    })
    const stop = () => {
      if (!child.pid) return
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL')
      }
    }
    let size = 0
    let overflow = false
    let timedOut = false
    let launchError = ''
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    const collect = (target: Buffer[], chunk: Buffer) => {
      if (overflow) return
      size += chunk.length
      if (size > CLI_WRITE_MAX_BYTES) {
        overflow = true
        stdout.length = 0
        stderr.length = 0
        stop()
        return
      }
      target.push(chunk)
    }
    child.stdout.on('data', data => collect(stdout, data))
    child.stderr.on('data', data => collect(stderr, data))
    child.on('error', (err: NodeJS.ErrnoException) => { launchError = err.code ?? 'SPAWN_ERROR' })
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, CLI_WRITE_TIMEOUT_MS)
    child.once('close', code => {
      clearTimeout(timer)
      if (overflow) {
        resolve({ exitCode: 125, stdout: '', stderr: 'CLI response too large' })
        return
      }
      resolve({
        exitCode: timedOut ? 124 : launchError ? 127 : code ?? 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8') + (timedOut ? '\nCLI timeout' : launchError),
      })
    })
  })
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function isCliPermissionFailure(stdout: string, stderr: string): boolean {
  const combined = `${stdout}\n${stderr}`
  return /permission[_ -]?denied|missing[_ -]?scope|insufficient[_ -]?scope|99991668|99991672|forbidden/iu.test(combined)
}

function extractCliMessageId(payload: unknown): string | undefined {
  const root = asObj(payload)
  if (!root) return undefined
  const data = asObj(root.data)
  const nestedData = asObj(data?.data)
  const candidates = [
    root.message_id,
    root.messageId,
    data?.message_id,
    data?.messageId,
    nestedData?.message_id,
    nestedData?.messageId,
  ]
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim().length > 0) return cand.trim()
  }
  return undefined
}

function extractCliMessages(payload: unknown, openChatId: string): Array<{ messageId: string, chatId: string, authorId: string, text?: string, recalled?: boolean }> {
  const root = asObj(payload)
  if (!root) return []
  const d1 = asObj(root.data)
  const d2 = asObj(d1?.data)
  const rawItems = Array.isArray(d2?.items) ? d2.items : Array.isArray(d1?.items) ? d1.items : []
  const rows: Array<{ messageId: string, chatId: string, authorId: string, text?: string, recalled?: boolean }> = []
  for (const raw of rawItems) {
    const item = asObj(raw)
    if (!item) continue
    const messageId = typeof item.message_id === 'string' ? item.message_id : ''
    if (!messageId) continue
    const sender = asObj(item.sender)
    const authorId = typeof sender?.id === 'string' ? sender.id : ''
    const body = asObj(item.body)
    let text: string | undefined
    if (typeof body?.content === 'string') {
      const parsedBody = asObj(parseJsonSafe(body.content))
      if (typeof parsedBody?.text === 'string') text = parsedBody.text
    }
    rows.push({
      messageId,
      chatId: typeof item.chat_id === 'string' ? item.chat_id : openChatId,
      authorId,
      ...(text !== undefined ? { text } : {}),
      ...(item.deleted === true ? { recalled: true } : {}),
    })
  }
  return rows
}

export interface LarkCliWriteOptions {
  profile?: string
  ownerId?: string
  runner?: Runner
  readRunner?: Runner
}

/**
 * Live `FeishuFallbackClient` backed by `lark-cli` (`buildFallbackSendCommand` + readback via `larkExactHistory`).
 * Never imports or executes outside explicit outbound gate calls.
 */
export function createLarkCliFallbackClient(options: LarkCliWriteOptions = {}): FeishuFallbackClient {
  const commands = createFeishuCommands()
  const validProfile = options.profile ? profileName.parse(options.profile) : undefined
  const execWrite: Runner = options.runner ?? runWriteProcess
  const execRead: Runner = options.readRunner ?? ((cmd, args) => commands.readCommand(cmd, args, { timeoutMs: 8_000, maxBytes: CLI_WRITE_MAX_BYTES }))

  return {
    async send(input: FallbackSendInput): Promise<{ messageId?: string }> {
      const cmd = buildFallbackSendCommand({
        ...input,
        ...(validProfile !== undefined && input.profile === undefined ? { profile: validProfile } : {}),
      })
      const result = await execWrite(cmd.command, cmd.args)
      if (isCliPermissionFailure(result.stdout, result.stderr)) {
        throw new FeishuPermissionError('Feishu CLI write permission denied')
      }
      if (result.exitCode !== 0) {
        throw new Error(`Feishu CLI write failed with exit code ${result.exitCode}`)
      }
      const messageId = extractCliMessageId(parseJsonSafe(result.stdout))
      return messageId ? { messageId } : {}
    },

    async recentMessages(openChatId: string, limit: number): Promise<readonly FallbackMessage[]> {
      if (!isOpenChatId(openChatId)) return []
      const profileOption = `--profile=${validProfile ?? 'default'}`
      const params = {
        container_id_type: 'chat' as const,
        container_id: openChatId,
        sort_type: 'ByCreateTimeDesc' as const,
        page_size: Math.max(1, Math.min(50, Math.floor(limit))),
      }
      const cmd = commandFor('larkExactHistory', { profileOption, historyParams: JSON.stringify(params) })
      const result = await execRead(cmd.command, cmd.args)
      if (result.exitCode !== 0) {
        throw new Error(`Feishu CLI readback failed with exit code ${result.exitCode}`)
      }
      const rows = extractCliMessages(parseJsonSafe(result.stdout), openChatId)
      return rows.map(row => ({
        messageId: row.messageId,
        chatId: row.chatId,
        isSelf: options.ownerId ? row.authorId === options.ownerId : false,
        ...(row.text !== undefined ? { text: row.text } : {}),
      }))
    },
  }
}

/**
 * Live `FeishuWriteTransport` backed by `lark-cli --as user --idempotency-key`.
 * Supports `send`, `reply`, and `messages` readback; `recall` rejects cleanly unless supported.
 */
export function createLarkCliWriteTransport(options: LarkCliWriteOptions = {}): FeishuWriteTransport {
  const commands = createFeishuCommands()
  const validProfile = options.profile ? profileName.parse(options.profile) : undefined
  const fallbackClient = createLarkCliFallbackClient(options)
  const execWrite: Runner = options.runner ?? runWriteProcess

  return {
    async send(chatId, body, sendOpts) {
      if (!isOpenChatId(chatId)) {
        throw new Error('Feishu CLI write requires openChatId (oc_*)')
      }
      const res = await fallbackClient.send({
        openChatId: chatId,
        text: body.markdown,
        idempotencyKey: sendOpts.idempotencyKey,
        ...(validProfile !== undefined ? { profile: validProfile } : {}),
      })
      if (!res.messageId) {
        throw new Error('Feishu CLI send returned no messageId')
      }
      return { messageId: res.messageId }
    },

    async reply(chatId, messageId, body, replyOpts) {
      if (!isOpenChatId(chatId) || !isOpenMessageId(messageId)) {
        throw new Error('Feishu CLI reply requires openChatId (oc_*) and openMessageId (om_*)')
      }
      const res = await fallbackClient.send({
        openChatId: chatId,
        replyMessageId: messageId,
        text: body.markdown,
        idempotencyKey: replyOpts.idempotencyKey,
        ...(replyOpts.inThread !== undefined ? { inThread: replyOpts.inThread } : {}),
        ...(validProfile !== undefined ? { profile: validProfile } : {}),
      })
      if (!res.messageId) {
        throw new Error('Feishu CLI reply returned no messageId')
      }
      return { messageId: res.messageId }
    },

    async recall(_chatId, messageId, _recallOpts) {
      if (!isOpenMessageId(messageId)) {
        throw new Error('Feishu CLI recall requires openMessageId (om_*)')
      }
      const args: string[] = []
      if (validProfile !== undefined) args.push(`--profile=${validProfile}`)
      args.push('api', 'DELETE', `/open-apis/im/v1/messages/${messageId}`, '--as', 'user', '--format', 'json')
      const result = await execWrite('lark-cli', args)
      if (isCliPermissionFailure(result.stdout, result.stderr)) {
        throw new FeishuPermissionError('Feishu CLI recall permission denied')
      }
      if (result.exitCode !== 0) {
        throw new Error(`Feishu CLI recall failed with exit code ${result.exitCode}`)
      }
      return { messageId, recalled: true }
    },

    async messages(chatId, msgOpts) {
      if (!isOpenChatId(chatId)) return []
      const profileOption = `--profile=${validProfile ?? 'default'}`
      const params = {
        container_id_type: 'chat' as const,
        container_id: chatId,
        sort_type: 'ByCreateTimeDesc' as const,
        page_size: Math.max(1, Math.min(50, Math.floor(msgOpts.limit))),
      }
      const cmd = commandFor('larkExactHistory', { profileOption, historyParams: JSON.stringify(params) })
      const execRead: Runner = options.readRunner ?? ((c, a) => commands.readCommand(c, a, { timeoutMs: 8_000, maxBytes: CLI_WRITE_MAX_BYTES }))
      const result = await execRead(cmd.command, cmd.args)
      if (result.exitCode !== 0) {
        throw new Error(`Feishu CLI readback failed with exit code ${result.exitCode}`)
      }
      return extractCliMessages(parseJsonSafe(result.stdout), chatId)
    },
  }
}
