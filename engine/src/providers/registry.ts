import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { LocalGatewayProviderAdapter, type LocalGatewayAdapterOptions } from './adapters/local-gateway.js';
import { CodexNativeProviderAdapter } from './adapters/codex-native.js';
import { CustomResponsesProviderAdapter } from './adapters/custom-responses.js';
import { materializeIsolatedCodexConfig } from './codex-materializer.js';
import { parseCustomResponsesProvider, parseProvidersStore } from './schema.js';
import type {
  CodexLaunchPlan,
  CodexProviderAdapter,
  CustomResponsesProviderConfig,
  ProviderHealth,
  ProviderProbeResult,
  ProviderRuntimeSnapshot,
  ProvidersStoreData,
} from './types.js';

function normalizeId(id: string): string {
  return id.trim().toLowerCase();
}

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = join(
    dirname(filePath),
    `.${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 7)}.tmp`,
  );
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, filePath);
}

/**
 * Clean, fail-closed registry for pluggable `CodexProviderAdapter` implementations.
 */
export class ProviderRegistry {
  private readonly adapters = new Map<string, CodexProviderAdapter>();

  register(adapter: CodexProviderAdapter): void {
    this.adapters.set(normalizeId(adapter.id), adapter);
  }

  unregister(id: string): boolean {
    return this.adapters.delete(normalizeId(id));
  }

  get(id: string): CodexProviderAdapter | undefined {
    return this.adapters.get(normalizeId(id));
  }

  has(id: string): boolean {
    return this.adapters.has(normalizeId(id));
  }

  list(): CodexProviderAdapter[] {
    return [...this.adapters.values()];
  }
}

export interface ProviderManagerOptions {
  stateDir: string;
  codexHomeDir?: string;
  sourceCodexHomeDir?: string;
  /** Default provider when `providers.json` has not been created yet. */
  defaultProviderId?: string;
  defaultModel?: string;
  /** Optional auto-prefer `local-gateway` when live gateway PID is detected and user has no saved choice yet. */
  autoPreferRunningLocalGateway?: boolean;
  localGatewayOptions?: LocalGatewayAdapterOptions;
  fetchImpl?: typeof fetch;
  onLog?: (level: 'info' | 'warn' | 'error', msg: string, meta?: Record<string, unknown>) => void;
}

/**
 * Standalone lifecycle, persistence, model catalog & Codex launch-plan manager for Providers.
 */
export class ProviderManager {
  readonly stateDir: string;
  readonly storePath: string;
  readonly codexHomeDir: string;
  readonly sourceCodexHomeDir?: string;
  readonly registry: ProviderRegistry;

  private readonly fetchImpl?: typeof fetch;
  private readonly onLog?: ProviderManagerOptions['onLog'];
  private store: ProvidersStoreData;
  private currentLaunchPlan: CodexLaunchPlan | null = null;

