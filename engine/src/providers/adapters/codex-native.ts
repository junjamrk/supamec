import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  CodexNativeProviderConfig,
  CodexProviderAdapter,
  CodexProviderTomlSpec,
  ModelDescriptor,
  ProviderCapabilities,
  ProviderHealth,
} from '../types.js';

const NATIVE_DEFAULT_MODELS: ModelDescriptor[] = [
  {
    id: 'gpt-6.2-astra',
    displayName: 'OpenAI · GPT-6.2-Astra',
    upstream: 'openai',
    contextWindow: 272_000,
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
    supportsVision: true,
  },
  {
    id: 'gpt-5.4',
    displayName: 'OpenAI · GPT-5.4',
    upstream: 'openai',
    contextWindow: 272_000,
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'medium',
    supportsVision: true,
  },
  {
    id: 'gpt-5.3-codex',
    displayName: 'OpenAI · GPT-5.3-Codex',
    upstream: 'openai',
    contextWindow: 272_000,
    supportedEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    supportsVision: true,
  },
];

function readNativeConfigModel(sourceCodexHomeDir: string): string | undefined {
  const cfg = join(sourceCodexHomeDir, 'config.toml');
  if (!existsSync(cfg)) return undefined;
  try {
    const raw = readFileSync(cfg, 'utf8');
    const top = raw.split(/^\s*\[/m)[0] ?? '';
    const m = top.match(/^\s*model\s*=\s*"([^"\r\n]+)"/m);
    return m?.[1]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export class CodexNativeProviderAdapter implements CodexProviderAdapter {
  readonly id = 'codex-native';
  readonly kind = 'codex-native' as const;
  readonly name: string;
  readonly capabilities: ProviderCapabilities = {
    runsOwnToolLoop: true,
    sessionBound: true,
    wireApi: 'responses',
    streaming: true,
    reasoning: true,
    vision: true,
    dynamicModels: false,
  };

  private readonly config: CodexNativeProviderConfig;

  constructor(config: Partial<CodexNativeProviderConfig> = {}) {
    this.config = {
      id: 'codex-native',
      kind: 'codex-native',
      name: config.name ?? 'Codex 原生账号 (~/.codex)',
      enabled: config.enabled ?? true,
      sourceCodexHomeDir: config.sourceCodexHomeDir,
      defaultModel: config.defaultModel,
    };
    this.name = this.config.name;
  }

  private getSourceCodexHomeDir(): string {
    return this.config.sourceCodexHomeDir ?? join(homedir(), '.codex');
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  getDefaultModel(): string {
    return (
      this.config.defaultModel?.trim() ||
      readNativeConfigModel(this.getSourceCodexHomeDir()) ||
      NATIVE_DEFAULT_MODELS[0]!.id
    );
  }

  async checkHealth(): Promise<ProviderHealth> {
    const srcDir = this.getSourceCodexHomeDir();
    const hasAuth =
      existsSync(join(srcDir, 'auth.json')) ||
      Boolean(process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY);
    return {
      status: hasAuth ? 'healthy' : 'unavailable',
      detail: hasAuth
        ? `已检测到本地 Codex 登录凭据（${srcDir}）`
        : `未找到 ${join(srcDir, 'auth.json')} 或 OPENAI_API_KEY`,
      checkedAt: Date.now(),
    };
  }

  async listModels(): Promise<ModelDescriptor[]> {
    const configured = readNativeConfigModel(this.getSourceCodexHomeDir());
    const models = [...NATIVE_DEFAULT_MODELS];
    if (configured && !models.some((m) => m.id === configured)) {
      models.unshift({
        id: configured,
        displayName: `Codex 默认 · ${configured}`,
        upstream: 'openai',
        contextWindow: 272_000,
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'high',
        supportsVision: true,
      });
    }
    return models;
  }

  async buildTomlSpec(): Promise<CodexProviderTomlSpec> {
    return {
      linkNativeAuthJson: true,
      sourceCodexHomeDir: this.getSourceCodexHomeDir(),
    };
  }

  getConfigSummary(): Record<string, unknown> {
    const srcDir = this.getSourceCodexHomeDir();
    return {
      sourceCodexHomeDir: srcDir,
      authJsonPresent: existsSync(join(srcDir, 'auth.json')),
      defaultModel: this.getDefaultModel(),
    };
  }
}
