import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { ConnectionError, decisionApi, modelId, type ConnectionView, type KeyAgent } from '../../model/connection-types.ts'
import { checkProviderOutput } from '../../model/router/provider-output.ts'
import type { ProgramDirectory } from '../programs.ts'
import type { RuntimeStartInput } from '../types.ts'
import { piReadOnly, type ProgramReader } from './catalog.ts'
import { installFailure, resolveInstallProxyEnv, validateProxyUrl, type InstallProgramOptions } from './install.ts'

type Wire = ConnectionView['wireApi']
type Service = Pick<ConnectionView, 'wireApi' | 'agent'>

// Q89/Q90：只给了密钥的本人不必自己装程序，产品把缺的那个装进自己的目录。
async function provide(directory: ProgramDirectory, id: KeyAgent, installOptions?: InstallProgramOptions) {
  try { await directory.install(id, installOptions) } catch (error) { throw new ConnectionError(installFailure(error), 409) }
  return directory.keyReader(id)
}

export async function ensureKeyProgram(
  directory: ProgramDirectory | undefined,
  service: Service,
  installOptions?: InstallProgramOptions,
) {
  const route = keyProgram(directory, service)
  const hasAcp = !directory
    || typeof directory.keyAgentExecutable !== 'function'
    || Boolean(route && directory.keyAgentExecutable(route.program, route.program))
  if (route && hasAcp) return route
  if (!directory) return route
  await provide(directory, service.agent ?? route?.program ?? 'pi', installOptions)
  const after = keyProgram(directory, service)
  if (!after) return undefined
  if (typeof directory.keyAgentExecutable === 'function' && !directory.keyAgentExecutable(after.program, after.program)) {
    throw new ConnectionError('program_unavailable', 409)
  }
  return after
}

export function keyProgram(directory: ProgramDirectory | undefined, service: Service) {
  const preferred: KeyAgent = service.wireApi === 'anthropic' ? 'claude-code' : service.wireApi === 'responses' ? 'codex' : 'pi'
  // 试答时选定的程序不可因为安装顺序发生变化而悄悄切换。
  const program = service.agent ?? (directory?.keyReader(preferred) ? preferred : 'pi')
  if (program !== preferred && program !== 'pi') return undefined
  const reader = directory?.keyReader(program)
  return reader ? { program, reader } : undefined
}

const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy'] as const

function passthroughProxyEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  let hasProxy = false
  for (const key of PROXY_ENV_KEYS) {
    const val = baseEnv[key]?.trim()
    if (!val) continue
    const valid = validateProxyUrl(val)
    if (!valid) {
      throw new Error(`Unsupported or invalid proxy URL in ${key} (only http:// and https:// are supported)`)
    }
    out[key] = valid
    hasProxy = true
  }
  if (hasProxy) out.NODE_USE_ENV_PROXY = '1'
  const existingNoProxy = [baseEnv.NO_PROXY, baseEnv.no_proxy]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .flatMap(v => v.split(',').map(item => item.trim()).filter(Boolean))
  const mergedNoProxy = [...new Set(['localhost', '127.0.0.1', '::1', ...existingNoProxy])].join(',')
  out.NO_PROXY = mergedNoProxy
  out.no_proxy = mergedNoProxy
  return out
}

function isolatedEnv(cwd: string, reader: ProgramReader, installOptions?: InstallProgramOptions): NodeJS.ProcessEnv {
  return {
    HOME: cwd, TMPDIR: cwd, PATH: reader.searchPath, LANG: process.env.LANG,
    ...passthroughProxyEnv(),
    ...(installOptions ? resolveInstallProxyEnv(installOptions) : {}),
    XDG_CONFIG_HOME: cwd, XDG_CACHE_HOME: cwd, XDG_DATA_HOME: cwd, XDG_STATE_HOME: cwd,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', NO_BROWSER: '1', NO_COLOR: '1',
    DISABLE_AUTOUPDATER: '1', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
  }
}

const catalogue = z.object({
  ids: z.array(z.string()).max(8192), decision: decisionApi.optional(),
})
const run = promisify(execFile)

