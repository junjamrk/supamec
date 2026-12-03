import type {
  CodexProviderAdapter,
  CodexProviderTomlSpec,
  CustomResponsesProviderConfig,
  ModelDescriptor,
  ProviderCapabilities,
  ProviderHealth,
  ProviderProbeResult,
} from '../types.js';

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

/**
 * Generic pluggable adapter for ANY OpenAI Responses API compatible gateway
 * (`wire_api = "responses"`). Configured declaratively with zero code changes!
 */
export class CustomResponsesProviderAdapter implements CodexProviderAdapter {
  readonly id: string;
  readonly kind = 'custom-responses' as const;
  readonly name: string;
  readonly capabilities: ProviderCapabilities = {
    runsOwnToolLoop: true,
    sessionBound: true,
    wireApi: 'responses',
    streaming: true,
    reasoning: true,
    vision: true,
    dynamicModels: true,
  };

  readonly config: CustomResponsesProviderConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: CustomResponsesProviderConfig, opts: { fetchImpl?: typeof fetch } = {}) {
    this.config = {
      ...config,
      baseUrl: normalizeBaseUrl(config.baseUrl),
    };
    this.id = this.config.id;
    this.name = this.config.name;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  getDefaultModel(): string {
    return this.config.defaultModel?.trim() || this.config.models[0]?.id || '';
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      ...(this.config.httpHeaders ?? {}),
    };
    if (this.config.envKey) {
      const token = process.env[this.config.envKey]?.trim();
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    for (const [hName, envVar] of Object.entries(this.config.envHttpHeaders ?? {})) {
      const val = process.env[envVar]?.trim();
      if (val) headers[hName] = val;
    }
    return headers;
  }

  async checkHealth(): Promise<ProviderHealth> {
    const startedAt = Date.now();
    if (this.config.envKey && !process.env[this.config.envKey]?.trim() && !this.config.authCommand) {
      return {
        status: 'unavailable',
        detail: `缺少环境变量 ${this.config.envKey}`,
        checkedAt: Date.now(),
        baseUrl: this.config.baseUrl,
      };
    }
    try {
      const res = await this.fetchImpl(`${this.config.baseUrl}/models`, {
        method: 'GET',
        headers: this.buildHeaders(),
        signal: AbortSignal.timeout(4_000),
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      if (res.ok) {
        return {
          status: 'healthy',
          latencyMs,
          detail: `自定义 Responses 网关在线（${this.config.baseUrl}）`,
          checkedAt: Date.now(),
          baseUrl: this.config.baseUrl,
        };
      }
      return {
        status: 'degraded',
        latencyMs,
        detail: `网关 /models 返回 HTTP ${res.status}`,
        checkedAt: Date.now(),
        baseUrl: this.config.baseUrl,
      };
    } catch (err) {
      return {
        status: 'unavailable',
        latencyMs: Math.max(0, Date.now() - startedAt),
        detail: `连接失败：${err instanceof Error ? err.message : String(err)}`,
        checkedAt: Date.now(),
        baseUrl: this.config.baseUrl,
      };
    }
  }

  async listModels(): Promise<ModelDescriptor[]> {
    const map = new Map<string, ModelDescriptor>();
    for (const m of this.config.models) {
      map.set(m.id, {
        id: m.id,
        displayName: m.displayName?.trim() || `${this.name} · ${m.id}`,
        upstream: this.id,
        contextWindow: m.contextWindow,
        supportedEfforts: m.supportedEfforts ?? ['low', 'medium', 'high'],
        supportsVision: true,
      });
    }
    try {
      const res = await this.fetchImpl(`${this.config.baseUrl}/models`, {
        method: 'GET',
        headers: this.buildHeaders(),
        signal: AbortSignal.timeout(3_500),
      });
      if (res.ok) {
        const body = (await res.json()) as { data?: Array<{ id?: string; context_window?: number }> };
        for (const item of body.data ?? []) {
          const id = (item.id || '').trim();
          if (!id || map.has(id)) continue;
          map.set(id, {
            id,
            displayName: `${this.name} · ${id}`,
            upstream: this.id,
            contextWindow: item.context_window,
            supportedEfforts: ['low', 'medium', 'high'],
            supportsVision: true,
          });
        }
      }
    } catch {
      // Fall back to declared models
    }
    return [...map.values()];
  }

  async probeModel(modelId: string): Promise<ProviderProbeResult> {
    const startedAt = Date.now();
    const targetModel = modelId.trim() || this.getDefaultModel();
    try {
      const res = await this.fetchImpl(`${this.config.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.buildHeaders(),
        },
        body: JSON.stringify({
          model: targetModel,
          input: 'Reply OK',
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const text = await res.text().catch(() => '');
      return {
        ok: res.ok,
        providerId: this.id,
        model: targetModel,
        latencyMs,
        statusCode: res.status,
        ...(res.ok ? { responsePreview: text.slice(0, 160) || 'OK' } : { error: text.slice(0, 240) || `HTTP ${res.status}` }),
      };
    } catch (err) {
      return {
        ok: false,
        providerId: this.id,
        model: targetModel,
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async buildTomlSpec(): Promise<CodexProviderTomlSpec> {
    return {
      codexProviderId: this.id.replace(/[^a-zA-Z0-9_]/g, '_'),
      displayName: this.name,
      baseUrl: this.config.baseUrl,
      wireApi: 'responses',
      requiresOpenaiAuth: this.config.requiresOpenaiAuth ?? false,
      envKey: this.config.envKey,
      httpHeaders: this.config.httpHeaders,
      envHttpHeaders: this.config.envHttpHeaders,
      auth: this.config.authCommand,
      modelCatalogJsonPath: this.config.modelCatalogJsonPath,
      linkNativeAuthJson: Boolean(this.config.requiresOpenaiAuth),
    };
  }

  getConfigSummary(): Record<string, unknown> {
    return {
      baseUrl: this.config.baseUrl,
      envKey: this.config.envKey ?? null,
      hasAuthCommand: Boolean(this.config.authCommand),
      declaredModels: this.config.models.length,
    };
  }
}