  constructor(opts: ProviderManagerOptions) {
    this.stateDir = resolve(opts.stateDir);
    this.storePath = join(this.stateDir, 'providers.json');
    this.codexHomeDir = resolve(opts.codexHomeDir ?? join(this.stateDir, 'codex-home'));
    this.sourceCodexHomeDir = opts.sourceCodexHomeDir;
    this.fetchImpl = opts.fetchImpl;
    this.onLog = opts.onLog;
    this.registry = new ProviderRegistry();

    // Register built-in first-class providers
    const nativeAdapter = new CodexNativeProviderAdapter({
      sourceCodexHomeDir: opts.sourceCodexHomeDir,
      defaultModel: opts.defaultProviderId === 'codex-native' ? opts.defaultModel : undefined,
    });
    const localGatewayAdapter = new LocalGatewayProviderAdapter({
      ...opts.localGatewayOptions,
      ...(opts.fetchImpl && !opts.localGatewayOptions?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      config: {
        ...opts.localGatewayOptions?.config,
        ...(opts.defaultProviderId === 'local-gateway' && opts.defaultModel
          ? { defaultModel: opts.defaultModel }
          : {}),
      },
    });
    this.registry.register(localGatewayAdapter);
    this.registry.register(nativeAdapter);

    // Load persisted store (or synthesize initial state without side effects)
    const loaded = this.loadStoreFromDisk();
    if (loaded) {
      this.store = loaded;
      for (const custom of loaded.customProviders) {
        this.registry.register(new CustomResponsesProviderAdapter(custom, { fetchImpl: this.fetchImpl }));
      }
      // Fail-closed: if activeProviderId disappeared, fall back cleanly to codex-native
      if (!this.registry.has(this.store.activeProviderId)) {
        this.store.activeProviderId = 'codex-native';
        this.store.activeModel = nativeAdapter.getDefaultModel();
      }
    } else {
      let initialProviderId = opts.defaultProviderId || 'codex-native';
      if (opts.autoPreferRunningLocalGateway && !opts.defaultProviderId) {
        const { alive } = localGatewayAdapter.readPidState();
        if (alive) {
          initialProviderId = 'local-gateway';
        }
      }
      const chosen = this.registry.get(initialProviderId) ?? nativeAdapter;
      this.store = {
        version: 1,
        activeProviderId: chosen.id,
        activeModel: opts.defaultModel?.trim() || chosen.getDefaultModel(),
        customProviders: [],
        updatedAt: Date.now(),
      };
    }
  }

  private loadStoreFromDisk(): ProvidersStoreData | null {
    if (!existsSync(this.storePath)) return null;
    try {
      const raw = JSON.parse(readFileSync(this.storePath, 'utf8')) as unknown;
      return parseProvidersStore(raw);
    } catch {
      return null;
    }
  }

  private saveStoreToDisk(): void {
    this.store.updatedAt = Date.now();
    atomicWriteJson(this.storePath, this.store);
  }

  getActiveSelection(): { providerId: string; model: string } {
    return {
      providerId: this.store.activeProviderId,
      model: this.store.activeModel,
    };
  }

  getActiveAdapter(): CodexProviderAdapter {
    const adapter = this.registry.get(this.store.activeProviderId);
    if (!adapter) {
      throw new Error(`Active provider not registered: ${this.store.activeProviderId}`);
    }
    return adapter;
  }

  getCurrentLaunchPlan(): CodexLaunchPlan | null {
    return this.currentLaunchPlan;
  }

  /**
   * Materializes the active provider's isolated `$CODEX_HOME/config.toml` and builds
   * the `CodexLaunchPlan` consumed by `CodexAppServerRuntime` and `CodexRunner`.
   */
  async materializeActiveLaunchPlan(): Promise<CodexLaunchPlan> {
    const adapter = this.getActiveAdapter();
    const spec = await adapter.buildTomlSpec(this.store.activeModel);
    const model = this.store.activeModel.trim() || adapter.getDefaultModel();
    const mat = materializeIsolatedCodexConfig({
      codexHomeDir: this.codexHomeDir,
      spec,
      selectedModel: model,
      sourceCodexHomeDir: this.sourceCodexHomeDir,
    });
    const extraEnv = (await adapter.buildRuntimeEnv?.()) ?? {};
    const plan: CodexLaunchPlan = {
      providerId: adapter.id,
      providerName: adapter.name,
      providerKind: adapter.kind,
      codexModelProvider: mat.codexModelProvider,
      model: mat.effectiveModel || model,
      codexHomeDir: mat.codexHomeDir,
      configTomlPath: mat.configTomlPath,
      extraEnv,
      extraCodexArgs: [],
      baseUrl: spec.baseUrl,
      modelCatalogJsonPath: spec.modelCatalogJsonPath,
    };
    this.currentLaunchPlan = plan;
    this.onLog?.('info', 'Materialized Codex launch plan for active provider', {
      providerId: plan.providerId,
      codexModelProvider: plan.codexModelProvider ?? 'openai-native',
      model: plan.model,
      baseUrl: plan.baseUrl ?? 'default',
      configTomlPath: plan.configTomlPath,
    });
    return plan;
  }

  /**
   * Switches active provider and/or model, persists to `<stateDir>/providers.json`,
   * and immediately materializes the updated isolated `$CODEX_HOME/config.toml`.
   */
  async selectProvider(providerId: string, model?: string): Promise<CodexLaunchPlan> {
    const adapter = this.registry.get(providerId);
    if (!adapter) {
      throw new Error(`Unknown provider: ${providerId}`);
    }
    const cleanModel = model?.trim() || adapter.getDefaultModel();
    this.store.activeProviderId = adapter.id;
    this.store.activeModel = cleanModel;
    this.saveStoreToDisk();
    return this.materializeActiveLaunchPlan();
  }

  async upsertCustomProvider(raw: unknown): Promise<CustomResponsesProviderConfig> {
    const validated = parseCustomResponsesProvider(raw);
    const idx = this.store.customProviders.findIndex(
      (p) => normalizeId(p.id) === normalizeId(validated.id),
    );
    if (idx >= 0) {
      this.store.customProviders[idx] = validated;
    } else {
      this.store.customProviders.push(validated);
    }
    this.registry.register(new CustomResponsesProviderAdapter(validated, { fetchImpl: this.fetchImpl }));
    this.saveStoreToDisk();
    this.onLog?.('info', 'Upserted custom Responses provider', {
      providerId: validated.id,
      baseUrl: validated.baseUrl,
      models: validated.models.length,
    });
    return validated;
  }

  async removeCustomProvider(id: string): Promise<{ removed: boolean; fallbackPlan?: CodexLaunchPlan }> {
    const targetId = normalizeId(id);
    if (targetId === 'codex-native' || targetId === 'local-gateway') {
      throw new Error(`Cannot remove built-in provider: ${id}`);
    }
    const before = this.store.customProviders.length;
    this.store.customProviders = this.store.customProviders.filter(
      (p) => normalizeId(p.id) !== targetId,
    );
    this.registry.unregister(targetId);
    const removed = this.store.customProviders.length < before;
    let fallbackPlan: CodexLaunchPlan | undefined;
    if (normalizeId(this.store.activeProviderId) === targetId) {
      const native = this.registry.get('codex-native')!;
      this.store.activeProviderId = native.id;
      this.store.activeModel = native.getDefaultModel();
      fallbackPlan = await this.materializeActiveLaunchPlan();
    }
    if (removed) this.saveStoreToDisk();
    return { removed, fallbackPlan };
  }

  async probeProviderModel(providerId?: string, model?: string): Promise<ProviderProbeResult> {
    const targetId = providerId?.trim() || this.store.activeProviderId;
    const adapter = this.registry.get(targetId);
    if (!adapter) {
      return {
        ok: false,
        providerId: targetId,
        model: model || '',
        latencyMs: 0,
        error: `Unknown provider: ${targetId}`,
      };
    }
    const targetModel = model?.trim() || (targetId === this.store.activeProviderId ? this.store.activeModel : adapter.getDefaultModel());
    if (adapter.probeModel) {
      const res = await adapter.probeModel(targetModel);
      this.onLog?.(res.ok ? 'info' : 'warn', 'Provider model probe completed', {
        providerId: adapter.id,
        model: res.model,
        ok: res.ok,
        latencyMs: res.latencyMs,
        upstreamModel: res.upstreamModel ?? '',
        error: res.error ?? '',
      });
      return res;
    }
    const health = await adapter.checkHealth();
    return {
      ok: health.status === 'healthy',
      providerId: adapter.id,
      model: targetModel,
      latencyMs: health.latencyMs ?? 0,
      ...(health.status === 'healthy' ? { responsePreview: health.detail } : { error: health.detail }),
    };
  }

  async getSnapshots(): Promise<{
    activeProviderId: string;
    activeModel: string;
    storePath: string;
    codexHomeDir: string;
    providers: ProviderRuntimeSnapshot[];
  }> {
    const adapters = this.registry.list();
    const snapshots = await Promise.all(
      adapters.map(async (adapter): Promise<ProviderRuntimeSnapshot> => {
        let health: ProviderHealth;
        let models = [] as ProviderRuntimeSnapshot['models'];
        try {
          [health, models] = await Promise.all([
            adapter.checkHealth(),
            adapter.listModels(),
          ]);
        } catch (err) {
          health = {
            status: 'unavailable',
            detail: err instanceof Error ? err.message : String(err),
            checkedAt: Date.now(),
          };
        }
        return {
          id: adapter.id,
          kind: adapter.kind,
          name: adapter.name,
          enabled: adapter.isEnabled(),
          active: normalizeId(adapter.id) === normalizeId(this.store.activeProviderId),
          capabilities: adapter.capabilities,
          health,
          models,
          defaultModel: adapter.getDefaultModel(),
          baseUrl: health.baseUrl ?? (adapter.getConfigSummary?.().baseUrl as string | undefined),
          configSummary: adapter.getConfigSummary?.(),
        };
      }),
    );

    return {
      activeProviderId: this.store.activeProviderId,
      activeModel: this.store.activeModel,
      storePath: this.storePath,
      codexHomeDir: this.codexHomeDir,
      providers: snapshots,
    };
  }
}