// 只有代理接收凭据。目录请求也在 Pi 自己的隔离进程里完成。
export async function agentModels(
  directory: ProgramDirectory | undefined,
  baseUrl: string,
  wire: Wire,
  secret?: string,
  installOptions?: InstallProgramOptions,
) {
  const reader = directory?.keyReader('pi') ?? (directory && await provide(directory, 'pi', installOptions))
  if (!reader) throw new ConnectionError('program_unavailable', 409)
  const cwd = mkdtempSync(join(tmpdir(), 'supamec-models-'))
  try {
    const extension = fileURLToPath(new URL('./pi-catalog.mjs', import.meta.url))
    const { stdout } = await run(reader.command, [...piReadOnly, '--extension', extension, '--mode', 'rpc'], {
      env: { ...isolatedEnv(cwd, reader, installOptions), SUPAMEC_PROVIDER_KEY: secret, SUPAMEC_WIRE: wire,
        SUPAMEC_CATALOG_URL: baseUrl + '/models' },
      cwd, timeout: 12_000, killSignal: 'SIGKILL', maxBuffer: 2_097_152, encoding: 'utf8',
    })
    const raw: unknown = JSON.parse(stdout)
    if (secret) checkProviderOutput(secret, raw)
    if (z.object({error: z.literal('key_rejected')}).safeParse(raw).success) throw new ConnectionError('key_rejected')
    const { ids, decision } = catalogue.parse(raw)
    const models = [...new Set(ids.filter(id => modelId.safeParse(id).success && !id.startsWith('-')))].slice(0,4096)
    return { models, decision }
  } catch (error) {
    if (error instanceof ConnectionError) throw error
    throw new ConnectionError('provider_unreachable', 502)
  } finally { rmSync(cwd, { recursive:true, force:true }) }
}

export interface AgentKey {
  baseUrl: string
  wireApi: Wire
  secret?: string
}

export function configureKey(cwd: string, reader: ProgramReader, key: AgentKey, model: string, args: string[]) {
  if (!modelId.safeParse(model).success || model.startsWith('-')) throw new ConnectionError('model_unavailable')
  const env = isolatedEnv(cwd, reader)
  const { secret, wireApi } = key
  // Anthropic 的两个客户端自行追加 /v1/messages。
  const baseUrl = wireApi === 'anthropic' ? key.baseUrl.replace(/\/v1$/u, '') : key.baseUrl
  if (secret && [model, key.baseUrl].some(value => value.includes(secret))) throw new ConnectionError('credential_in_metadata')
  if (reader.kind === 'claude') {
    env.CLAUDE_CONFIG_DIR = cwd
    env.ANTHROPIC_BASE_URL = baseUrl
    env.ANTHROPIC_API_KEY = secret ?? 'local'
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    env.CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY = '1'
    args.push('--bare', '--max-turns', '1', reader.modelFlag, model)
  } else if (reader.kind === 'codex') {
    env.CODEX_HOME = cwd
    env.SUPAMEC_PROVIDER_KEY = secret ?? 'local'
    args.push(reader.modelFlag, model)
    for (const line of [
      'model_provider="supamec"', 'model_providers.supamec.name="SupaMec"',
      'model_providers.supamec.base_url=' + JSON.stringify(baseUrl), 'model_providers.supamec.wire_api="responses"',
      'model_providers.supamec.env_key="SUPAMEC_PROVIDER_KEY"', 'model_providers.supamec.request_max_retries=0',
      'model_providers.supamec.stream_max_retries=0', 'features.shell_tool=false', 'features.shell_snapshot=false',
      'features.multi_agent=false', 'features.multi_agent_v2=false', 'features.view_image=false',
      'features.apps=false', 'features.goals=false', 'features.tool_suggest=false', 'features.external_agent_memory_import=false',
      'web_search="disabled"', 'shell_environment_policy.inherit="none"', 'analytics.enabled=false',
    ]) args.push('-c', line)
  } else {
    env.PI_CODING_AGENT_DIR = cwd
    env.SUPAMEC_PROVIDER_KEY = secret ?? 'local'
    const api = { chat:'openai-completions', responses:'openai-responses', anthropic:'anthropic-messages' }[wireApi]
    const provider = { baseUrl, api, apiKey:'$SUPAMEC_PROVIDER_KEY', models:[{ id:model }] }
    const write = (name: string, data: unknown) =>
      writeFileSync(join(cwd, name), JSON.stringify(data), { mode:0o600, flag:'wx' })
    write('models.json', { providers: { supamec: provider } })
    write('settings.json', { retry:{enabled:false}, compaction:{enabled:false}, quietStartup:true })
    if (wireApi === 'chat') args.push('--extension', fileURLToPath(new URL('./pi-usage.mjs', import.meta.url)))
    args.push('--provider', 'supamec', reader.modelFlag, model)
  }
  return env
}

