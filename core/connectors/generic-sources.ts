import { createHmac, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, statSync, watch as watchFs, type FSWatcher } from 'node:fs'
import type { NormalizedSourceItem, SourceDeclaration } from './declarative-source-schema.ts'
import type { SecretVault } from '../security/vault.ts'
import { sha256Hex } from '../security/webhook.ts'
import { evaluateCronMatch, nextScheduledMinute } from '../proactivity/scheduler/cron.ts'
import {
  DeclarativeSourceRegistry,
  filterPolledItemsByHistoryConsent,
  normalizeDeclaredItem,
  resolveDotPath,
  type RegisteredDeclaredSource,
} from './declarative-source.ts'
import type { MatterTransitionOutcome, SourceItemMatterBridge } from './matter-bridge.ts'
import { assertSafeLocalSourcePath, assertSafeRemoteUrl } from './network-safety.ts'
import type { UnifiedInbox } from './unified-inbox.ts'

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, '$1')
    .trim()
}

function extractXmlTag(block: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'iu')
  const m = re.exec(block)
  return m?.[1] !== undefined ? decodeXmlEntities(m[1]) : undefined
}

function extractAtomLink(block: string): string | undefined {
  const hrefMatch = /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?>/iu.exec(block)
  return hrefMatch?.[1] ? decodeXmlEntities(hrefMatch[1]) : extractXmlTag(block, 'link')
}

/** Deterministic RSS 2.0 / Atom 1.0 feed parser (zero external XML dependencies). */
export function parseRssOrAtomXml(xml: string): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = []
  const rssMatches = xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/giu)
  for (const m of rssMatches) {
    const body = m[1] ?? ''
    const guid = extractXmlTag(body, 'guid') ?? extractXmlTag(body, 'link')
    const title = extractXmlTag(body, 'title') ?? guid ?? 'Untitled'
    const link = extractXmlTag(body, 'link') ?? guid ?? ''
    const summary = extractXmlTag(body, 'description')
    const pubDate = extractXmlTag(body, 'pubDate')
    if (guid) {
      items.push({ id: guid, ref: link || guid, title, summary, status: 'new', occurredAt: pubDate })
    }
  }
  if (items.length > 0) return items

  const atomMatches = xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/giu)
  for (const m of atomMatches) {
    const body = m[1] ?? ''
    const id = extractXmlTag(body, 'id') ?? extractAtomLink(body)
    const title = extractXmlTag(body, 'title') ?? id ?? 'Untitled'
    const link = extractAtomLink(body) ?? id ?? ''
    const summary = extractXmlTag(body, 'summary') ?? extractXmlTag(body, 'content')
    const updated = extractXmlTag(body, 'updated') ?? extractXmlTag(body, 'published')
    if (id) {
      items.push({ id, ref: link || id, title, summary, status: 'new', occurredAt: updated })
    }
  }
  return items
}

export interface GenericDriversOptions {
  readonly registry: DeclarativeSourceRegistry
  readonly inbox: UnifiedInbox
  readonly bridge: SourceItemMatterBridge
  readonly vault?: SecretVault
  readonly fetchFn?: typeof fetch
  readonly nowMs?: () => number
}

/**
 * Generic Built-in Declarative Source Drivers (F3):
 * 1. HTTP JSON / RSS / Atom poll (SSRF-safe, redirect-disabled, cursor/ETag forwarding)
 * 2. HMAC-SHA256 webhook + pull-relay adapter (SSRF-safe, redirect-disabled)
 * 3. Local file / JSONL watcher (offset-cursored, protected-path blocked)
 * 4. Cron synthetic source (savepoint-atomic & strictly idempotent per occurrence)
 */
export class GenericSourceDrivers {
  private readonly registry: DeclarativeSourceRegistry
  private readonly inbox: UnifiedInbox
  private readonly bridge: SourceItemMatterBridge
  private readonly vault?: SecretVault
  private readonly fetchFn: typeof fetch
  private readonly nowMs: () => number

  constructor(options: GenericDriversOptions) {
    this.registry = options.registry
    this.inbox = options.inbox
    this.bridge = options.bridge
    this.vault = options.vault
    this.fetchFn = options.fetchFn ?? fetch
    this.nowMs = options.nowMs ?? (() => Date.now())
  }

  private resolveSecret(sourceId: string, fieldKey: string): string | null {
    return this.vault?.getSecret(`source/${sourceId}/${fieldKey}`) ?? null
  }

