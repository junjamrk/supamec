import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KeyAgent, ConnectionView } from '../model/connection-types.ts'
import { isLocalEndpoint } from '../model/provider-catalog.ts'
import { ProviderOutput } from '../model/router/provider-output.ts'
import { providerPricing, resolveModelPricing } from '../model/router/pricing.ts'
import type { UsageLedger } from '../model/usage.ts'
import { AcpRuntimeAdapter, type SpawnProcessFn } from './acp-adapter.ts'
import {
  normalizeWorkspacePermission,
  RuntimeSandboxError,
  type RuntimeCapabilities,
  type RuntimeEvent,
  type RuntimePermissionBridge,
  type RuntimeProbeInput,
  type RuntimeProbeResult,
  type RuntimeSessionHandle,
  type RuntimeStartInput,
  type RuntimeSteerInput,
  type RuntimeSwitchModelResult,
} from './adapter.ts'
import type { InstallProgramOptions } from './programs/install.ts'
import { configureNativeKeyAgent, preferredKeyAgentForWire } from './programs/key.ts'
import { spawnConfinedTo } from './programs/launch.ts'
import type { WarmCapableRuntimeAdapter } from './warm-acp-pool.ts'

export interface KeyInjectedTarget {
  readonly provider: Pick<
    ConnectionView,
    'id' | 'baseUrl' | 'wireApi' | 'agent' | 'defaultModel' | 'costPerMillionInputTokens' | 'costPerMillionOutputTokens'
  > & { readonly revision?: string }
  readonly secret?: string
}

export interface KeyAgentExecutable {
  readonly agent: KeyAgent
  readonly acpCommand: string
  readonly acpArgs?: readonly string[]
  readonly executableEnvKey: 'CLAUDE_CODE_EXECUTABLE' | 'CODEX_PATH' | 'PI_ACP_PI_COMMAND'
  readonly cliCommand: string
  readonly searchPath: string
}

export interface KeyInjectedAgentAdapterOptions {
  readonly id: string
  readonly resolveTarget: () => KeyInjectedTarget
  readonly resolveExecutable: (preferred: KeyAgent, pinned?: KeyAgent) => KeyAgentExecutable | undefined
  readonly getInstallOptions?: () => InstallProgramOptions | undefined
  readonly getUsage?: () => UsageLedger | undefined
  readonly spawnFn?: SpawnProcessFn
}

interface ActiveKeySession {
  readonly adapter: AcpRuntimeAdapter
  readonly isolatedConfigDir: string
  readonly credentialFingerprint: string
  readonly output?: ProviderOutput
}

function hashTargetCredentials(target: KeyInjectedTarget, proxyUrl?: string): string {
  const { provider, secret } = target
  return createHash('sha256')
    .update(JSON.stringify([
      provider.id,
      provider.baseUrl,
      provider.wireApi,
      provider.agent ?? '',
      provider.revision ?? '',
      secret ?? '',
      proxyUrl ?? '',
    ]))
    .digest('hex')
}

/**
 * Mode (a) of Dual-Native Execution (A5):
 * Injects an API key from Keychain just-in-time into a warm, Seatbelt-isolated native ACP
 * agent (`claude-code` for Anthropic wire, `codex` for Responses wire, `pi` for OpenAI Chat
 * or universal fallback) with native tools, confined to what the session's permission allows.
 *
 * Security invariants:
 * - Isolated per-session config dir (`CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `PI_CODING_AGENT_DIR`),
 *   cleaned up on dispose; `~/.claude` and `~/.codex` are never modified.
 * - The Seatbelt profile allows writes only to that directory and, unless the session is read-only,
 *   its worktree or workspace. It also blocks reading `~/.mec/brains/private-brain`,
 *   `super-agent.sqlite*`, the vault, Core's API token and `~/.ssh`.
 * - Keychain secret is resolved only at session start and never serialized to disk or argv.
 */
export class KeyInjectedAgentAdapter implements WarmCapableRuntimeAdapter {
  readonly id: string
  private readonly options: KeyInjectedAgentAdapterOptions
  private readonly active = new Map<string, ActiveKeySession>()

  constructor(options: KeyInjectedAgentAdapterOptions) {
    this.id = options.id
    this.options = options
  }

  capabilities(): RuntimeCapabilities {
    return {
      supportsHotModelSwitch: true,
      supportsPendingOnIdleModelSwitch: false,
      supportsNativeFork: false,
      supportsLiveSteer: true,
      supportsSteer: true,
      supportsAskMode: true,
      supportsTokenUsage: true,
      supportedWorkspacePermissions: ['read_only', 'accept_edits', 'ask'],
      defaultSandboxTier: 'seatbelt_ro',
      supportedSandboxTiers: ['seatbelt_ro', 'seatbelt_egress', 'seatbelt_rw'],
      supportsStreaming: true,
    }
  }

