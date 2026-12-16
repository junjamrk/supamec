/**
 * Standalone Pluggable Provider Module — Core Types
 *
 * Strictly zero reverse dependencies on SupaMec's `twin.ts`, `db.ts`, `sensors/`, or `jobs/`.
 * Designed to wrap Codex CLI / `codex app-server` across heterogeneous model backends:
 * - `codex-native`: Local OpenAI/ChatGPT Codex login (`~/.codex/auth.json`)
 * - `local-gateway`: Local SupaMec Unified Codex Responses Gateway (`supamec gateway`, aggregating Aiden/Gateway/Traex)
 * - `custom-responses`: Any custom OpenAI Responses API compatible gateway (`wire_api = "responses"`)
 */

export type BuiltinProviderKind = 'codex-native' | 'local-gateway' | 'custom-responses';

export interface ProviderCapabilities {
  /** True when Codex CLI/app-server executes tools natively against this provider. */
  runsOwnToolLoop: boolean;
  /** True when threads/sessions are bound to this provider & working directory. */
  sessionBound: boolean;
  /** Modern Codex CLI (>= 0.100) strictly requires `responses` wire API. */
  wireApi: 'responses';
  streaming: boolean;
  reasoning: boolean;
  vision: boolean;
  dynamicModels: boolean;
}

export interface ModelDescriptor {
  /** Exact wire model ID sent to Codex / gateway (e.g. `Aiden/pro-gpt-6-astra` or `gpt-5.4`). */
  id: string;
  /** Human-friendly display label (e.g. `Aiden · Pro-GPT-6-Astra`). */
  displayName: string;
  /** Owning sub-provider / upstream namespace (e.g. `aiden`, `traex`, `supamec`, `openai`). */
  upstream?: string;
  contextWindow?: number;
  supportedEfforts?: string[];
  defaultEffort?: string;
  supportsVision?: boolean;
  /** True when the model is flagged as user-custom or legacy alias in gateway catalog. */
  isCustom?: boolean;
  /** Optional hint (e.g. live verified vs deprecated ModelHub alias). */
  note?: string;
}

export interface ProviderHealth {
  status: 'healthy' | 'degraded' | 'unavailable' | 'unknown';
  latencyMs?: number;
  detail: string;
  checkedAt: number;
  baseUrl?: string;
  pid?: number;
  routing?: { mode: string; ppeEnv?: string };
}

export interface ProviderProbeResult {
  ok: boolean;
  providerId: string;
  model: string;
  latencyMs: number;
  statusCode?: number;
  responsePreview?: string;
  upstreamModel?: string;
  error?: string;
  suggestedModel?: string;
}

/** Command-backed dynamic bearer auth matching Codex `[model_providers.<id>.auth]`. */
export interface ProviderCommandAuthConfig {
  command: string;
  args: string[];
  timeoutMs?: number;
  refreshIntervalMs?: number;
}

/** Discriminated union for declarative provider configuration (fail-closed via Zod). */
export interface CodexNativeProviderConfig {
  id: 'codex-native';
  kind: 'codex-native';
  name: string;
  enabled: boolean;
  sourceCodexHomeDir?: string;
  defaultModel?: string;
}

export interface LocalGatewayProviderConfig {
  id: 'local-gateway';
  kind: 'local-gateway';
  name: string;
  enabled: boolean;
  /** Override base URL (normally auto-discovered from `gateway.pid.json`, default `http://127.0.0.1:8788/v1`). */
  baseUrl?: string;
  /** Override SupaMec gateway data dir (default `~/.local/share/local-gateway/data/gateway`). */
  gatewayDataDir?: string;
  /** Override SupaMec Codex app-home dir (default `~/.config/supamec/gateway-home`). */
  gatewayHomeDir?: string;
  defaultModel?: string;
}

export interface CustomResponsesProviderConfig {
  id: string;
  kind: 'custom-responses';
  name: string;
  enabled: boolean;
  baseUrl: string;
  /** Env var name holding the Bearer token (never persisted plaintext secret). */
  envKey?: string;
  /** Optional command-backed dynamic Bearer token reader (like Codex `auth.command`). */
  authCommand?: ProviderCommandAuthConfig;
  /** Static HTTP headers forwarded on every request. */
  httpHeaders?: Record<string, string>;
  /** Env-var mapped HTTP headers (`headerName -> ENV_VAR`). */
  envHttpHeaders?: Record<string, string>;
  requiresOpenaiAuth?: boolean;
  modelCatalogJsonPath?: string;
  models: Array<{
    id: string;
    displayName?: string;
    contextWindow?: number;
    supportedEfforts?: string[];
  }>;
  defaultModel?: string;
}

export type ProviderConfig =
  | CodexNativeProviderConfig
  | LocalGatewayProviderConfig
  | CustomResponsesProviderConfig;

/** Logical cognitive roles decouple business callers from concrete vendors/models. */
export type LogicalModelRole = 'fast' | 'deep' | 'judge' | 'coding';