  /** Driver 1: HTTP JSON / RSS / Atom poll with strict egress allowlist, SSRF guard & cursor/ETag forwarding. */
  async pollHttpSource(owner: string, sourceId: string): Promise<{
    readonly items: readonly NormalizedSourceItem[]
    readonly outcomes: readonly MatterTransitionOutcome[]
    readonly notModified?: boolean
  }> {
    const registered = this.registry.get(owner, sourceId)
    if (!registered || !registered.enabled) throw new Error(`Enabled HTTP source not found: ${sourceId}`)
    const priorCursor = this.inbox.getCursor(owner, sourceId)
    const now = this.nowMs()
    const page = await this.fetchHttpPage(registered, priorCursor?.cursor ?? null, now)
    if (!page) return { items: [], outcomes: [], notModified: true }
    const { items: allItems, nextCursor } = page
    // B6 (#1/#2/#4/#137): Enforce consent/baseline/budget across pages & commit budget atomically inside cursor CAS transaction!
    const baselineSeen = this.registry.getBaselineSeenUndated(owner, sourceId)
    const currentItemIds = this.registry.getIngestedItemIds(owner, sourceId)
    const hasMorePages = Boolean(nextCursor && !nextCursor.startsWith('etag:') && nextCursor !== priorCursor?.cursor)
    const gated = filterPolledItemsByHistoryConsent(registered, allItems, now, baselineSeen, { currentItemIds, hasMorePages })
    const items = gated.items
    const maxOccurred = items.reduce((m, i) => Math.max(m, i.occurredAtMs), priorCursor?.watermarkMs ?? now)
    const outcomes = this.bridge.ingestItems(owner, sourceId, items, {
      nowMs: now,
      cursorUpdate: {
        cursor: nextCursor,
        watermarkMs: maxOccurred,
        expectedCursor: priorCursor?.cursor ?? null,
        expectedGeneration: priorCursor?.generation ?? 0,
      },
      historyProgressUpdate: {
        consumedBudget: gated.consumedBudget,
        fallbackMaxItems: registered.historyBudget?.maxItems,
        baselineAtMs: gated.nextBaselineAtMs,
        baselineUndatedSeen: gated.baselineUndatedToRecord,
      },
      expectedHistoryConsent: {
        status: registered.historyConsentStatus,
        budget: registered.historyBudget,
      },
    })
    return { items, outcomes }
  }

  /** Read a source once with the owner's settings, without storing anything. Throws when it is not what was described. */
  async sample(owner: string, sourceId: string): Promise<void> {
    const registered = this.registry.get(owner, sourceId)
    if (!registered) throw new Error(`Unknown source: ${sourceId}`)
    switch (registered.declaration.transport) {
      case 'http_poll':
        if (!(await this.fetchHttpPage(registered, null, this.nowMs()))?.items.length) throw new Error('The feed is empty, so its items could not be checked')
        return
      case 'local_file': {
        const filePath = assertSafeLocalSourcePath(String(registered.config.filePath ?? '').trim())
        if (!existsSync(filePath)) throw new Error('The file does not exist')
        this.parseFile(registered, filePath, 0, this.nowMs())
        return
      }
      case 'cron_synthetic':
        if (nextScheduledMinute(String(registered.config.scheduleExpr ?? ''), this.nowMs(), String(registered.config.timeZone ?? 'UTC')) === undefined) throw new Error('The schedule is not valid')
        return
      case 'webhook':
        if (!registered.config.relayUrl && !registered.config.url && !this.resolveSecret(sourceId, 'webhookSecret')) throw new Error('A signing secret is required')
        return
      default: throw new Error(`Unsupported transport: ${registered.declaration.transport}`)
    }
  }

