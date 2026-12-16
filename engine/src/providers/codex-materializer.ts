import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { CodexProviderTomlSpec } from './types.js';

function quoteTomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlStringArray(values: string[]): string {
  return `[${values.map(quoteTomlString).join(', ')}]`;
}

function atomicWritePrivateFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = join(
    dirname(filePath),
    `.${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 7)}.tmp`,
  );
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, filePath);
}

/**
 * Extracts only safe top-level scalar preferences (like `model_reasoning_effort`, `service_tier`,
 * `personality`) from a native `~/.codex/config.toml` without copying user desktop hooks,
 * marketplaces, or conflicting `model_providers`!
 */
function extractSafeNativeDefaults(sourceConfigPath: string): {
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
} {
  if (!existsSync(sourceConfigPath)) return {};
  try {
    const raw = readFileSync(sourceConfigPath, 'utf8');
    // Stop scanning at the first `[section]` header so only top-level keys are read.
    const topBlock = raw.split(/^\s*\[/m)[0] ?? '';
    const pick = (key: string): string | undefined => {
      const m = topBlock.match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"\\r\\n]+)"`, 'm'));
      return m?.[1]?.trim() || undefined;
    };
    return {
      model: pick('model'),
      reasoningEffort: pick('model_reasoning_effort'),
      serviceTier: pick('service_tier'),
    };
  } catch {
    return {};
  }
}

export interface MaterializedCodexHome {
  codexHomeDir: string;
  configTomlPath: string;
  configTomlContent: string;
  authLinked: boolean;
  effectiveModel: string;
  codexModelProvider?: string;
}

/**
 * Generates a self-contained, isolated `$CODEX_HOME/config.toml` for the selected Provider
 * inside `<stateDir>/codex-home` (default `~/.supamec/codex-home`).
 *
 * CRITICAL INVARIANTS:
 * 1. NEVER mutates the user's real `~/.codex/config.toml` or `~/.config/supamec/gateway-home/config.toml`.
 * 2. Replaces any legacy symlink at `<codexHomeDir>/config.toml` with a real isolated file so
 *    Codex `config/value/write` or provider switches can NEVER leak into `~/.codex/config.toml`.
 * 3. Writes ZERO plaintext API keys into `config.toml` (uses `auth.command` or `env_key` only).
 * 4. Keeps `sessions/` isolated inside `<codexHomeDir>/sessions/` so Codex App sidebar stays clean.
 */
export function materializeIsolatedCodexConfig(opts: {
  codexHomeDir: string;
  spec: CodexProviderTomlSpec;
  selectedModel?: string;
  sourceCodexHomeDir?: string;
}): MaterializedCodexHome {
  const codexHomeDir = resolve(opts.codexHomeDir);
  const sourceCodexHomeDir = resolve(
    opts.sourceCodexHomeDir ?? opts.spec.sourceCodexHomeDir ?? join(homedir(), '.codex'),
  );
  mkdirSync(codexHomeDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(codexHomeDir, 'sessions'), { recursive: true, mode: 0o700 });

  // Handle `auth.json` symlink safely (needed only when `linkNativeAuthJson` is true).
  let authLinked = false;
  const srcAuth = join(sourceCodexHomeDir, 'auth.json');
  const dstAuth = join(codexHomeDir, 'auth.json');
  if (codexHomeDir !== sourceCodexHomeDir) {
    if (opts.spec.linkNativeAuthJson && existsSync(srcAuth)) {
      try {
        let needsLink = true;
        try {
          const st = lstatSync(dstAuth);
          if (st.isSymbolicLink() && resolve(readlinkSync(dstAuth)) === srcAuth) {
            needsLink = false;
            authLinked = true;
          } else if (st.isSymbolicLink()) {
            unlinkSync(dstAuth);
          } else {
            needsLink = false;
            authLinked = true;
          }
        } catch {
          // dstAuth does not exist yet
        }
        if (needsLink) {
          symlinkSync(srcAuth, dstAuth);
          authLinked = true;
        }
      } catch {
        // non-fatal under restricted fs
      }
    }
  }

  const nativeDefaults = extractSafeNativeDefaults(join(sourceCodexHomeDir, 'config.toml'));
  const effectiveModel =
    opts.selectedModel?.trim() ||
    (!opts.spec.codexProviderId ? nativeDefaults.model : undefined) ||
    '';

  const lines: string[] = [
    '# Managed by SupaMec Provider Module (isolated CODEX_HOME; ~/.codex/config.toml is never modified)',
  ];

  if (opts.spec.modelCatalogJsonPath && existsSync(opts.spec.modelCatalogJsonPath)) {
    lines.push(`model_catalog_json = ${quoteTomlString(opts.spec.modelCatalogJsonPath)}`);
  }
  if (effectiveModel) {
    lines.push(`model = ${quoteTomlString(effectiveModel)}`);
  }
  if (opts.spec.codexProviderId) {
    lines.push(`model_provider = ${quoteTomlString(opts.spec.codexProviderId)}`);
  }
  if (nativeDefaults.reasoningEffort && !opts.spec.codexProviderId) {
    lines.push(`model_reasoning_effort = ${quoteTomlString(nativeDefaults.reasoningEffort)}`);
  }
  if (nativeDefaults.serviceTier && !opts.spec.codexProviderId) {
    lines.push(`service_tier = ${quoteTomlString(nativeDefaults.serviceTier)}`);
  }

  lines.push('');
  lines.push('[features]');
  lines.push('image_generation = true');
  if (opts.spec.disableNativeMemories !== false) {
    lines.push('memories = false');
  }

  if (opts.spec.codexProviderId && opts.spec.baseUrl) {
    const pid = opts.spec.codexProviderId;
    lines.push('');
    lines.push(`[model_providers.${pid}]`);
    lines.push(`name = ${quoteTomlString(opts.spec.displayName || pid)}`);
    lines.push(`wire_api = ${quoteTomlString(opts.spec.wireApi ?? 'responses')}`);
    lines.push(`base_url = ${quoteTomlString(opts.spec.baseUrl)}`);
    lines.push(`requires_openai_auth = ${opts.spec.requiresOpenaiAuth === true ? 'true' : 'false'}`);
    if (opts.spec.envKey) {
      lines.push(`env_key = ${quoteTomlString(opts.spec.envKey)}`);
    }

    const headers = opts.spec.httpHeaders ?? {};
    const headerEntries = Object.entries(headers).filter(([k, v]) => k.trim() && v !== undefined);
    if (headerEntries.length > 0) {
      lines.push('');
      lines.push(`[model_providers.${pid}.http_headers]`);
      for (const [k, v] of headerEntries) {
        lines.push(`${quoteTomlString(k)} = ${quoteTomlString(v)}`);
      }
    }

    const envHeaders = opts.spec.envHttpHeaders ?? {};
    const envHeaderEntries = Object.entries(envHeaders).filter(([k, v]) => k.trim() && v.trim());
    if (envHeaderEntries.length > 0) {
      lines.push('');
      lines.push(`[model_providers.${pid}.env_http_headers]`);
      for (const [k, v] of envHeaderEntries) {
        lines.push(`${quoteTomlString(k)} = ${quoteTomlString(v)}`);
      }
    }

    if (opts.spec.auth?.command) {
      lines.push('');
      lines.push(`[model_providers.${pid}.auth]`);
      lines.push(`command = ${quoteTomlString(opts.spec.auth.command)}`);
      lines.push(`args = ${tomlStringArray(opts.spec.auth.args ?? [])}`);
      lines.push(`timeout_ms = ${opts.spec.auth.timeoutMs ?? 1000}`);
      lines.push(`refresh_interval_ms = ${opts.spec.auth.refreshIntervalMs ?? 0}`);
    }
  }

  const content = `${lines.join('\n')}\n`;
  const configTomlPath = join(codexHomeDir, 'config.toml');

  // If legacy symlink exists at configTomlPath, unlink it FIRST so atomic write never follows symlink!
  if (codexHomeDir !== sourceCodexHomeDir) {
    try {
      const st = lstatSync(configTomlPath);
      if (st.isSymbolicLink()) {
        unlinkSync(configTomlPath);
      }
    } catch {
      // does not exist
    }
    const prev = existsSync(configTomlPath) ? readFileSync(configTomlPath, 'utf8') : '';
    if (prev !== content) {
      atomicWritePrivateFile(configTomlPath, content);
    }
  }

  return {
    codexHomeDir,
    configTomlPath,
    configTomlContent: content,
    authLinked,
    effectiveModel,
    codexModelProvider: opts.spec.codexProviderId,
  };
}
