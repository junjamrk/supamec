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
import { piReadOnly, type ProgramReader } from './catalog.ts'

type Wire = ConnectionView['wireApi']
type Service = Pick<ConnectionView, 'wireApi' | 'agent'>

// Q89/Q90：只给了密钥的本人不必自己装程序，产品把缺的那个装进自己的目录。
async function provide(directory: ProgramDirectory, id: KeyAgent) {
  try { await directory.install(id) } catch { throw new ConnectionError('program_unavailable', 409) }
  return directory.keyReader(id)
}

export async function ensureKeyProgram(directory: ProgramDirectory | undefined, service: Service) {
  const route = keyProgram(directory, service)
  if (route || !directory) return route
  await provide(directory, service.agent ?? 'pi')
  return keyProgram(directory, service)
}

export function keyProgram(directory: ProgramDirectory | undefined, service: Service) {
  const preferred: KeyAgent = service.wireApi === 'anthropic' ? 'claude-code' : service.wireApi === 'responses' ? 'codex' : 'pi'
  // 试答时选定的程序不可因为安装顺序发生变化而悄悄切换。
  const program = service.agent ?? (directory?.keyReader(preferred) ? preferred : 'pi')
  if (program !== preferred && program !== 'pi') return undefined
  const reader = directory?.keyReader(program)
  return reader ? { program, reader } : undefined
}

function isolatedEnv(cwd: string, reader: ProgramReader): NodeJS.ProcessEnv {
  return {
    HOME: cwd, TMPDIR: cwd, PATH: reader.searchPath, LANG: process.env.LANG,
    NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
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
export async function agentModels(directory: ProgramDirectory | undefined, baseUrl: string, wire: Wire, secret?: string) {
  const reader = directory?.keyReader('pi') ?? (directory && await provide(directory, 'pi'))
  if (!reader) throw new ConnectionError('program_unavailable', 409)
  const cwd = mkdtempSync(join(tmpdir(), 'supamec-models-'))
  try {
    const extension = fileURLToPath(new URL('./pi-catalog.mjs', import.meta.url))
    const { stdout } = await run(reader.command, [...piReadOnly, '--extension', extension, '--mode', 'rpc'], {
      env: { ...isolatedEnv(cwd, reader), SUPAMEC_PROVIDER_KEY: secret, SUPAMEC_WIRE: wire,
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
