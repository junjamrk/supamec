import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import type { ActionIntent, Ref, WriteResult } from '../../core/sdk/index.ts'

export interface SmtpTransportConfig {
  host: string
  port: number
  from?: string
  username?: string
  password?: string
  heloHost?: string
  timeoutMs?: number
  maildirPath?: string
  createConnection?: (opts: { host: string; port: number }) => net.Socket
}

export interface SmtpOutboundMessage {
  from?: string
  to: readonly string[] | string
  cc?: readonly string[]
  bcc?: readonly string[]
  subject: string
  body: string
  idempotencyKey: string
  messageId?: string
  date?: Date | string
}

export interface SmtpSendResult {
  readonly ok: true
  readonly messageId: string
  readonly deterministicId: string
  readonly queueReceipt: string
  readonly acceptedRecipients: string[]
}

export type SmtpReconcileResult =
  | {
      readonly state: 'confirmed'
      readonly externalId: string
      readonly receipt: Ref
      readonly evidence: { readonly kind: 'read_back'; readonly reference: string; readonly version: string }
    }
  | { readonly state: 'not_found' }
  | { readonly state: 'unknown' }

export interface SmtpDeliveryError extends Error {
  smtpCode?: number
  smtpStep?: string
  causeCode?: string
  preDataFailure?: boolean
  preDataPermanentDenial?: boolean
}

function createSmtpError(
  message: string,
  meta: {
    smtpCode?: number
    smtpStep?: string
    causeCode?: string
    preDataFailure?: boolean
    preDataPermanentDenial?: boolean
  } = {},
): SmtpDeliveryError {
  const err = new Error(message) as SmtpDeliveryError
  if (meta.smtpCode !== undefined) err.smtpCode = meta.smtpCode
  if (meta.smtpStep !== undefined) err.smtpStep = meta.smtpStep
  if (meta.causeCode !== undefined) err.causeCode = meta.causeCode
  if (meta.preDataFailure !== undefined) err.preDataFailure = meta.preDataFailure
  if (meta.preDataPermanentDenial !== undefined) err.preDataPermanentDenial = meta.preDataPermanentDenial
  return err
}

interface SmtpReply { code: number; lines: string[]; lastLine: string }

const SMTP_CONTROL_CHAR_RE = /[\r\n\0\x01-\x1f\x7f]/u
const STRICT_ADDR_SPEC_SOURCE = "[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*"
const STRICT_BARE_ADDR_RE = new RegExp(`^${STRICT_ADDR_SPEC_SOURCE}$`, 'u')
const STRICT_UNQUOTED_MAILBOX_RE = new RegExp(`^(?<display>[^<>@:]*)\\s*<(?<addr>${STRICT_ADDR_SPEC_SOURCE})>$`, 'u')
const STRICT_QUOTED_MAILBOX_RE = new RegExp(
  `^"(?<quoted>(?:\\\\[\\x20-\\x7e]|[^"\\\\\\r\\n\\0\\x01-\\x1f\\x7f])*)"\\s*<(?<addr>${STRICT_ADDR_SPEC_SOURCE})>$`,
  'u',
)
const STRICT_MESSAGE_ID_RE = new RegExp(`^<${STRICT_ADDR_SPEC_SOURCE}>$`, 'u')

function assertNoSmtpControlChars(raw: string, fieldLabel = 'SMTP address'): void {
  if (SMTP_CONTROL_CHAR_RE.test(raw)) {
    throw createSmtpError(`Invalid CR/LF or control character in ${fieldLabel}`, {
      preDataFailure: true,
      preDataPermanentDenial: true,
    })
  }
}

export function computeSmtpDeterministicId(idempotencyKey: string): string {
  assertNoSmtpControlChars(idempotencyKey, 'SMTP address / idempotencyKey')
  const clean = idempotencyKey.trim()
  if (!clean) {
    throw createSmtpError('SMTP idempotencyKey must be a non-empty single-line string', {
      preDataFailure: true,
      preDataPermanentDenial: true,
    })
  }
  return createHash('sha256').update(clean, 'utf8').digest('hex').slice(0, 32)
}