  private async fetchHttpPage(registered: RegisteredDeclaredSource, cursor: string | null, now: number): Promise<{ items: NormalizedSourceItem[]; nextCursor: string | null } | null> {
    const { sourceId } = registered
    const urlStr = String(registered.config.url ?? '').trim()
    if (!urlStr) throw new Error(`HTTP source ${sourceId} missing config.url`)
    const targetUrl = assertSafeRemoteUrl(urlStr, {
      allowedDomains: registered.declaration.risk.allowedDomains,
      requireAllowedDomains: true,
    })

    const headers: Record<string, string> = { Accept: 'application/json, application/rss+xml, application/atom+xml, text/xml' }
    if (cursor?.startsWith('etag:')) {
      headers['If-None-Match'] = cursor.slice(5)
    } else if (cursor) {
      const cursorParam = typeof registered.config.cursorParam === 'string' && registered.config.cursorParam.trim()
        ? registered.config.cursorParam.trim()
        : 'cursor'
      targetUrl.searchParams.set(cursorParam, cursor)
      headers['X-SupaMec-Cursor'] = cursor
    }
    const bearer = this.resolveSecret(sourceId, 'token') ?? this.resolveSecret(sourceId, 'apiKey')
    if (bearer) headers.Authorization = `Bearer ${bearer}`

    const res = await this.fetchFn(targetUrl.toString(), { headers, redirect: 'error' })
    if (res.status === 304) return null
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`HTTP source ${sourceId} rejected redirect status ${res.status}`)
    }
    if (!res.ok) throw new Error(`HTTP source ${sourceId} failed with status ${res.status}`)

    const format = String(registered.config.format ?? 'auto').toLowerCase()
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
    const bodyText = await res.text()
    const isXml = format === 'rss' || format === 'atom' || contentType.includes('xml') || bodyText.trimStart().startsWith('<')

    let rawItems: unknown[]
    let nextCursor: string | null = res.headers.get('etag')
      ? `etag:${res.headers.get('etag')}`
      : cursor
    if (isXml) {
      rawItems = parseRssOrAtomXml(bodyText)
    } else {
      const parsed = JSON.parse(bodyText) as unknown
      const itemsPath = typeof registered.config.itemsPath === 'string' ? registered.config.itemsPath : ''
      const resolved = itemsPath ? resolveDotPath(parsed, itemsPath) : parsed
      if (!Array.isArray(resolved)) throw new Error(`HTTP JSON source ${sourceId} did not return an array`)
      rawItems = resolved
      const cursorPath = typeof registered.config.nextCursorPath === 'string' ? registered.config.nextCursorPath : ''
      if (cursorPath) {
        const nextVal = resolveDotPath(parsed, cursorPath)
        // Reset terminal pagination cursor to null so next poll starts cleanly from page 1 (#145.3).
        nextCursor = nextVal != null && String(nextVal).trim() ? String(nextVal).trim() : null
      }
    }

    return { items: rawItems.map(raw => normalizeDeclaredItem(registered.declaration, raw, now)), nextCursor }
  }

  /** Driver 2a: HMAC-SHA256 verified inbound webhook into UnifiedInbox + F5 matter transitions. */
  ingestHmacWebhook(input: {
    readonly owner: string
    readonly sourceId: string
    readonly rawBody: string | Buffer
    readonly signatureHeader?: string
    readonly deliveryId?: string
    readonly eventType?: string
    readonly secretOverride?: string
  }): { readonly ok: boolean; readonly reason?: string; readonly outcomes?: readonly MatterTransitionOutcome[] } {
    const registered = this.registry.get(input.owner, input.sourceId)
    if (!registered || !registered.enabled) return { ok: false, reason: 'source_not_enabled' }
    const secret = input.secretOverride ?? this.resolveSecret(input.sourceId, 'webhookSecret')
    if (!secret) return { ok: false, reason: 'missing_secret' }
    const sig = input.signatureHeader?.trim()
    if (!sig) return { ok: false, reason: 'missing_signature' }
    const hexMatch = /^(?:sha256=)?([a-f0-9]{64})$/iu.exec(sig)
    if (!hexMatch) return { ok: false, reason: 'invalid_signature' }
    const actual = Buffer.from(hexMatch[1]!.toLowerCase(), 'hex')
    const expected = Buffer.from(createHmac('sha256', secret).update(input.rawBody).digest('hex'), 'hex')
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return { ok: false, reason: 'invalid_signature' }
    }

    let parsed: unknown
    try {
      const text = typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf8')
      parsed = JSON.parse(text) as unknown
    } catch {
      return { ok: false, reason: 'invalid_json' }
    }

    const now = this.nowMs()
    const rawList = Array.isArray(parsed) ? parsed : [parsed]
    let items: NormalizedSourceItem[]
    try { items = rawList.map(raw => normalizeDeclaredItem(registered.declaration, raw, now)) } catch { return { ok: false, reason: 'invalid_item' } }
    const outcomes = this.registry.transaction(() => {
      // The signature covers the body and nothing else, so the body alone tells a new delivery from an old one sent again.
      const bodyHash = sha256Hex(input.rawBody)
      const envelope = this.inbox.enqueue({
        owner: input.owner,
        sourceId: input.sourceId,
        externalId: `webhook:${bodyHash}`,
        revision: 'event',
        trustDomain: {
          domainId: registered.trusted ? `source:trusted:${input.sourceId}` : `source:untrusted:${input.sourceId}`,
          trusted: registered.trusted,
          localOnly: registered.localOnly,
          sensitivity: registered.localOnly ? 'l4' : (registered.trusted ? 'normal' : 'unknown'),
          sourceId: input.sourceId,
        },
        occurredAtMs: now,
        receivedAtMs: now,
        payload: {
          kind: 'webhook',
          deliveryId: input.deliveryId ?? bodyHash,
          eventType: input.eventType ?? 'webhook',
          signatureVerified: true,
          itemId: items[0]?.id,
          status: items[0]?.status,
          ref: items[0]?.ref,
          body: parsed,
        },
      })
      if (envelope.deduplicated) return []
      return this.bridge.ingestItems(input.owner, input.sourceId, items, { nowMs: now })
    })
    return { ok: true, outcomes }
  }

  /** Driver 2b: Pull-relay adapter for laptops behind NAT (SSRF-safe, redirect-disabled, cursor-tracked). */
  async pollWebhookRelay(owner: string, sourceId: string): Promise<{
    readonly polledCount: number
    readonly outcomes: readonly MatterTransitionOutcome[]
  }> {
    const registered = this.registry.get(owner, sourceId)
    if (!registered || !registered.enabled) throw new Error(`Enabled relay source not found: ${sourceId}`)
    const relayUrl = String(registered.config.relayUrl ?? registered.config.url ?? '').trim()
    if (!relayUrl) throw new Error(`Webhook relay source ${sourceId} missing relayUrl`)
    const url = assertSafeRemoteUrl(relayUrl, {
      allowedDomains: registered.declaration.risk.allowedDomains,
      requireAllowedDomains: true,
    })
    const prior = this.inbox.getCursor(owner, sourceId)
    if (prior?.cursor) url.searchParams.set('cursor', prior.cursor)
    const token = this.resolveSecret(sourceId, 'relayToken') ?? this.resolveSecret(sourceId, 'token')
    const res = await this.fetchFn(url.toString(), {
      headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      redirect: 'error',
    })
    if (res.status >= 300 && res.status < 400) {
      throw new Error(`Relay poll rejected redirect HTTP ${res.status}`)
    }
    if (!res.ok) throw new Error(`Relay poll failed with HTTP ${res.status}`)
    const body = await res.json() as { deliveries?: unknown[]; items?: unknown[]; nextCursor?: string }
    const rawItems = body.deliveries ?? body.items ?? []
    const now = this.nowMs()
    const allItems = rawItems.map(raw => normalizeDeclaredItem(registered.declaration, raw, now))
    const baselineSeen = this.registry.getBaselineSeenUndated(owner, sourceId)
    const currentItemIds = this.registry.getIngestedItemIds(owner, sourceId)
    const hasMorePages = Boolean(body.nextCursor && body.nextCursor !== prior?.cursor)
    const gated = filterPolledItemsByHistoryConsent(registered, allItems, now, baselineSeen, { currentItemIds, hasMorePages })
    const items = gated.items
    const outcomes = this.bridge.ingestItems(owner, sourceId, items, {
      nowMs: now,
      cursorUpdate: {
        cursor: 'nextCursor' in body ? (body.nextCursor && String(body.nextCursor).trim() ? String(body.nextCursor).trim() : null) : (prior?.cursor ?? null),
        watermarkMs: now,
        expectedCursor: prior?.cursor ?? null,
        expectedGeneration: prior?.generation ?? 0,
      },
      historyProgressUpdate: {
        consumedBudget: gated.consumedBudget,
        fallbackMaxItems: registered.historyBudget?.maxItems,
        baselineAtMs: gated.nextBaselineAtMs,
        baselineUndatedSeen: gated.baselineUndatedToRecord,
      },
      expectedHistoryConsent: {
        status: registered.historyConsentStatus,
        budget: registered.historyBudget,
      },
    })
    return { polledCount: items.length, outcomes }
  }

  private parseFile(registered: RegisteredDeclaredSource, filePath: string, offset: number, now: number): { items: NormalizedSourceItem[]; byteLength: number } {
    const buf = readFileSync(filePath)
    const start = Number.isFinite(offset) && offset >= 0 && offset <= buf.byteLength ? offset : 0
    const parsed: unknown = isJsonLines(registered, filePath)
      ? buf.subarray(start).toString('utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line) as unknown)
      : JSON.parse(buf.toString('utf8'))
    const records = Array.isArray(parsed) ? parsed : [parsed]
    return { items: records.map(raw => normalizeDeclaredItem(registered.declaration, raw, now)), byteLength: buf.byteLength }
  }

  /** Driver 3: Local JSON / JSONL file reader with protected-path guard & byte-offset cursor. */
  readLocalFileSource(owner: string, sourceId: string): {
    readonly items: readonly NormalizedSourceItem[]
    readonly outcomes: readonly MatterTransitionOutcome[]
  } {
    const registered = this.registry.get(owner, sourceId)
    if (!registered || !registered.enabled) throw new Error(`Enabled file source not found: ${sourceId}`)
    const rawFilePath = String(registered.config.filePath ?? '').trim()
    if (!rawFilePath) return { items: [], outcomes: [] }
    const filePath = assertSafeLocalSourcePath(rawFilePath)
    if (!existsSync(filePath)) return { items: [], outcomes: [] }

    const stat = statSync(filePath)
    const prior = this.inbox.getCursor(owner, sourceId, filePath)
    const priorOffset = prior?.cursor ? Number(prior.cursor) : 0
    const now = this.nowMs()
    if (!isJsonLines(registered, filePath) && prior && prior.watermarkMs >= stat.mtimeMs) return { items: [], outcomes: [] }
    const { items: allItems, byteLength } = this.parseFile(registered, filePath, priorOffset, now)
    const baselineSeen = this.registry.getBaselineSeenUndated(owner, sourceId)
    const currentItemIds = this.registry.getIngestedItemIds(owner, sourceId)
    const gated = filterPolledItemsByHistoryConsent(registered, allItems, now, baselineSeen, { currentItemIds })
    const items = gated.items
    const outcomes = this.bridge.ingestItems(owner, sourceId, items, {
      nowMs: now,
      cursorUpdate: {
        streamKey: filePath,
        cursor: String(byteLength),
        watermarkMs: Math.max(now, Math.floor(stat.mtimeMs)),
        expectedCursor: prior?.cursor ?? null,
        expectedGeneration: prior?.generation ?? 0,
      },
      historyProgressUpdate: {
        consumedBudget: gated.consumedBudget,
        fallbackMaxItems: registered.historyBudget?.maxItems,
        baselineAtMs: gated.nextBaselineAtMs,
        baselineUndatedSeen: gated.baselineUndatedToRecord,
      },
      expectedHistoryConsent: {
        status: registered.historyConsentStatus,
        budget: registered.historyBudget,
      },
    })
    return { items, outcomes }
  }

  watchLocalFileSource(owner: string, sourceId: string, onError?: (err: unknown) => void): () => void {
    const registered = this.registry.get(owner, sourceId)
    const rawFilePath = String(registered?.config.filePath ?? '').trim()
    if (!registered || !rawFilePath) return () => {}
    const filePath = assertSafeLocalSourcePath(rawFilePath)
    if (!existsSync(filePath)) return () => {}
    let watcher: FSWatcher | undefined
    try {
      watcher = watchFs(filePath, () => {
        try { this.readLocalFileSource(owner, sourceId) } catch (err) { onError?.(err) }
      })
      watcher.unref?.()
    } catch (err) {
      onError?.(err)
    }
    return () => { watcher?.close() }
  }

  /** Driver 4: Cron synthetic source firing on schedule (savepoint-atomic & strictly idempotent per occurrence). */
  tickCronSource(owner: string, sourceId: string, nowMs = this.nowMs()): {
    readonly fired: boolean
    readonly delayedByMs?: number
    readonly outcomes: readonly MatterTransitionOutcome[]
  } {
    const registered = this.registry.get(owner, sourceId)
    if (!registered || !registered.enabled) return { fired: false, outcomes: [] }
    const scheduleExpr = String(registered.config.scheduleExpr ?? '').trim()
    const timeZone = String(registered.config.timeZone ?? 'UTC')
    if (!scheduleExpr) return { fired: false, outcomes: [] }

    const res = this.registry.transaction(() => {
      const prior = this.inbox.getCursor(owner, sourceId, 'cron')
      const match = evaluateCronMatch(scheduleExpr, nowMs, timeZone, {
        lastRunAtMs: prior?.watermarkMs ?? null,
        createdAtMs: registered.createdAtMs,
        scheduleUpdatedAtMs: registered.scheduleUpdatedAtMs,
      })
      if (!match.matches) return { fired: false, outcomes: [] as MatterTransitionOutcome[] }
      if (prior?.cursor === match.occurrenceIso) {
        return { fired: false, outcomes: [] as MatterTransitionOutcome[] }
      }

      const occurrenceMs = Date.parse(match.occurrenceIso) || nowMs
      // Claim the occurrence cursor atomically before ingesting so duplicate same-minute ticks are impossible.
      this.inbox.advanceCursor({
        owner,
        sourceId,
        streamKey: 'cron',
        cursor: match.occurrenceIso,
        watermarkMs: Math.max(nowMs, occurrenceMs),
        nowMs,
      })

      const title = String(registered.config.title ?? registered.declaration.name)
      const item: NormalizedSourceItem = {
        sourceId,
        id: `cron:${match.occurrenceIso}`,
        status: 'new',
        ref: `cron:${sourceId}:${match.occurrenceIso}`,
        title,
        body: match.delayedByMs && match.delayedByMs >= 60_000
          ? `Scheduled check-in (delayedByMs=${match.delayedByMs})`
          : `Scheduled trigger at ${match.occurrenceIso}`,
        occurredAtMs: occurrenceMs,
        sessionKey: sourceId,
        attributes: {
          occurrenceIso: match.occurrenceIso,
          catchUp: Boolean(match.catchUp),
          delayedByMs: match.delayedByMs ?? 0,
        },
      }
      const outcomes = this.bridge.ingestItems(owner, sourceId, [item], { nowMs })
      return { fired: true, delayedByMs: match.delayedByMs ?? 0, outcomes }
    })
    return res
  }
}