export interface RoleRouteTarget {
  providerId: string;
  model: string;
}

export interface RoleRouteBinding {
  primary: RoleRouteTarget;
  fallbacks?: RoleRouteTarget[];
}

/** Logical role -> `providerId/modelId` overrides (Vercel AI SDK alias pattern). */
export type RoleModelOverrides = Partial<
  Record<
    'fast' | 'deep' | 'judge' | 'coding' | 'triage' | 'chat' | 'investigate' | 'code' | 'meeting' | 'briefing',
    RoleRouteTarget
  >
>;

/** Declarative configuration for extensible Vercel AI SDK providers (`@ai-sdk/*`). */
export type SdkProviderDriverKind =
  | 'local-gateway'
  | 'openai'
  | 'openai-compatible'
  | 'anthropic';

export interface DeclarativeSdkProviderConfig {
  id: string;
  kind: SdkProviderDriverKind;
  name: string;
  enabled: boolean;
  baseUrl?: string;
  wireMode?: 'responses' | 'chat';
  envKey?: string;
  authCommand?: ProviderCommandAuthConfig;
  httpHeaders?: Record<string, string>;
  defaultModel?: string;
}

/** Persisted user selection stored in `<stateDir>/providers.json`. */
export interface ProvidersStoreData {
  version: 1;
  activeProviderId: string;
  activeModel: string;
  /** Optional model override per logical task role. */
  roleOverrides?: RoleModelOverrides;
  /** Optional per-role primary + fallback chain bindings for `fast/deep/judge/coding`. */
  roleBindings?: Partial<Record<LogicalModelRole, RoleRouteBinding>>;
  /** Optional declarative AI SDK providers (Ark, DeepSeek, OpenRouter, Ollama, Anthropic, etc.). */
  sdkProviders?: DeclarativeSdkProviderConfig[];
  /** User-registered custom Responses providers (plus overrides for built-ins). */
  customProviders: CustomResponsesProviderConfig[];
  updatedAt: number;
}

/**
 * Concrete materialization spec produced by a `CodexProviderAdapter` and rendered into
 * the isolated `<stateDir>/codex-home/config.toml` (NEVER mutating `~/.codex/config.toml`!).
 */
export interface CodexProviderTomlSpec {
  /** TOML section key under `[model_providers.<codexProviderId>]` (omit for native OpenAI default). */
  codexProviderId?: string;
  displayName?: string;
  baseUrl?: string;
  wireApi?: 'responses';
  requiresOpenaiAuth?: boolean;
  envKey?: string;
  httpHeaders?: Record<string, string>;
  envHttpHeaders?: Record<string, string>;
  auth?: ProviderCommandAuthConfig;
  /** Optional path to Codex-format `model-catalog.json`. */
  modelCatalogJsonPath?: string;
  /** Whether to symlink `~/.codex/auth.json` into isolated `CODEX_HOME`. */
  linkNativeAuthJson: boolean;
  /** Disable Codex native shadow memories in twin-managed isolated `CODEX_HOME` (default: true). */
  disableNativeMemories?: boolean;
  sourceCodexHomeDir?: string;
}

/** Output handed to `CodexAppServerRuntime` & `CodexRunner` when launching or hot-switching. */
export interface CodexLaunchPlan {
  providerId: string;
  providerName: string;
  providerKind: BuiltinProviderKind;
  /** TOML `model_provider` key (`undefined` for native OpenAI default). */
  codexModelProvider?: string;
  model: string;
  codexHomeDir: string;
  configTomlPath: string;
  extraEnv: Record<string, string | undefined>;
  extraCodexArgs: string[];
  baseUrl?: string;
  modelCatalogJsonPath?: string;
}

export interface ProviderRuntimeSnapshot {
  id: string;
  kind: BuiltinProviderKind;
  name: string;
  enabled: boolean;
  active: boolean;
  capabilities: ProviderCapabilities;
  health: ProviderHealth;
  models: ModelDescriptor[];
  defaultModel: string;
  baseUrl?: string;
  configSummary?: Record<string, unknown>;
}

/** Core pluggable Provider contract implemented by every adapter. */
export interface CodexProviderAdapter {
  readonly id: string;
  readonly kind: BuiltinProviderKind;
  readonly name: string;
  readonly capabilities: ProviderCapabilities;

  isEnabled(): boolean;
  getDefaultModel(): string;
  checkHealth(): Promise<ProviderHealth>;
  listModels(): Promise<ModelDescriptor[]>;
  buildTomlSpec(selectedModel?: string): Promise<CodexProviderTomlSpec>;
  /** Extra environment variables needed by Codex subprocess (never secrets in config.toml). */
  buildRuntimeEnv?(): Promise<Record<string, string | undefined>>;
  /** Live minimal probe verifying a concrete model responds end-to-end. */
  probeModel?(modelId: string): Promise<ProviderProbeResult>;
  getConfigSummary?(): Record<string, unknown>;
}