export function resolveIntentIdempotencyKey(intent: ActionIntent): string {
  const rawExplicit = typeof intent.idempotencyKey === 'string' ? intent.idempotencyKey : ''
  assertNoSmtpControlChars(rawExplicit, 'SMTP address / idempotencyKey')
  const explicit = rawExplicit.trim()
  if (explicit) return explicit
  return createHash('sha256')
    .update(JSON.stringify([intent.channel, intent.kind, intent.target, intent.payload ?? null]), 'utf8')
    .digest('hex')
    .slice(0, 32)
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\0\x01-\x1f\x7f]+/gu, ' ').trim()
}

export function extractEnvelopeAddress(raw: string): string {
  assertNoSmtpControlChars(raw, 'SMTP address')
  const trimmed = raw.trim()
  if (!trimmed) {
    throw createSmtpError(`Invalid SMTP envelope address: '${raw}'`, {
      preDataFailure: true,
      preDataPermanentDenial: true,
    })
  }
  if (!trimmed.includes('<') && !trimmed.includes('>')) {
    if (!STRICT_BARE_ADDR_RE.test(trimmed)) {
      throw createSmtpError(`Invalid SMTP envelope address: '${raw}'`, {
        preDataFailure: true,
        preDataPermanentDenial: true,
      })
    }
    return trimmed
  }
  const match = trimmed.startsWith('"')
    ? STRICT_QUOTED_MAILBOX_RE.exec(trimmed)
    : STRICT_UNQUOTED_MAILBOX_RE.exec(trimmed)
  const addr = match?.groups?.addr
  if (!addr) {
    throw createSmtpError(`Invalid SMTP envelope address: '${raw}'`, {
      preDataFailure: true,
      preDataPermanentDenial: true,
    })
  }
  const quotedDisplay = match?.groups?.quoted
  if (quotedDisplay !== undefined && /[@<>]/u.test(quotedDisplay)) {
    const cleanQuoted = quotedDisplay.replace(/\\(.)/gu, '$1').trim().toLowerCase()
    if (cleanQuoted !== addr.toLowerCase()) {
      throw createSmtpError(`Spoofed email-like quoted display name does not match envelope address: '${raw}'`, {
        preDataFailure: true,
        preDataPermanentDenial: true,
      })
    }
  }
  return addr
}