function isJsonLines(registered: RegisteredDeclaredSource, filePath: string): boolean {
  return filePath.endsWith('.jsonl') || filePath.endsWith('.ndjson') || registered.config.format === 'jsonl'
}

/** Factory helpers for common declarative generic source blueprints (F3). */
export function httpPollSourceDeclaration(input: {
  readonly id: string
  readonly name: string
  readonly platform?: string
  readonly allowedDomains: readonly string[]
  readonly format?: 'json' | 'rss' | 'atom'
  readonly pollIntervalMs?: number
  readonly localOnly?: boolean
}): SourceDeclaration {
  return {
    id: input.id,
    platform: input.platform ?? 'http',
    name: input.name,
    version: '1.0.0',
    origin: 'generic',
    transport: 'http_poll',
    configFields: [
      { key: 'url', label: 'Feed / Endpoint URL', kind: 'url', required: true, secret: false },
      { key: 'format', label: 'Format', kind: 'select', required: false, secret: false, defaultValue: input.format ?? 'json',
        options: [{ value: 'json', label: 'JSON' }, { value: 'rss', label: 'RSS' }, { value: 'atom', label: 'Atom' }] },
      { key: 'itemsPath', label: 'JSON items path', kind: 'text', required: false, secret: false },
      { key: 'nextCursorPath', label: 'Next cursor JSON path', kind: 'text', required: false, secret: false },
      { key: 'cursorParam', label: 'Cursor query parameter name', kind: 'text', required: false, secret: false, defaultValue: 'cursor' },
      { key: 'token', label: 'Bearer token (optional)', kind: 'secret', required: false, secret: true },
    ],
    itemSchema: {
      idField: 'id',
      statusField: 'status',
      refField: 'ref',
      titleField: 'title',
      bodyField: 'summary',
      occurredAtField: 'occurredAt',
    },
    risk: {
      level: 'low',
      readOnly: true,
      allowedDomains: [...input.allowedDomains],
      identityMode: 'api_key',
      note: 'Read-only HTTP/RSS polling source.',
    },
    trusted: false,
    localOnly: input.localOnly ?? false,
    pollIntervalMs: input.pollIntervalMs ?? 300_000,
    sessionProjection: {
      unit: 'per-connection',
      surface: 'builtin:feed',
      supportsOutboundReply: false,
      supportedActions: [],
    },
  }
}