/** Pi lists a model as provider/model, under the provider name its configuration here uses. */
export const PI_PROVIDER_PREFIX = 'supamec/'

export interface NativeKeyAgentConfig {
  readonly agent: KeyAgent
  readonly env: Record<string, string>
  readonly modelPrefix?: string
  /** The session mode this agent must run in, when Core's sandbox replaces its own. */
  readonly mode?: string
}

export interface NativeKeyAgentOptions {
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly installOptions?: InstallProgramOptions
  /** The outer profile already keeps a read-only agent from writing. This also stops offering it the write tools. */
  readonly readOnly?: boolean
  /** True when Core launches the agent inside its own Seatbelt profile. */
  readonly confined?: boolean
  readonly mcpServers?: RuntimeStartInput['mcpServers']
  /** For questions about untrusted text: the agent answers and can do nothing else. */
  readonly tools?: 'none'
}

// Pi reads MCP servers from its own file; its ACP adapter drops the ones a client passes. Secrets stay in the environment.
function piMcpConfig(servers: RuntimeStartInput['mcpServers'], env: Record<string, string>) {
  const mcpServers: Record<string, unknown> = {}
  for (const raw of Array.isArray(servers) ? servers : []) {
    const server = httpMcpServer.safeParse(raw)
    if (!server.success) continue
    const headers = Object.fromEntries(server.data.headers.map(({ name, value }, index) => {
      const key = `SUPAMEC_MCP_${Object.keys(mcpServers).length}_${index}`
      env[key] = value
      return [name, '${' + key + '}']
    }))
    // A tool call may wait for the owner's approval or for an assistant.
    mcpServers[server.data.name] = { url: server.data.url, headers, exposure: 'direct', timeout: 1_800 }
  }
  return { mcpServers }
}

const httpMcpServer = z.object({
  type: z.literal('http'), name: z.string(), url: z.string().url(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })).default([]),
})

/**
 * Configures an isolated ephemeral directory and key-injected environment for running a full
 * native-tool ACP agent (`pi`, `claude-code`, or `codex` matching the provider's wire format)
 * with zero mutations to `~/.claude` or `~/.codex`. The caller confines the process itself.
 */
