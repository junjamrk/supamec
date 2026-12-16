import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  LocalGatewayProviderConfig,
  CodexProviderAdapter,
  CodexProviderTomlSpec,
  ModelDescriptor,
  ProviderCapabilities,
  ProviderCommandAuthConfig,
  ProviderHealth,
  ProviderProbeResult,
} from '../types.js';

const DEFAULT_GATEWAY_BASE_URL = 'http://127.0.0.1:8788/v1';
const INTERNAL_RESERVED_PORTS = new Set([8787, 8318]);
const PREFERRED_ASTRA_MODELS = [
  'Aiden/pro-gpt-6-astra',
  'Aiden/pro-gpt-6.1-sol',
  'Aiden/gpt-6-astra',
  'Aiden/gpt-6.1-sol',
  'Traex/GPT-6-Astra',
  'Gateway/gpt-6-astra',
];

interface GatewayPidState {
  pid?: number;
  url?: string;
  openaiBaseUrl?: string;
  startedAt?: string;
  routing?: { mode?: string; ppeEnv?: string; source?: string };
}

function defaultGatewayDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME?.trim();
  const base = xdg || join(homedir(), '.local', 'share');
  return join(base, 'local-gateway', 'data', 'gateway');
}

function defaultGatewayHomeDir(): string {
  return join(homedir(), '.codex', 'gateway-home');
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`;
}

function isSafeLoopbackBaseUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (INTERNAL_RESERVED_PORTS.has(port)) return false;
    return true;
  } catch {
    return false;
  }
}

function formatDisplayName(id: string): string {
  const slash = id.indexOf('/');
  if (slash > 0) {
    return `${id.slice(0, slash)} · ${id.slice(slash + 1)}`;
  }
  return id;
}

function buildCatAuthCommand(tokenPath: string): ProviderCommandAuthConfig {
  if (process.platform === 'win32') {
    return {
      command: 'cmd',
      args: ['/c', 'type', tokenPath],
      timeoutMs: 1000,
      refreshIntervalMs: 0,
    };
  }
  return {
    command: '/bin/cat',
    args: [tokenPath],
    timeoutMs: 1000,
    refreshIntervalMs: 0,
  };
}

export interface LocalGatewayAdapterOptions {
  config?: Partial<LocalGatewayProviderConfig>;
  fetchImpl?: typeof fetch;
  /** Optional override for live PID liveness checks in unit tests. */
  isPidAliveFn?: (pid: number) => boolean;
}

/**
 * First-party adapter for `supamec gateway codex` (from `task-workbench/apps/task_api/cli`).
 *
 * Automatically discovers:
 * - Active gateway listener from `~/.local/share/local-gateway/data/gateway/gateway.pid.json`
 * - Rotating `0600` bearer key at `~/.local/share/local-gateway/data/gateway/runtime/api-key`
 * - Rich Codex model catalog at `~/.config/supamec/gateway-home/model-catalog.json` + live `GET /v1/models`
 * - Exposes Aiden / SupaMec / Traex models including `Aiden/pro-gpt-6-astra` (Ark deployment)
 */
export class LocalGatewayProviderAdapter implements CodexProviderAdapter {
  readonly id = 'local-gateway';
  readonly kind = 'local-gateway' as const;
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

  private readonly config: LocalGatewayProviderConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly isPidAliveFn: (pid: number) => boolean;
  private cachedModels: ModelDescriptor[] = [];

  constructor(opts: LocalGatewayAdapterOptions = {}) {
    this.config = {
      id: 'local-gateway',
      kind: 'local-gateway',
      name: opts.config?.name ?? 'SupaMec Gateway (Aiden / SupaMec / Traex)',
      enabled: opts.config?.enabled ?? true,
      baseUrl: opts.config?.baseUrl,
      gatewayDataDir: opts.config?.gatewayDataDir,
      gatewayHomeDir: opts.config?.gatewayHomeDir,
      defaultModel: opts.config?.defaultModel,
    };
    this.name = this.config.name;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.isPidAliveFn = opts.isPidAliveFn ?? isPidAlive;
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  getGatewayDataDir(): string {
    return this.config.gatewayDataDir ?? defaultGatewayDataDir();
  }

  getGatewayHomeDir(): string {
    return this.config.gatewayHomeDir ?? defaultGatewayHomeDir();
  }

  getRuntimeApiKeyPath(): string {
    return join(this.getGatewayDataDir(), 'runtime', 'api-key');
  }

  getModelCatalogPath(): string | undefined {
    const p = join(this.getGatewayHomeDir(), 'model-catalog.json');
    return existsSync(p) ? p : undefined;
  }

  readPidState(): { state: GatewayPidState | null; alive: boolean } {
    const pidFile = join(this.getGatewayDataDir(), 'gateway.pid.json');
    if (!existsSync(pidFile)) return { state: null, alive: false };
    try {
      const parsed = JSON.parse(readFileSync(pidFile, 'utf8')) as GatewayPidState;
      const pid = typeof parsed.pid === 'number' ? parsed.pid : 0;
      const alive = pid > 0 && this.isPidAliveFn(pid);
      return { state: parsed, alive };
    } catch {
      return { state: null, alive: false };
    }
  }

  resolveBaseUrl(): string {
    if (this.config.baseUrl?.trim()) {
      return normalizeBaseUrl(this.config.baseUrl);
    }
    const { state, alive } = this.readPidState();
    const candidate = state?.openaiBaseUrl || (state?.url ? normalizeBaseUrl(state.url) : undefined);
    if (alive && candidate && isSafeLoopbackBaseUrl(candidate)) {
      return normalizeBaseUrl(candidate);
    }
    return DEFAULT_GATEWAY_BASE_URL;
  }

  readRuntimeApiKey(): string | undefined {
    const paths = [
      this.getRuntimeApiKeyPath(),
      join(this.getGatewayHomeDir(), 'modelhub-bridge-api-key'),
    ];
    for (const p of paths) {
      try {
        if (!existsSync(p)) continue;
        const st = statSync(p);
        if (!st.isFile() || st.size > 64 * 1024) continue;
        const val = readFileSync(p, 'utf8').trim();
        if (val) return val;
      } catch {
        // continue
      }
    }
    return undefined;
  }

  private readCatalogFileModels(): Map<string, ModelDescriptor> {
    const map = new Map<string, ModelDescriptor>();
    const catalogPath = this.getModelCatalogPath();
    if (!catalogPath) return map;
    try {
      const parsed = JSON.parse(readFileSync(catalogPath, 'utf8')) as {
        models?: Array<{
          slug?: string;
          id?: string;
          display_name?: string;
          context_window?: number;
          default_reasoning_level?: string;
          supported_reasoning_levels?: Array<{ effort?: string } | string>;
          input_modalities?: string[];
        }>;
      };
      for (const m of parsed.models ?? []) {
        const id = (m.slug || m.id || '').trim();
        if (!id) continue;
        const efforts = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels
              .map((r) => (typeof r === 'string' ? r : r?.effort || ''))
              .filter(Boolean)
          : undefined;
        const slash = id.indexOf('/');
        const upstream = slash > 0 ? id.slice(0, slash).toLowerCase() : 'supamec';
        map.set(id, {
          id,
          displayName: m.display_name?.trim() || formatDisplayName(id),
          upstream,
          contextWindow: typeof m.context_window === 'number' ? m.context_window : undefined,
          supportedEfforts: efforts,
          defaultEffort: m.default_reasoning_level,
          supportsVision: Array.isArray(m.input_modalities)
            ? m.input_modalities.includes('image')
            : true,
        });
      }
    } catch {
      // ignore invalid catalog file
    }
    return map;
  }

  private choosePreferredModel(models: ModelDescriptor[]): string {
    if (this.config.defaultModel?.trim()) {
      const exact = models.find((m) => m.id === this.config.defaultModel!.trim());
      if (exact) return exact.id;
    }
    for (const pref of PREFERRED_ASTRA_MODELS) {
      const hit = models.find((m) => m.id === pref);
      if (hit) return hit.id;
    }
    return models[0]?.id || this.config.defaultModel?.trim() || 'Aiden/pro-gpt-6-astra';
  }

  getDefaultModel(): string {
    if (this.cachedModels.length > 0) {
      return this.choosePreferredModel(this.cachedModels);
    }
    const fromCatalog = [...this.readCatalogFileModels().values()];
    if (fromCatalog.length > 0) {
      return this.choosePreferredModel(fromCatalog);
    }
    return this.config.defaultModel?.trim() || 'Aiden/pro-gpt-6-astra';
  }

  async listModels(): Promise<ModelDescriptor[]> {
    const merged = this.readCatalogFileModels();
    const baseUrl = this.resolveBaseUrl();
    const apiKey = this.readRuntimeApiKey();

    try {
      const headers: Record<string, string> = {
        'x-openai-actor-authorization': 'local-gateway',
      };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const res = await this.fetchImpl(`${baseUrl}/models`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(4_000),
      });
      if (res.ok) {
        const body = (await res.json()) as {
          data?: Array<{
            id?: string;
            owned_by?: string;
            context_window?: number;
            reasoning?: { supported_efforts?: string[]; default_effort?: string };
          }>;
        };
        for (const item of body.data ?? []) {
          const id = (item.id || '').trim();
          if (!id) continue;
          const prev = merged.get(id);
          const slash = id.indexOf('/');
          const upstream =
            slash > 0
              ? id.slice(0, slash).toLowerCase()
              : (item.owned_by || 'local').replace(/^gw-/, '').toLowerCase();
          merged.set(id, {
            id,
            displayName: prev?.displayName || formatDisplayName(id),
            upstream,
            contextWindow: item.context_window ?? prev?.contextWindow ?? 272_000,
            supportedEfforts: item.reasoning?.supported_efforts ?? prev?.supportedEfforts ?? ['low', 'medium', 'high'],
            defaultEffort: item.reasoning?.default_effort ?? prev?.defaultEffort ?? 'medium',
            supportsVision: prev?.supportsVision ?? true,
            note:
              id === 'Aiden/pro-gpt-6-astra'
                ? '方舟实时可用（推荐）'
                : id === 'Aiden/PRO-GPT-6-Astra'
                  ? '旧 ModelHub 别名（若报 -1028 请选 Aiden/pro-gpt-6-astra）'
                  : prev?.note,
          });
        }
      }
    } catch {
      // Keep local model-catalog.json fallback when gateway is offline
    }

    // Annotate known live vs deprecated Astra entries even when loaded solely from catalog
    const liveAstra = merged.get('Aiden/pro-gpt-6-astra');
    if (liveAstra && !liveAstra.note) liveAstra.note = '方舟实时可用（推荐）';
    const legacyAstra = merged.get('Aiden/PRO-GPT-6-Astra');
    if (legacyAstra && !legacyAstra.note) {
      legacyAstra.note = '旧 ModelHub 别名（若报 -1028 请选 Aiden/pro-gpt-6-astra）';
    }

    // Sort preferred models first so `Aiden/pro-gpt-6-astra` is right at the top
    const list = [...merged.values()].sort((a, b) => {
      const ia = PREFERRED_ASTRA_MODELS.indexOf(a.id);
      const ib = PREFERRED_ASTRA_MODELS.indexOf(b.id);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return a.id.localeCompare(b.id);
    });

    this.cachedModels = list;
    return list;
  }

  async checkHealth(): Promise<ProviderHealth> {
    const startedAt = Date.now();
    const baseUrl = this.resolveBaseUrl();
    const { state: pidState, alive } = this.readPidState();
    const apiKey = this.readRuntimeApiKey();

    try {
      const headers: Record<string, string> = {
        'x-openai-actor-authorization': 'local-gateway',
      };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const res = await this.fetchImpl(`${baseUrl}/models`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(3_500),
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      if (res.ok) {
        const body = (await res.json()) as { data?: unknown[] };
        const count = Array.isArray(body.data) ? body.data.length : 0;
        return {
          status: count > 0 ? 'healthy' : 'degraded',
          latencyMs,
          detail: `SupaMec Gateway 在线（${baseUrl}，${count} 个实时模型${pidState?.routing?.ppeEnv ? `，路由 PPE: ${pidState.routing.ppeEnv}` : ''}）`,
          checkedAt: Date.now(),
          baseUrl,
          pid: alive ? pidState?.pid : undefined,
          routing: pidState?.routing?.mode
            ? { mode: pidState.routing.mode, ppeEnv: pidState.routing.ppeEnv }
            : undefined,
        };
      }
      return {
        status: 'degraded',
        latencyMs,
        detail: `SupaMec Gateway 返回 HTTP ${res.status}${res.status === 401 ? '（runtime/api-key 不可读或已失效）' : ''}`,
        checkedAt: Date.now(),
        baseUrl,
        pid: alive ? pidState?.pid : undefined,
      };
    } catch (err) {
      return {
        status: 'unavailable',
        latencyMs: Math.max(0, Date.now() - startedAt),
        detail: alive
          ? `无法连接 SupaMec Gateway (${baseUrl})：${err instanceof Error ? err.message : String(err)}`
          : `未检测到运行中的 SupaMec Gateway（请先运行 supamec gateway start 或 supamec gateway codex）`,
        checkedAt: Date.now(),
        baseUrl,
      };
    }
  }

  async probeModel(modelId: string): Promise<ProviderProbeResult> {
    const startedAt = Date.now();
    const targetModel = modelId.trim() || this.getDefaultModel();
    const baseUrl = this.resolveBaseUrl();
    const apiKey = this.readRuntimeApiKey();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-openai-actor-authorization': 'local-gateway',
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    try {
      const res = await this.fetchImpl(`${baseUrl}/responses`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: targetModel,
          stream: true,
          instructions: 'Reply with OK',
          input: [
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: 'Reply with exact token OK' }],
            },
          ],
        }),
        signal: AbortSignal.timeout(18_000),
      });

      const latencyMs = Math.max(0, Date.now() - startedAt);
      const ct = (res.headers.get('content-type') || '').toLowerCase();

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        let errMsg = `HTTP ${res.status}`;
        let suggestedModel: string | undefined;
        try {
          const parsed = JSON.parse(errText) as { error?: { code?: string; message?: string } };
          if (parsed.error?.message) {
            errMsg = `${parsed.error.code ? `[${parsed.error.code}] ` : ''}${parsed.error.message}`;
          }
          if (parsed.error?.code === '-1028' || /modelhub下线|迁移至方舟/i.test(errMsg)) {
            suggestedModel = 'Aiden/pro-gpt-6-astra';
          }
        } catch {
          if (errText.trim()) errMsg = errText.trim().slice(0, 240);
        }
        return {
          ok: false,
          providerId: this.id,
          model: targetModel,
          latencyMs,
          statusCode: res.status,
          error: errMsg,
          ...(suggestedModel ? { suggestedModel } : {}),
        };
      }

      // Stream response: read until first `response.created` or `response.output_text.delta` or EOF (fast probe!)
      if (ct.includes('text/event-stream') && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let upstreamModel: string | undefined;
        let preview = '';
        try {
          for (let i = 0; i < 40; i += 1) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() ?? '';
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith('data:')) continue;
              const rawJson = trimmed.slice(5).trim();
              if (!rawJson || rawJson === '[DONE]') continue;
              try {
                const ev = JSON.parse(rawJson) as {
                  type?: string;
                  delta?: string;
                  response?: { model?: string; status?: string };
                  error?: { code?: string; message?: string };
                };
                if (ev.error?.message) {
                  await reader.cancel().catch(() => {});
                  return {
                    ok: false,
                    providerId: this.id,
                    model: targetModel,
                    latencyMs: Math.max(0, Date.now() - startedAt),
                    statusCode: res.status,
                    error: ev.error.message,
                    ...(ev.error.code === '-1028' ? { suggestedModel: 'Aiden/pro-gpt-6-astra' } : {}),
                  };
                }
                if (ev.response?.model) upstreamModel = ev.response.model;
                if (ev.type === 'response.output_text.delta' && typeof ev.delta === 'string') {
                  preview += ev.delta;
                }
                if (ev.type === 'response.completed' || preview.length >= 2) {
                  await reader.cancel().catch(() => {});
                  return {
                    ok: true,
                    providerId: this.id,
                    model: targetModel,
                    latencyMs: Math.max(0, Date.now() - startedAt),
                    statusCode: res.status,
                    upstreamModel,
                    responsePreview: preview.trim() || 'SSE response.created OK',
                  };
                }
              } catch {
                // ignore partial/non-JSON SSE line
              }
            }
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
        if (upstreamModel) {
          return {
            ok: true,
            providerId: this.id,
            model: targetModel,
            latencyMs: Math.max(0, Date.now() - startedAt),
            statusCode: res.status,
            upstreamModel,
            responsePreview: preview.trim() || 'SSE response.created OK',
          };
        }
      }

      const bodyText = await res.text().catch(() => '');
      return {
        ok: true,
        providerId: this.id,
        model: targetModel,
        latencyMs: Math.max(0, Date.now() - startedAt),
        statusCode: res.status,
        responsePreview: bodyText.slice(0, 160) || 'HTTP 200 OK',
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
    const baseUrl = this.resolveBaseUrl();
    const apiKeyPath = this.getRuntimeApiKeyPath();
    const hasKeyFile = existsSync(apiKeyPath);
    return {
      codexProviderId: 'supamec',
      displayName: 'SupaMec',
      baseUrl,
      wireApi: 'responses',
      requiresOpenaiAuth: false,
      httpHeaders: {
        'x-openai-actor-authorization': 'local-gateway',
      },
      ...(hasKeyFile ? { auth: buildCatAuthCommand(apiKeyPath) } : {}),
      modelCatalogJsonPath: this.getModelCatalogPath(),
      linkNativeAuthJson: false,
    };
  }

  getConfigSummary(): Record<string, unknown> {
    const { state, alive } = this.readPidState();
    return {
      baseUrl: this.resolveBaseUrl(),
      gatewayDataDir: this.getGatewayDataDir(),
      apiKeyPath: this.getRuntimeApiKeyPath(),
      apiKeyPresent: existsSync(this.getRuntimeApiKeyPath()),
      modelCatalogPath: this.getModelCatalogPath() ?? null,
      pid: alive ? state?.pid : null,
      routing: state?.routing ?? null,
    };
  }
}