  async probe(_input?: RuntimeProbeInput): Promise<RuntimeProbeResult> {
    try {
      const { provider } = this.options.resolveTarget()
      const preferred = preferredKeyAgentForWire(provider.wireApi)
      const exec = this.options.resolveExecutable(preferred, provider.agent)
      return {
        available: Boolean(exec),
        missingDependencies: exec ? [] : [`acp:${provider.agent ?? preferred}`],
        canaryPassed: Boolean(exec),
        canaryDetail: exec ? `key-injected native ACP (${exec.agent})` : 'No matching ACP agent installed',
        supportedTiers: exec ? ['seatbelt_ro', 'seatbelt_egress', 'seatbelt_rw'] : [],
      }
    } catch {
      return {
        available: false,
        missingDependencies: ['provider_target'],
        canaryPassed: false,
        supportedTiers: [],
      }
    }
  }

  credentialFingerprint(): string {
    try {
      return hashTargetCredentials(this.options.resolveTarget(), this.options.getInstallOptions?.()?.proxyUrl)
    } catch {
      return 'revoked'
    }
  }

  isLocalOnlyCompatible(): boolean {
    try {
      return isLocalEndpoint(this.options.resolveTarget().provider.baseUrl)
    } catch {
      return false
    }
  }

  async start(input: RuntimeStartInput): Promise<RuntimeSessionHandle> {
    if (this.active.has(input.sessionId)) {
      throw new Error(`Key-injected ACP session already active: ${input.sessionId}`)
    }
    const target = this.options.resolveTarget()
    const { provider, secret } = target
    const installOpts = this.options.getInstallOptions?.()
    const fingerprint = hashTargetCredentials(target, installOpts?.proxyUrl)
    const isLocal = isLocalEndpoint(provider.baseUrl)
    if (input.maxSensitivity === 'l4' && !isLocal) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: this.id,
        tier: input.sandboxTier,
        detail: `L4/localOnly sensitivity rejected remote API-key provider '${provider.id}'`,
      })
    }
    const preferred = preferredKeyAgentForWire(provider.wireApi)
    const exec = this.options.resolveExecutable(preferred, provider.agent)
    if (!exec) {
      throw new Error(`No native ACP agent available for wireApi '${provider.wireApi}'`)
    }
    const model = input.model?.trim() || provider.defaultModel?.trim() || ''
    if (!model) {
      throw new Error(`No model selected for API-key provider '${provider.id}'`)
    }

    const permission = normalizeWorkspacePermission(input.workspacePermission)
      ?? (input.sandboxTier === 'seatbelt_ro' ? 'read_only' : 'ask')
    // Claude Code and Pi rely on Core's profile. Codex can fall back to its own sandbox.
    const confined = process.platform === 'darwin'
    if (!confined && exec.agent !== 'codex' && !this.options.spawnFn) {
      throw new RuntimeSandboxError('missing_dependency', {
        runtimeId: this.id, tier: input.sandboxTier, detail: `${exec.agent} cannot be confined on this system`,
      })
    }
    const isolatedConfigDir = mkdtempSync(join(tmpdir(), `supamec-key-agent-${exec.agent}-`))
    try {
      const nativeCfg = configureNativeKeyAgent(
        isolatedConfigDir,
        exec.agent,
        { baseUrl: provider.baseUrl, wireApi: provider.wireApi, secret },
        model,
        exec.searchPath,
        {
          baseEnv: input.baseEnv, installOptions: installOpts, readOnly: permission === 'read_only', confined,
          mcpServers: input.mcpServers,
        },
      )
      const writable = [isolatedConfigDir, ...(permission === 'read_only' ? [] : [input.worktreePath ?? input.cwd])]
      const explicitPricing = providerPricing(provider)
      const adapter = new AcpRuntimeAdapter({
        id: this.id,
        command: exec.acpCommand,
        args: exec.acpArgs ?? [],
        ...(nativeCfg.mode ? { mode: nativeCfg.mode } : {}),
        ...(nativeCfg.modelPrefix ? { modelPrefix: nativeCfg.modelPrefix } : {}),
        env: {
          ...nativeCfg.env,
          [exec.executableEnvKey]: exec.cliCommand,
        },
        spawnFn: this.options.spawnFn ?? spawnConfinedTo(writable),
        confined: confined && !this.options.spawnFn,
        allowLocalOnlyL4: isLocal,
        getUsage: this.options.getUsage,
        usageAttribution: {
          provider: provider.id,
          sourceKind: isLocal ? 'local' : 'metered',
          program: exec.agent,
          resolvePricing: (activeModel) => isLocal
            ? explicitPricing
            : resolveModelPricing(activeModel, explicitPricing),
        },
      })
      // Pass `model` explicitly so AcpRuntimeAdapter switches & confirms via `session/set_config_option`
      // whenever the ACP agent exposes a model selector (refusing unconfirmed mismatches).
      const handle = await adapter.start({
        ...input,
        model,
        // The agent's own session files live in the per-session directory and go with it.
        fallbackToNewOnLoadFailure: true,
      })
      handle.desiredModel = model
      if (handle.appliedModel) {
        handle.appliedEvidence = 'acp_session_config'
      } else {
        handle.appliedEvidence = `key_injected_config:${exec.agent}`
      }
      this.active.set(input.sessionId, {
        adapter, isolatedConfigDir, credentialFingerprint: fingerprint,
        output: secret ? new ProviderOutput(secret) : undefined,
      })
      return handle
    } catch (error) {
      rmSync(isolatedConfigDir, { recursive: true, force: true })
      throw error
    }
  }

  isSessionWarm(sessionId: string): boolean {
    const entry = this.active.get(sessionId)
    if (!entry) return false
    if (this.credentialFingerprint() !== entry.credentialFingerprint) return false
    return entry.adapter.isSessionWarm(sessionId) === true
  }

  parkWarm(handle: RuntimeSessionHandle): boolean {
    const entry = this.active.get(handle.sessionId)
    if (!entry || this.credentialFingerprint() !== entry.credentialFingerprint) return false
    return entry.adapter.parkWarm(handle) === true
  }

  async continueTurn(
    handle: RuntimeSessionHandle,
    input: { prompt: string; timeoutMs?: number; permissionBridge?: RuntimePermissionBridge },
  ): Promise<void> {
    const entry = this.requireActive(handle.sessionId)
    if (this.credentialFingerprint() !== entry.credentialFingerprint) {
      await this.dispose(handle)
      throw new Error(`Provider credentials rotated or revoked for warm session '${handle.sessionId}'`)
    }
    try {
      await entry.adapter.continueTurn(handle, input)
    } catch (error) {
      if (!entry.adapter.hasSession(handle.sessionId)) {
        await entry.adapter.dispose(handle).catch(err => {
          process.stderr.write(`[supamec][key-agent] dispose after failed continueTurn: ${err instanceof Error ? err.message : String(err)}\n`)
        })
        this.active.delete(handle.sessionId)
        rmSync(entry.isolatedConfigDir, { recursive: true, force: true })
      }
      throw error
    }
  }

  async steer(handle: RuntimeSessionHandle, input: RuntimeSteerInput): Promise<void> {
    const entry = this.requireActive(handle.sessionId)
    try {
      await entry.adapter.steer(handle, input)
    } catch (error) {
      if (!entry.adapter.hasSession(handle.sessionId)) {
        this.active.delete(handle.sessionId)
        rmSync(entry.isolatedConfigDir, { recursive: true, force: true })
      }
      throw error
    }
  }

  /** An agent may repeat its injected key, even across updates. Check before events reach the transcript or UI. */
  async *events(handle: RuntimeSessionHandle): AsyncIterable<RuntimeEvent> {
    const { adapter, output } = this.requireActive(handle.sessionId)
    const frames = output?.frames<RuntimeEvent>()
    for await (const event of adapter.events(handle)) {
      if (!frames || !output) { yield event; continue }
      try {
        if (event.type === 'completed' || event.type === 'aborted' || event.type === 'error' || event.type === 'exited') {
          output.check(event)
          yield* frames.end()
          yield event
        } else {
          yield* frames.push(event, event.type === 'delta' ? { channel: event.channel ?? 'output', text: event.text } : undefined)
        }
      } catch (error) {
        await this.dispose(handle)
        throw error
      }
    }
  }

  async switchModel(handle: RuntimeSessionHandle, model: string): Promise<RuntimeSwitchModelResult> {
    return this.requireActive(handle.sessionId).adapter.switchModel(handle, model)
  }

  async abort(handle: RuntimeSessionHandle, reason?: string): Promise<void> {
    await this.active.get(handle.sessionId)?.adapter.abort(handle, reason)
  }

  async dispose(handle: RuntimeSessionHandle): Promise<void> {
    const entry = this.active.get(handle.sessionId)
    if (!entry) return
    this.active.delete(handle.sessionId)
    try {
      await entry.adapter.dispose(handle)
    } finally {
      rmSync(entry.isolatedConfigDir, { recursive: true, force: true })
    }
  }

  private requireActive(sessionId: string): ActiveKeySession {
    const entry = this.active.get(sessionId)
    if (!entry) throw new Error(`Key-injected ACP session is not active: ${sessionId}`)
    return entry
  }
}
