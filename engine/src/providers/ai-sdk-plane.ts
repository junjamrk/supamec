import { execFileSync } from 'node:child_process';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModelV4, ProviderV4 } from '@ai-sdk/provider';
import { createProviderRegistry, customProvider, wrapLanguageModel } from 'ai';
import { LocalGatewayProviderAdapter } from './adapters/local-gateway.js';
import type {
  DeclarativeSdkProviderConfig,
  LogicalModelRole,
  ProviderCommandAuthConfig,
} from './types.js';

// Suppress verbose AI SDK console warnings when falling back on compatible providers
(globalThis as Record<string, unknown>).AI_SDK_LOG_WARNINGS = false;

export class ModelBudgetExceededError extends Error {
  readonly code = 'MODEL_BUDGET_EXCEEDED';
  constructor(message: string) {
    super(message);
    this.name = 'ModelBudgetExceededError';
  }
}

export interface ModelBudgetLimits {
  maxDailyCalls: number;
  maxDailyTokens: number;
}

export interface ModelCallTelemetryEvent {
  role?: LogicalModelRole;
  providerId: string;
  modelId: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  ok: boolean;
  error?: string;
}

export interface BudgetSnapshot {
  dayKey: string;
  callsToday: number;
  inputTokensToday: number;
  outputTokensToday: number;
  totalTokensToday: number;
  limits: ModelBudgetLimits;
}