export function configureNativeKeyAgent(
  isolatedConfigDir: string,
  agent: KeyAgent,
  key: AgentKey,
  model: string,
  searchPath: string,
  { baseEnv = process.env, installOptions, readOnly = false, confined = false, mcpServers, tools }: NativeKeyAgentOptions = {},
): NativeKeyAgentConfig {
  if (!modelId.safeParse(model).success || model.startsWith('-')) throw new ConnectionError('model_unavailable')
  const { secret, wireApi } = key
  if (secret && [model, key.baseUrl].some(value => value.includes(secret))) {
    throw new ConnectionError('credential_in_metadata')
  }
  const baseUrl = wireApi === 'anthropic' ? key.baseUrl.replace(/\/v1$/u, '') : key.baseUrl
  const configuredProxyEnv = installOptions ? resolveInstallProxyEnv({ ...installOptions, env: baseEnv }) : {}
  const env: Record<string, string> = {
    HOME: isolatedConfigDir,
    TMPDIR: isolatedConfigDir,
    PATH: searchPath,
    ...(baseEnv.LANG ? { LANG: baseEnv.LANG } : {}),
    ...passthroughProxyEnv(baseEnv),
    ...configuredProxyEnv,
    XDG_CONFIG_HOME: isolatedConfigDir,
    XDG_CACHE_HOME: isolatedConfigDir,
    XDG_DATA_HOME: isolatedConfigDir,
    XDG_STATE_HOME: isolatedConfigDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    NO_BROWSER: '1',
    NO_COLOR: '1',
    DISABLE_AUTOUPDATER: '1',
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1',
    SUPAMEC_KEY_INJECTED_AGENT: '1',
  }

  if (agent === 'claude-code') {
    env.CLAUDE_CONFIG_DIR = isolatedConfigDir
    env.ANTHROPIC_BASE_URL = baseUrl
    env.ANTHROPIC_API_KEY = secret ?? 'local'
    env.ANTHROPIC_MODEL = model
    env.CLAUDE_CODE_TMPDIR = isolatedConfigDir
    // The commands it runs do not see the key.
    env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1'
    // Finding tools on demand needs the provider's help. Compatible services may not offer it, so list them all.
    if (new URL(baseUrl).hostname !== 'api.anthropic.com') env.ENABLE_TOOL_SEARCH = 'false'
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    env.CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY = '1'
    writeFileSync(
      join(isolatedConfigDir, 'settings.json'),
      JSON.stringify({ model, permissions: { defaultMode: 'default' } }),
      { mode: 0o600, flag: 'wx' },
    )
  } else if (agent === 'codex') {
    env.CODEX_HOME = isolatedConfigDir
    env.SUPAMEC_PROVIDER_KEY = secret ?? 'local'
    const configToml = [
      'model_provider = "supamec"',
      `model = ${JSON.stringify(model)}`,
      '[model_providers.supamec]',
      'name = "SupaMec"',
      `base_url = ${JSON.stringify(baseUrl)}`,
      'wire_api = "responses"',
      'env_key = "SUPAMEC_PROVIDER_KEY"',
      '[shell_environment_policy]',
      'exclude = ["SUPAMEC_*", "MEC_*"]',
      '',
    ].join('\n')
    writeFileSync(join(isolatedConfigDir, 'config.toml'), configToml, { mode: 0o600, flag: 'wx' })
    // macOS refuses a sandbox inside a sandbox, so Codex must not start its own here. In this mode it leaves
    // confinement to the host and still asks before untrusted commands and file changes.
    if (confined) {
      env.CODEX_ACP_EXTERNAL_SANDBOX = 'true'
      env.INITIAL_AGENT_MODE = 'external-sandbox'
      return { agent, env, mode: 'external-sandbox' }
    }
  } else {
    env.PI_CODING_AGENT_DIR = isolatedConfigDir
    env.SUPAMEC_PROVIDER_KEY = secret ?? 'local'
    const api = { chat: 'openai-completions', responses: 'openai-responses', anthropic: 'anthropic-messages' }[wireApi]
    const provider = { baseUrl, api, apiKey: '$SUPAMEC_PROVIDER_KEY', models: [{ id: model }] }
    writeFileSync(
      join(isolatedConfigDir, 'models.json'),
      JSON.stringify({ providers: { supamec: provider } }),
      { mode: 0o600, flag: 'wx' },
    )
    writeFileSync(
      join(isolatedConfigDir, 'settings.json'),
      JSON.stringify({
        defaultProvider: 'supamec', defaultModel: model, quietStartup: true,
        shellCommandPrefix: 'unset ${!SUPAMEC_@} ${!MEC_@}',
        ...(tools === 'none' ? { defaultTools: [] } : readOnly ? { defaultTools: ['-edit', '-write'] } : {}),
      }),
      { mode: 0o600, flag: 'wx' },
    )
    writeFileSync(join(isolatedConfigDir, 'mcp.json'), JSON.stringify(piMcpConfig(mcpServers, env)), { mode: 0o600, flag: 'wx' })
    return { agent, env, modelPrefix: PI_PROVIDER_PREFIX }
  }

  return { agent, env }
}

export function preferredKeyAgentForWire(wireApi: Wire): KeyAgent {
  return wireApi === 'anthropic' ? 'claude-code' : wireApi === 'responses' ? 'codex' : 'pi'
}