function encodeUtf8Subject(rawSubject: string): string {
  const clean = sanitizeHeaderValue(rawSubject)
  if (!clean) return '(no subject)'
  return /^[\x20-\x7e]*$/u.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`
}

function dotStuffBody(rawBody: string): string {
  return rawBody.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n')
    .split('\n').map((line) => (line.startsWith('.') ? `.${line}` : line)).join('\r\n')
}

function parseQueueReceipt(lastLine: string): string {
  const queued = /queued\s+as\s+([A-Za-z0-9._-]+)/iu.exec(lastLine) ?? /\bid[=:\s]+([A-Za-z0-9._-]+)\b/iu.exec(lastLine)
  return queued?.[1] ?? (lastLine.trim() || '250-ok')
}

export async function sendSmtpMessage(config: SmtpTransportConfig, msg: SmtpOutboundMessage): Promise<SmtpSendResult> {
  const host = typeof config?.host === 'string' ? config.host.trim() : ''
  const port = typeof config?.port === 'number' ? config.port : Number.NaN
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw createSmtpError('SMTP transport is unconfigured: valid host and port (1..65535) are required', {
      preDataFailure: true,
      preDataPermanentDenial: true,
    })
  }
  const rawIdempotencyKey = typeof msg?.idempotencyKey === 'string' ? msg.idempotencyKey : ''
  assertNoSmtpControlChars(rawIdempotencyKey, 'SMTP address / idempotencyKey')
  const idempotencyKey = rawIdempotencyKey.trim()
  const deterministicId = computeSmtpDeterministicId(idempotencyKey)
  if (msg.messageId !== undefined) {
    assertNoSmtpControlChars(String(msg.messageId), 'SMTP address / messageId')
  }
  const messageId = msg.messageId !== undefined && String(msg.messageId).trim()
    ? String(msg.messageId).trim()
    : `<${deterministicId}@supamec.local>`
  assertNoSmtpControlChars(messageId, 'SMTP address / messageId')
  if (!STRICT_MESSAGE_ID_RE.test(messageId)) {
    throw createSmtpError(`Invalid SMTP Message-ID: '${messageId}'`, {
      preDataFailure: true,
      preDataPermanentDenial: true,
    })
  }

  if (msg.from !== undefined) assertNoSmtpControlChars(String(msg.from), 'SMTP address')
  if (config.from !== undefined) assertNoSmtpControlChars(String(config.from), 'SMTP address')
  const rawFrom = msg.from !== undefined && String(msg.from).trim()
    ? String(msg.from)
    : String(config.from ?? '')
  assertNoSmtpControlChars(rawFrom, 'SMTP address')
  const fromHeader = rawFrom.trim()
  if (!fromHeader) {
    throw createSmtpError('SMTP sender address (from) is required', {
      preDataFailure: true,
      preDataPermanentDenial: true,
    })
  }
  const envelopeFrom = extractEnvelopeAddress(rawFrom)

  const rawToItems = (Array.isArray(msg.to) ? msg.to : [msg.to]).map(String)
  for (const rawTo of rawToItems) assertNoSmtpControlChars(rawTo, 'SMTP address')
  const rawCcItems = (msg.cc ?? []).map(String)
  for (const rawCc of rawCcItems) assertNoSmtpControlChars(rawCc, 'SMTP address')
  const rawBccItems = (msg.bcc ?? []).map(String)
  for (const rawBcc of rawBccItems) assertNoSmtpControlChars(rawBcc, 'SMTP address')

  const toList = rawToItems.map(v => v.trim()).filter(Boolean)
  const ccList = rawCcItems.map(v => v.trim()).filter(Boolean)
  const bccList = rawBccItems.map(v => v.trim()).filter(Boolean)
  const allRecipients = [...new Set([...toList, ...ccList, ...bccList].map(extractEnvelopeAddress))]
  if (toList.length === 0 || allRecipients.length === 0) {
    throw createSmtpError('SMTP message requires at least one valid recipient', {
      preDataFailure: true,
      preDataPermanentDenial: true,
    })
  }
  if (config.heloHost !== undefined) {
    assertNoSmtpControlChars(String(config.heloHost), 'SMTP HELO host')
  }
  const heloHost = (config.heloHost ?? 'supamec.local').trim() || 'supamec.local'
  if (/[\s/\\]/u.test(heloHost)) {
    throw createSmtpError(`Invalid SMTP HELO host: '${heloHost}'`, {
      preDataFailure: true,
      preDataPermanentDenial: true,
    })
  }
  const timeoutMs = Math.max(250, Math.floor(config.timeoutMs ?? 8_000))

  return new Promise<SmtpSendResult>((resolvePromise, rejectPromise) => {
    const socket = (config.createConnection ?? net.createConnection)({ host, port })
    let buffer = ''
    const currentLines: string[] = []
    let pendingWaiter: { resolve: (reply: SmtpReply) => void; reject: (err: Error) => void } | null = null
    const replyQueue: SmtpReply[] = []
    let settled = false
    let dataPayloadSent = false
    let committed250 = false
    let socketClosed = false

    const fail = (rawErr: Error) => {
      if (settled) return
      settled = true
      clearTimeout(hardTimer)
      const err = rawErr as SmtpDeliveryError
      err.preDataFailure = !dataPayloadSent
      if (!dataPayloadSent) {
        const isPermanentCode = typeof err.smtpCode === 'number' && err.smtpCode >= 500 && err.smtpCode <= 599
        const isConnectRefused =
          err.causeCode === 'ECONNREFUSED'
          || err.causeCode === 'ENOTFOUND'
          || err.causeCode === 'EHOSTUNREACH'
        if (isPermanentCode || isConnectRefused) {
          err.preDataPermanentDenial = true
        }
      } else {
        err.preDataPermanentDenial = false
      }
      const waiter = pendingWaiter
      pendingWaiter = null
      if (!socket.destroyed) socket.destroy()
      if (waiter) waiter.reject(err)
      rejectPromise(err)
    }

    const hardTimer = setTimeout(() => fail(new Error(`SMTP connection to ${host}:${port} timed out after ${timeoutMs}ms`)), timeoutMs)
    hardTimer.unref?.()
    socket.setTimeout(timeoutMs, () => fail(new Error(`SMTP socket idle timeout after ${timeoutMs}ms`)))
    socket.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code
      fail(createSmtpError(`SMTP transport error (${host}:${port}): ${err.message}`, {
        ...(typeof code === 'string' ? { causeCode: code } : {}),
      }))
    })
    socket.on('close', () => {
      socketClosed = true
      if (!settled && !committed250) {
        fail(new Error(`SMTP connection closed unexpectedly by ${host}:${port}`))
      }
    })

    socket.on('data', (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      let nlIdx = buffer.indexOf('\n')
      while (nlIdx !== -1) {
        const rawLine = buffer.slice(0, nlIdx).replace(/\r$/u, '')
        buffer = buffer.slice(nlIdx + 1)
        nlIdx = buffer.indexOf('\n')
        const m = /^(\d{3})([ -])?(.*)$/u.exec(rawLine)
        if (!m) { fail(new Error(`Malformed SMTP server response line: '${rawLine.slice(0, 120)}'`)); return }
        currentLines.push(rawLine)
        if (m[2] !== '-') {
          const reply: SmtpReply = { code: Number(m[1]), lines: [...currentLines], lastLine: (m[3] ?? '').trim() }
          currentLines.length = 0
          if (pendingWaiter) { const w = pendingWaiter; pendingWaiter = null; w.resolve(reply) }
          else replyQueue.push(reply)
        }
      }
    })

    const nextReply = (): Promise<SmtpReply> => {
      if (replyQueue.length > 0) return Promise.resolve(replyQueue.shift()!)
      if (socketClosed || socket.destroyed) {
        return Promise.reject(new Error(`SMTP connection closed unexpectedly by ${host}:${port}`))
      }
      return new Promise<SmtpReply>((res, rej) => { pendingWaiter = { resolve: res, reject: rej } })
    }
    const writeLine = (raw: string): Promise<void> => new Promise<void>((res, rej) => {
      if (socket.destroyed) { rej(new Error('SMTP socket already closed')); return }
      socket.write(raw, 'utf8', (err) => (err ? rej(err) : res()))
    })
    const expectCode = async (allowed: readonly number[], step: string): Promise<SmtpReply> => {
      const reply = await nextReply()
      if (!allowed.includes(reply.code)) {
        throw createSmtpError(
          `SMTP ${step} rejected (${reply.code}): ${reply.lastLine || reply.lines.join(' | ')}`,
          { smtpCode: reply.code, smtpStep: step },
        )
      }
      return reply
    }

    void (async () => {
      try {
        await expectCode([220], 'banner')
        await writeLine(`EHLO ${heloHost}\r\n`)
        const ehlo = await nextReply()
        if (ehlo.code !== 250) {
          if (ehlo.code === 500 || ehlo.code === 502 || ehlo.code === 504) {
            await writeLine(`HELO ${heloHost}\r\n`)
            await expectCode([250], 'HELO')
          } else {
            throw createSmtpError(`SMTP EHLO rejected (${ehlo.code}): ${ehlo.lastLine}`, {
              smtpCode: ehlo.code,
              smtpStep: 'EHLO',
            })
          }
        }

        if (config.username !== undefined && config.password !== undefined && config.username.length > 0) {
          const authToken = Buffer.from(`\0${config.username}\0${config.password}`, 'utf8').toString('base64')
          await writeLine(`AUTH PLAIN ${authToken}\r\n`)
          const authRes = await nextReply()
          if (authRes.code === 334) {
            await writeLine(`${authToken}\r\n`)
            await expectCode([235], 'AUTH PLAIN')
          } else if (authRes.code !== 235) {
            throw createSmtpError(`SMTP AUTH PLAIN failed (${authRes.code}): ${authRes.lastLine}`, {
              smtpCode: authRes.code,
              smtpStep: 'AUTH PLAIN',
            })
          }
        }

        await writeLine(`MAIL FROM:<${envelopeFrom}>\r\n`)
        await expectCode([250], 'MAIL FROM')
        for (const rcpt of allRecipients) {
          await writeLine(`RCPT TO:<${rcpt}>\r\n`)
          await expectCode([250, 251], `RCPT TO <${rcpt}>`)
        }
        await writeLine('DATA\r\n')
        await expectCode([354], 'DATA')

        const dateObj = msg.date ? new Date(msg.date) : new Date()
        const dateHeader = Number.isNaN(dateObj.getTime()) ? new Date().toUTCString() : dateObj.toUTCString()
        const headers = [
          `From: ${fromHeader}`,
          `To: ${toList.join(', ')}`,
          ...(ccList.length > 0 ? [`Cc: ${ccList.join(', ')}`] : []),
          `Subject: ${encodeUtf8Subject(msg.subject)}`,
          `Date: ${dateHeader}`,
          `Message-ID: ${messageId}`,
          `X-SupaMec-Idempotency-Key: ${idempotencyKey}`,
          'MIME-Version: 1.0',
          'Content-Type: text/plain; charset=utf-8',
          'Content-Transfer-Encoding: 8bit',
        ]
        if (socketClosed || socket.destroyed) {
          throw new Error(`SMTP connection closed before DATA payload send to ${host}:${port}`)
        }
        dataPayloadSent = true
        await writeLine(`${headers.join('\r\n')}\r\n\r\n${dotStuffBody(msg.body ?? '')}\r\n.\r\n`)
        const dataAccepted = await expectCode([250], 'DATA commit')
        committed250 = true
        const queueReceipt = parseQueueReceipt(dataAccepted.lastLine)

        try {
          await writeLine('QUIT\r\n')
          await Promise.race([nextReply().catch(() => undefined), new Promise<void>((r) => setTimeout(r, 150))])
        } catch { /* best-effort QUIT after 250 OK */ }

        settled = true
        clearTimeout(hardTimer)
        if (!socket.destroyed) socket.end()
        resolvePromise({ ok: true, messageId, deterministicId, queueReceipt, acceptedRecipients: allRecipients })
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)))
      }
    })()
  })
}

function matchMaildirFileContent(raw: string, key: string, detId: string, expectedMid: string): string | null {
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>
      const hdrs = (obj.headers && typeof obj.headers === 'object' ? obj.headers : {}) as Record<string, unknown>
      const jKey = obj.idempotencyKey ?? hdrs['x-supamec-idempotency-key'] ?? hdrs['X-SupaMec-Idempotency-Key']
      const jMid = obj.messageId ?? obj['Message-ID'] ?? hdrs['message-id'] ?? hdrs['Message-ID']
      const mid = typeof jMid === 'string' ? jMid.trim() : ''
      if (jKey === key || mid === expectedMid || mid === `${detId}@supamec.local`) return mid || expectedMid
    } catch { /* fall through */ }
  }
  const splitIdx = raw.search(/\r?\n\r?\n/u)
  const headerBlock = (splitIdx >= 0 ? raw.slice(0, splitIdx) : raw).replace(/\r?\n[ \t]+/gu, ' ')
  let foundMid: string | undefined
  let matched = false
  for (const line of headerBlock.split(/\r?\n/u)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    const val = line.slice(colon + 1).trim()
    if (name === 'x-supamec-idempotency-key' && val === key) matched = true
    if (name === 'message-id') {
      foundMid = val
      if (val === expectedMid || val === `${detId}@supamec.local`) matched = true
    }
  }
  return matched ? (foundMid || expectedMid) : null
}

export function reconcileSmtpMessage(input: { maildirPath?: string; idempotencyKey: string }): SmtpReconcileResult {
  const cleanKey = input.idempotencyKey.trim()
  if (!cleanKey) return { state: 'unknown' }
  const maildir = input.maildirPath?.trim()
  if (!maildir || !existsSync(maildir)) return { state: 'unknown' }
  const detId = computeSmtpDeterministicId(cleanKey)
  const expectedMid = `<${detId}@supamec.local>`
  for (const dir of [join(maildir, 'new'), join(maildir, 'cur'), maildir]) {
    if (!existsSync(dir)) continue
    let entries: string[]
    try { entries = readdirSync(dir).sort() } catch { continue }
    for (const entry of entries) {
      if (entry === 'new' || entry === 'cur' || entry === 'tmp' || entry.startsWith('.')) continue
      const fullPath = join(dir, entry)
      try {
        if (!statSync(fullPath).isFile()) continue
        const matchedMid = matchMaildirFileContent(readFileSync(fullPath, 'utf8'), cleanKey, detId, expectedMid)
        if (matchedMid) {
          const receipt = `ref:mail/local-smtp/message/${encodeURIComponent(matchedMid)}` as Ref
          return { state: 'confirmed', externalId: matchedMid, receipt, evidence: { kind: 'read_back', reference: matchedMid, version: entry } }
        }
      } catch { continue }
    }
  }
  return { state: 'not_found' }
}

export function buildSmtpMessageFromIntent(intent: ActionIntent, defaultFrom?: string): SmtpOutboundMessage {
  const p = (intent.payload ?? {}) as Record<string, unknown>
  const to = Array.isArray(p.to) ? p.to.map(String) : typeof p.to === 'string' ? [p.to] : [intent.target]
  const cc = Array.isArray(p.cc) ? p.cc.map(String) : undefined
  const bcc = Array.isArray(p.bcc) ? p.bcc.map(String) : undefined
  const rawTarget = typeof intent.target === 'string' ? intent.target.trim() : ''
  if (rawTarget && !rawTarget.startsWith('ref:') && rawTarget.includes('@')) {
    const targetEnvelope = extractEnvelopeAddress(rawTarget).toLowerCase()
    const toEnvelopes = to.map(item => extractEnvelopeAddress(item).toLowerCase())
    if (!toEnvelopes.includes(targetEnvelope)) {
      throw createSmtpError(
        `SMTP payload.to recipients (${toEnvelopes.join(', ')}) do not include approved target '${rawTarget}'`,
        {
          preDataFailure: true,
          preDataPermanentDenial: true,
        },
      )
    }
  }
  const subject = typeof p.subject === 'string' && p.subject.trim()
    ? p.subject : typeof p.title === 'string' && p.title.trim() ? p.title : '(no subject)'
  const body = typeof p.body === 'string' ? p.body : typeof p.text === 'string' ? p.text : ''
  return {
    ...(typeof p.from === 'string' && p.from.length > 0 ? { from: p.from } : defaultFrom ? { from: defaultFrom } : {}),
    ...(typeof p.messageId === 'string' && p.messageId.length > 0 ? { messageId: p.messageId } : {}),
    to, ...(cc ? { cc } : {}), ...(bcc ? { bcc } : {}),
    subject, body, idempotencyKey: resolveIntentIdempotencyKey(intent),
  }
}

export function smtpReconcileToWriteResult(result: SmtpReconcileResult): WriteResult {
  return result.state === 'confirmed'
    ? { state: 'confirmed', receipt: result.receipt, evidence: result.evidence }
    : { state: 'unknown' }
}