function currentDayKey(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function readDynamicSecret(
  envKey?: string,
  authCommand?: ProviderCommandAuthConfig,
): string | undefined {
  if (authCommand?.command) {
    try {
      const out = execFileSync(authCommand.command, authCommand.args ?? [], {
        encoding: 'utf8',
        timeout: authCommand.timeoutMs ?? 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const trimmed = out.trim();
      if (trimmed) return trimmed;
    } catch {
      // fall through to envKey
    }
  }
  if (envKey && process.env[envKey]?.trim()) {
    return process.env[envKey]!.trim();
  }
  return undefined;
}

/**
 * Transparently aggregates an SSE `/v1/responses` payload into a standard OpenAI Responses JSON
 * body when an upstream gateway (like `local-gateway`) streams SSE even for non-streaming requests.
 */
async function aggregateSseResponsesBodyIfNeeded(
  response: Response,
  requestBodyRaw: RequestInit['body'],
): Promise<Response> {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!response.ok || !contentType.includes('text/event-stream')) {
    return response;
  }
  let wantsStream = false;
  if (typeof requestBodyRaw === 'string') {
    try {
      const parsed = JSON.parse(requestBodyRaw) as { stream?: boolean };
      wantsStream = parsed.stream === true;
    } catch {
      wantsStream = false;
    }
  }
  if (wantsStream) {
    return response;
  }

  const text = await response.text();
  let responseId = 'resp_sse_agg';
  let model = 'unknown';
  let outputText = '';
  let completedResponseObj: Record<string, unknown> | null = null;
  let usage: Record<string, unknown> = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const evt = JSON.parse(payload) as Record<string, unknown>;
      const type = String(evt.type ?? '');
      const resp = evt.response as Record<string, unknown> | undefined;
      if (resp?.id && typeof resp.id === 'string') responseId = resp.id;
      if (resp?.model && typeof resp.model === 'string') model = resp.model;
      if (resp?.usage && typeof resp.usage === 'object') {
        usage = resp.usage as Record<string, unknown>;
      }
      if (type === 'response.output_text.delta' && typeof evt.delta === 'string') {
        outputText += evt.delta;
      } else if (type === 'response.completed' && resp && Array.isArray(resp.output)) {
        completedResponseObj = resp;
      }
    } catch {
      // ignore malformed SSE comment/chunk
    }
  }

  const synthesized =
    completedResponseObj ??
    ({
      id: responseId,
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      model,
      status: 'completed',
      output: [
        {
          type: 'message',
          id: `msg_${responseId}`,
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: outputText, annotations: [] }],
        },
      ],
      usage,
    } satisfies Record<string, unknown>);

  return new Response(JSON.stringify(synthesized), {
    status: response.status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export interface LanguageModelHubOptions {
  localGateway?: LocalGatewayProviderAdapter;
  declarativeProviders?: DeclarativeSdkProviderConfig[];
  fetchImpl?: typeof fetch;
  budgetLimits?: Partial<ModelBudgetLimits>;
  now?: () => number;
  onTelemetry?: (event: ModelCallTelemetryEvent) => void;
}

/**
 * Extensible Model Plane built on Vercel AI SDK (`ai` + `@ai-sdk/*`, OpenCode `provider.ts` pattern).
 *
 * - Supports `local-gateway` as a standard plug-in provider (dynamic PID discovery + `0600` key rotation).
 * - Supports zero-code declarative providers (`openai`, `openai-compatible` for Ark/DeepSeek/OpenRouter/Ollama, `anthropic`).
 * - Supports programmatic registration of any `@ai-sdk/provider` `ProviderV4` or custom `LanguageModelV4`.
 * - Wraps every resolved model with budget circuit-breaker + telemetry middleware.
 */
export class LanguageModelHub {
  private readonly localGateway: LocalGatewayProviderAdapter;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly onTelemetry?: (event: ModelCallTelemetryEvent) => void;
  private readonly declarativeConfigs = new Map<string, DeclarativeSdkProviderConfig>();
  private readonly customProviders = new Map<string, ProviderV4>();

  private limits: ModelBudgetLimits;
  private dayKey: string;
  private callsToday = 0;
  private inputTokensToday = 0;
  private outputTokensToday = 0;

  constructor(opts: LanguageModelHubOptions = {}) {
    this.localGateway = opts.localGateway ?? new LocalGatewayProviderAdapter({ fetchImpl: opts.fetchImpl });
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.now = opts.now ?? (() => Date.now());
    this.onTelemetry = opts.onTelemetry;
    this.limits = {
      maxDailyCalls: opts.budgetLimits?.maxDailyCalls ?? 2_000,
      maxDailyTokens: opts.budgetLimits?.maxDailyTokens ?? 8_000_000,
    };
    this.dayKey = currentDayKey(this.now());

    for (const cfg of opts.declarativeProviders ?? []) {
      if (cfg.enabled !== false) {
        this.declarativeConfigs.set(cfg.id.toLowerCase(), cfg);
      }
    }
  }

  getLocalGatewayAdapter(): LocalGatewayProviderAdapter {
    return this.localGateway;
  }

  setBudgetLimits(limits: Partial<ModelBudgetLimits>): void {
    if (limits.maxDailyCalls !== undefined) this.limits.maxDailyCalls = limits.maxDailyCalls;
    if (limits.maxDailyTokens !== undefined) this.limits.maxDailyTokens = limits.maxDailyTokens;
  }

  getBudgetSnapshot(): BudgetSnapshot {
    this.rolloverDayIfNeeded();
    return {
      dayKey: this.dayKey,
      callsToday: this.callsToday,
      inputTokensToday: this.inputTokensToday,
      outputTokensToday: this.outputTokensToday,
      totalTokensToday: this.inputTokensToday + this.outputTokensToday,
      limits: { ...this.limits },
    };
  }

  private rolloverDayIfNeeded(): void {
    const today = currentDayKey(this.now());
    if (today !== this.dayKey) {
      this.dayKey = today;
      this.callsToday = 0;
      this.inputTokensToday = 0;
      this.outputTokensToday = 0;
    }
  }

  private assertWithinBudget(): void {
    this.rolloverDayIfNeeded();
    if (this.callsToday >= this.limits.maxDailyCalls) {
      throw new ModelBudgetExceededError(
        `Daily model call budget reached (${this.callsToday}/${this.limits.maxDailyCalls})`,
      );
    }
    const total = this.inputTokensToday + this.outputTokensToday;
    if (total >= this.limits.maxDailyTokens) {
      throw new ModelBudgetExceededError(
        `Daily model token budget reached (${total}/${this.limits.maxDailyTokens})`,
      );
    }
  }

  private recordUsage(
    meta: { role?: LogicalModelRole; providerId: string; modelId: string; startedAt: number },
    usage: { inputTokens?: number; outputTokens?: number } | undefined,
    ok: boolean,
    error?: string,
  ): void {
    this.rolloverDayIfNeeded();
    const inTok = usage?.inputTokens ?? 0;
    const outTok = usage?.outputTokens ?? 0;
    this.callsToday += 1;
    this.inputTokensToday += inTok;
    this.outputTokensToday += outTok;
    this.onTelemetry?.({
      role: meta.role,
      providerId: meta.providerId,
      modelId: meta.modelId,
      latencyMs: Math.max(0, this.now() - meta.startedAt),
      inputTokens: inTok,
      outputTokens: outTok,
      totalTokens: inTok + outTok,
      ok,
      error,
    });
  }

  /** Register a declarative AI SDK provider (`openai`, `openai-compatible`, `anthropic`, `local-gateway`). */
  registerDeclarativeProvider(config: DeclarativeSdkProviderConfig): void {
    if (!config.enabled) {
      this.declarativeConfigs.delete(config.id.toLowerCase());
      return;
    }
    this.declarativeConfigs.set(config.id.toLowerCase(), config);
  }

  /** Register any community `@ai-sdk/*` `ProviderV4` instance directly (zero core changes needed). */
  registerSdkProvider(id: string, provider: ProviderV4): void {
    this.customProviders.set(id.trim().toLowerCase(), provider);
  }

  listRegisteredProviderIds(): string[] {
    const ids = new Set<string>(['local-gateway', 'openai', 'anthropic']);
    for (const k of this.declarativeConfigs.keys()) ids.add(k);
    for (const k of this.customProviders.keys()) ids.add(k);
    return [...ids];
  }

  private buildLocalGatewayProvider(): ProviderV4 {
    const gwFetch: typeof fetch = async (input, init) => {
      const dynamicKey = this.localGateway.readRuntimeApiKey() ?? '';
      const headers = new Headers(init?.headers);
      if (dynamicKey) {
        headers.set('Authorization', `Bearer ${dynamicKey}`);
      }
      if (!headers.has('x-openai-actor-authorization')) {
        headers.set('x-openai-actor-authorization', 'supamec');
      }
      const res = await this.fetchImpl(input, { ...init, headers });
      return aggregateSseResponsesBodyIfNeeded(res, init?.body);
    };

    const baseURL = this.localGateway.resolveBaseUrl();
    const openai = createOpenAI({
      baseURL,
      apiKey: 'smc-dynamic-runtime-key',
      fetch: gwFetch,
    });

    return customProvider({
      languageModels: {},
      fallbackProvider: {
        specificationVersion: 'v4',
        languageModel: (modelId: string) => openai.responses(modelId),
        embeddingModel: (modelId: string) => openai.embeddingModel(modelId),
        imageModel: (modelId: string) => openai.imageModel(modelId),
      },
    });
  }

  private buildDeclarativeProvider(cfg: DeclarativeSdkProviderConfig): ProviderV4 {
    if (cfg.kind === 'local-gateway') {
      return this.buildLocalGatewayProvider();
    }

    const dynamicFetch: typeof fetch = async (input, init) => {
      const secret = readDynamicSecret(cfg.envKey, cfg.authCommand);
      const headers = new Headers(init?.headers);
      for (const [k, v] of Object.entries(cfg.httpHeaders ?? {})) {
        headers.set(k, v);
      }
      if (secret) {
        if (cfg.kind === 'anthropic') {
          headers.set('x-api-key', secret);
        } else {
          headers.set('Authorization', `Bearer ${secret}`);
        }
      }
      const res = await this.fetchImpl(input, { ...init, headers });
      return cfg.wireMode === 'responses'
        ? aggregateSseResponsesBodyIfNeeded(res, init?.body)
        : res;
    };

    if (cfg.kind === 'anthropic') {
      return createAnthropic({
        baseURL: cfg.baseUrl,
        apiKey: readDynamicSecret(cfg.envKey ?? 'ANTHROPIC_API_KEY', cfg.authCommand) ?? 'missing-key',
        headers: cfg.httpHeaders,
        fetch: dynamicFetch,
      });
    }

    if (cfg.kind === 'openai-compatible') {
      return createOpenAICompatible({
        name: cfg.id,
        baseURL: cfg.baseUrl ?? 'http://127.0.0.1:11434/v1',
        apiKey: readDynamicSecret(cfg.envKey, cfg.authCommand),
        headers: cfg.httpHeaders,
        fetch: dynamicFetch,
      });
    }

    // Default: `@ai-sdk/openai` supporting either `responses` or `chat`
    const openai = createOpenAI({
      baseURL: cfg.baseUrl,
      apiKey: readDynamicSecret(cfg.envKey ?? 'OPENAI_API_KEY', cfg.authCommand) ?? 'missing-key',
      headers: cfg.httpHeaders,
      fetch: dynamicFetch,
    });
    const useChat = cfg.wireMode === 'chat';
    return customProvider({
      languageModels: {},
      fallbackProvider: {
        specificationVersion: 'v4',
        languageModel: (modelId: string) => (useChat ? openai.chat(modelId) : openai.responses(modelId)),
        embeddingModel: (modelId: string) => openai.embeddingModel(modelId),
        imageModel: (modelId: string) => openai.imageModel(modelId),
      },
    });
  }

  /** Build a live Vercel AI SDK `ProviderRegistry` combining built-in, declarative, and custom providers. */
  buildRegistry() {
    const providers: Record<string, ProviderV4> = {
      'local-gateway': this.buildLocalGatewayProvider(),
      openai: createOpenAI({ fetch: this.fetchImpl }),
      anthropic: createAnthropic({ fetch: this.fetchImpl }),
    };

    for (const [id, cfg] of this.declarativeConfigs.entries()) {
      providers[id] = this.buildDeclarativeProvider(cfg);
    }
    for (const [id, prov] of this.customProviders.entries()) {
      providers[id] = prov;
    }

    return createProviderRegistry(providers, { separator: ':' });
  }

  /**
   * Resolves a wrapped `LanguageModelV4` for `providerId` + `modelId` with budget + telemetry middleware.
   */
  resolveModel(providerId: string, modelId: string, role?: LogicalModelRole): LanguageModelV4 {
    const cleanProvider = providerId.trim().toLowerCase();
    const cleanModel = modelId.trim();
    const registry = this.buildRegistry();
    const baseModel = registry.languageModel(`${cleanProvider}:${cleanModel}` as `${string}:${string}`);

    return wrapLanguageModel({
      model: baseModel,
      middleware: {
        specificationVersion: 'v4',
        transformParams: async ({ params }) => {
          this.assertWithinBudget();
          return params;
        },
        wrapGenerate: async ({ doGenerate }) => {
          const startedAt = this.now();
          try {
            const result = await doGenerate();
            this.recordUsage(
              {
                role,
                providerId: cleanProvider,
                modelId: cleanModel,
                startedAt,
              },
              {
                inputTokens: result.usage?.inputTokens.total,
                outputTokens: result.usage?.outputTokens.total,
              },
              true,
            );
            return result;
          } catch (err) {
            this.recordUsage(
              { role, providerId: cleanProvider, modelId: cleanModel, startedAt },
              undefined,
              false,
              err instanceof Error ? err.message : String(err),
            );
            throw err;
          }
        },
        wrapStream: async ({ doStream }) => {
          const startedAt = this.now();
          try {
            const result = await doStream();
            this.recordUsage(
              { role, providerId: cleanProvider, modelId: cleanModel, startedAt },
              undefined,
              true,
            );
            return result;
          } catch (err) {
            this.recordUsage(
              { role, providerId: cleanProvider, modelId: cleanModel, startedAt },
              undefined,
              false,
              err instanceof Error ? err.message : String(err),
            );
            throw err;
          }
        },
      },
    });
  }
}
