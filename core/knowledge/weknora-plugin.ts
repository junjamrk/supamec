import type { BrainKind, SensitivityLevel, TrustTag } from './trust.ts'

export interface WeKnoraPluginConfig {
  enabled?: boolean
  endpoint?: string
  knowledgeBaseId?: string
  timeoutMs?: number
  transport?: WeKnoraTransport
}

export interface WeKnoraDocumentInput {
  brain: BrainKind
  slug: string
  title: string
  content: string
  sensitivity: SensitivityLevel
  maxSensitivity?: SensitivityLevel
  trustTag: TrustTag
  mimeType?: string
}

export interface WeKnoraSearchInput {
  query: string
  brain?: BrainKind
  maxSensitivity?: SensitivityLevel
  limit?: number
}

export interface WeKnoraSearchHit {
  slug: string
  title: string
  excerpt: string
  score: number
  trustTag: TrustTag
  sensitivity: 'normal'
}

export interface WeKnoraIngestResult {
  accepted: boolean
  blocked: boolean
  reason?: 'disabled' | 'privacy_gate_blocked' | 'non_loopback_endpoint' | 'transport_error'
}

export interface WeKnoraSearchResult {
  enabled: boolean
  blocked: boolean
  reason?: 'disabled' | 'privacy_gate_blocked' | 'non_loopback_endpoint' | 'transport_error'
  hits: WeKnoraSearchHit[]
}

export interface WeKnoraTransport {
  ingest(endpoint: string, kbId: string, payload: WeKnoraDocumentInput): Promise<boolean>
  search(endpoint: string, kbId: string, query: string, limit: number): Promise<WeKnoraSearchHit[]>
}

function isLoopbackEndpoint(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1')
    )
  } catch {
    return false
  }
}

function createFetchWeKnoraTransport(timeoutMs: number): WeKnoraTransport {
  return {
    async ingest(endpoint, kbId, payload) {
      const res = await fetch(`${endpoint.replace(/\/$/, '')}/api/v1/knowledge-bases/${encodeURIComponent(kbId)}/documents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: payload.slug,
          title: payload.title,
          content: payload.content,
          mimeType: payload.mimeType ?? 'text/markdown',
          trustTag: payload.trustTag,
          sensitivity: payload.sensitivity,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      return res.ok
    },
    async search(endpoint, kbId, query, limit) {
      const res = await fetch(`${endpoint.replace(/\/$/, '')}/api/v1/knowledge-bases/${encodeURIComponent(kbId)}/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, limit }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) return []
      const data = (await res.json()) as { hits?: Array<Record<string, unknown>> }
      return (data.hits ?? []).map(h => ({
        slug: String(h.slug ?? ''),
        title: String(h.title ?? ''),
        excerpt: String(h.excerpt ?? ''),
        score: Number(h.score ?? 0),
        trustTag: 'third_party_untrusted' as const,
        sensitivity: 'normal' as const,
      })).filter(h => h.slug.length > 0)
    },
  }
}

export class WeKnoraSidecarPlugin {
  readonly enabled: boolean
  readonly endpoint: string
  readonly knowledgeBaseId: string
  private readonly transport: WeKnoraTransport

  constructor(config: WeKnoraPluginConfig = {}) {
    this.enabled = config.enabled === true
    this.endpoint = config.endpoint ?? 'http://127.0.0.1:8088'
    this.knowledgeBaseId = config.knowledgeBaseId ?? 'work-brain'
    this.transport = config.transport ?? createFetchWeKnoraTransport(config.timeoutMs ?? 5_000)
  }

  /**
   * Privacy gate:
   * - Disabled by default (`enabled: false`).
   * - Strictly gated behind `maxSensitivity !== 'l4'` and `brain !== 'private'`.
   * - Only `'normal'` (`<= L2`) documents may cross to the WeKnora sidecar.
   */
  isPermitted(opts: { brain?: BrainKind, sensitivity?: SensitivityLevel, maxSensitivity?: SensitivityLevel }): boolean {
    if (!this.enabled) return false
    if (opts.brain === 'private') return false
    if (opts.maxSensitivity === 'l4') return false
    if (opts.sensitivity !== undefined && opts.sensitivity !== 'normal') return false
    return true
  }

  async ingestDocument(doc: WeKnoraDocumentInput): Promise<WeKnoraIngestResult> {
    if (!this.enabled) {
      return { accepted: false, blocked: false, reason: 'disabled' }
    }
    if (!this.isPermitted({ brain: doc.brain, sensitivity: doc.sensitivity, maxSensitivity: doc.maxSensitivity })) {
      return { accepted: false, blocked: true, reason: 'privacy_gate_blocked' }
    }
    if (!isLoopbackEndpoint(this.endpoint)) {
      return { accepted: false, blocked: true, reason: 'non_loopback_endpoint' }
    }
    try {
      const ok = await this.transport.ingest(this.endpoint, this.knowledgeBaseId, doc)
      return ok ? { accepted: true, blocked: false } : { accepted: false, blocked: false, reason: 'transport_error' }
    } catch {
      return { accepted: false, blocked: false, reason: 'transport_error' }
    }
  }

  async search(input: WeKnoraSearchInput): Promise<WeKnoraSearchResult> {
    if (!this.enabled) {
      return { enabled: false, blocked: false, reason: 'disabled', hits: [] }
    }
    if (!this.isPermitted({ brain: input.brain ?? 'work', maxSensitivity: input.maxSensitivity ?? 'normal' })) {
      return { enabled: true, blocked: true, reason: 'privacy_gate_blocked', hits: [] }
    }
    if (!isLoopbackEndpoint(this.endpoint)) {
      return { enabled: true, blocked: true, reason: 'non_loopback_endpoint', hits: [] }
    }
    try {
      const hits = await this.transport.search(
        this.endpoint,
        this.knowledgeBaseId,
        input.query,
        Math.max(1, Math.min(20, input.limit ?? 8)),
      )
      return { enabled: true, blocked: false, hits }
    } catch {
      return { enabled: true, blocked: false, reason: 'transport_error', hits: [] }
    }
  }
}
