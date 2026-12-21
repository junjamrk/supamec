// Preset data adapted from Cindy 256da1cf, packages/model-providers/catalog/providers.json.
// Copyright 2026 XD Inc. Apache-2.0. See third_party/cindy/{LICENSE,NOTICE}.
// Changes: keep provider metadata only, flatten and deduplicate runtime endpoints,
// and include /v1 where the upstream Anthropic SDK supplied it. No model list or credentials.
import http from 'node:http'
import https from 'node:https'
import { z } from 'zod'
import { isPrivateOrLoopbackHost } from '../security/egress-broker/network-policy.ts'
import { type localService, type modelInspection, providerDetails, providerId } from './connection-types.ts'

const endpointSchema = providerDetails.pick({ baseUrl: true, wireApi: true })
export const providerPresetSchema = z.object({
  id: providerId,
  name: providerDetails.shape.name,
  docsUrl: z.string().url().optional(),
  endpoints: z.array(endpointSchema).min(1),
}).strict()
export type ProviderPreset = z.infer<typeof providerPresetSchema>
export type LocalService = z.infer<typeof localService>
type InferredProvider = Omit<z.infer<typeof modelInspection>, 'models'>

// Prefer chat when a service supports several protocols at the same address.
export const providerPresets: readonly ProviderPreset[] = z.array(providerPresetSchema).parse([
  {
    id: 'sub2api', name: 'Sub2API',
    docsUrl: 'https://github.com/Wei-Shaw/sub2api',
    endpoints: [
      { baseUrl: 'https://{endpoint}/v1', wireApi: 'responses' },
    ],
  },
  {
    id: 'openrouter', name: 'OpenRouter',
    docsUrl: 'https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration',
    endpoints: [
      { baseUrl: 'https://openrouter.ai/api/v1', wireApi: 'chat' },
      { baseUrl: 'https://openrouter.ai/api/v1', wireApi: 'responses' },
      { baseUrl: 'https://openrouter.ai/api/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'deepseek', name: 'DeepSeek',
    docsUrl: 'https://api-docs.deepseek.com/guides/anthropic_api',
    endpoints: [
      { baseUrl: 'https://api.deepseek.com', wireApi: 'chat' },
      { baseUrl: 'https://api.deepseek.com/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'zhipu-glm-cn', name: '智谱 GLM（中国大陆）',
    docsUrl: 'https://docs.bigmodel.cn/cn/guide/develop/claude',
    endpoints: [
      { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', wireApi: 'chat' },
      { baseUrl: 'https://open.bigmodel.cn/api/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'zhipu-glm-global', name: 'Z.ai GLM (Global)',
    docsUrl: 'https://docs.z.ai/devpack/tool/claude',
    endpoints: [
      { baseUrl: 'https://api.z.ai/api/paas/v4', wireApi: 'chat' },
      { baseUrl: 'https://api.z.ai/api/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'moonshot-kimi-cn', name: 'Kimi (Moonshot 中国大陆)',
    docsUrl: 'https://platform.moonshot.cn/docs/guide/agent-support',
    endpoints: [
      { baseUrl: 'https://api.moonshot.cn/v1', wireApi: 'chat' },
      { baseUrl: 'https://api.moonshot.cn/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'moonshot-kimi-global', name: 'Kimi (Moonshot Global)',
    docsUrl: 'https://platform.moonshot.ai/docs/guide/agent-support',
    endpoints: [
      { baseUrl: 'https://api.moonshot.ai/v1', wireApi: 'chat' },
      { baseUrl: 'https://api.moonshot.ai/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'moonshot-kimi-code', name: 'Kimi Code（编程计划包月）',
    docsUrl: 'https://www.kimi.com/zh-cn/help/kimi-code/third-party-agents',
    endpoints: [
      { baseUrl: 'https://api.kimi.com/coding/v1', wireApi: 'chat' },
      { baseUrl: 'https://api.kimi.com/coding/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'minimax-cn', name: 'MiniMax（中国大陆）',
    docsUrl: 'https://platform.minimaxi.com/docs/api-reference/responses-create',
    endpoints: [
      { baseUrl: 'https://api.minimaxi.com/v1', wireApi: 'responses' },
      { baseUrl: 'https://api.minimaxi.com/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'minimax-global', name: 'MiniMax (Global)',
    docsUrl: 'https://platform.minimax.io/docs/api-reference/responses-create',
    endpoints: [
      { baseUrl: 'https://api.minimax.io/v1', wireApi: 'responses' },
      { baseUrl: 'https://api.minimax.io/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'aliyun-bailian-coding', name: '阿里云百炼 Coding Plan（包月）',
    docsUrl: 'https://help.aliyun.com/zh/model-studio/coding-plan',
    endpoints: [
      { baseUrl: 'https://coding.dashscope.aliyuncs.com/v1', wireApi: 'chat' },
      { baseUrl: 'https://coding.dashscope.aliyuncs.com/apps/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'aliyun-bailian-token-plan-cn', name: '阿里云百炼 Token Plan（个人版）',
    docsUrl: 'https://help.aliyun.com/zh/model-studio/token-plan-personal-overview',
    endpoints: [
      { baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', wireApi: 'chat' },
      { baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'aliyun-bailian-token-plan-team-cn', name: '阿里云百炼 Token Plan（团队版）',
    docsUrl: 'https://help.aliyun.com/zh/model-studio/token-plan-team-overview',
    endpoints: [
      { baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', wireApi: 'chat' },
      { baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'google-gemini-api', name: 'Google Gemini API',
    docsUrl: 'https://ai.google.dev/gemini-api/docs/openai',
    endpoints: [
      { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', wireApi: 'chat' },
    ],
  },
  {
    id: 'litellm', name: 'LiteLLM Proxy',
    docsUrl: 'https://docs.litellm.ai/docs/proxy/quick_start',
    endpoints: [
      { baseUrl: 'http://127.0.0.1:4000/v1', wireApi: 'chat' },
      { baseUrl: 'http://127.0.0.1:4000/v1', wireApi: 'responses' },
    ],
  },
  {
    id: 'lmstudio', name: 'LM Studio',
    docsUrl: 'https://lmstudio.ai/docs/app/api',
    endpoints: [
      { baseUrl: 'http://127.0.0.1:1234/v1', wireApi: 'chat' },
      { baseUrl: 'http://127.0.0.1:1234/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'llamacpp', name: 'llama.cpp',
    docsUrl: 'https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md',
    endpoints: [
      { baseUrl: 'http://127.0.0.1:8080/v1', wireApi: 'chat' },
    ],
  },
  {
    id: 'vllm', name: 'vLLM',
    docsUrl: 'https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html',
    endpoints: [
      { baseUrl: 'http://127.0.0.1:8000/v1', wireApi: 'chat' },
    ],
  },
  {
    id: 'longcat', name: 'LongCat',
    docsUrl: 'https://longcat.chat/platform/docs/zh/',
    endpoints: [
      { baseUrl: 'https://api.longcat.chat/openai/v1', wireApi: 'chat' },
      { baseUrl: 'https://api.longcat.chat/openai/v1', wireApi: 'responses' },
      { baseUrl: 'https://api.longcat.chat/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'zhipu-coding-plan-cn', name: '智谱 GLM Coding Plan（中国大陆）',
    docsUrl: 'https://docs.bigmodel.cn/cn/coding-plan/quick-start',
    endpoints: [
      { baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4', wireApi: 'chat' },
      { baseUrl: 'https://open.bigmodel.cn/api/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'zai-coding-plan-global', name: 'Z.ai GLM Coding Plan (Global)',
    docsUrl: 'https://docs.z.ai/devpack/overview',
    endpoints: [
      { baseUrl: 'https://api.z.ai/api/coding/paas/v4', wireApi: 'chat' },
      { baseUrl: 'https://api.z.ai/api/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'xiaomi-mimo-api-cn', name: '小米 MiMo API（按量）',
    docsUrl: 'https://mimo.mi.com/docs/zh-CN/quick-start/summary/first-api-call',
    endpoints: [
      { baseUrl: 'https://api.xiaomimimo.com/v1', wireApi: 'chat' },
      { baseUrl: 'https://api.xiaomimimo.com/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'xiaomi-mimo-token-plan-cn', name: '小米 MiMo Token Plan（包月）',
    docsUrl: 'https://mimo.mi.com/docs/zh-CN/quick-start/summary/first-api-call',
    endpoints: [
      { baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', wireApi: 'chat' },
      { baseUrl: 'https://token-plan-cn.xiaomimimo.com/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'volcengine-api', name: '火山方舟 API',
    docsUrl: 'https://www.volcengine.com/docs/82379/1330310',
    endpoints: [
      { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', wireApi: 'chat' },
    ],
  },
  {
    id: 'siliconflow-cn', name: '硅基流动（中国大陆）',
    docsUrl: 'https://docs.siliconflow.cn/cn/userguide/quickstart',
    endpoints: [
      { baseUrl: 'https://api.siliconflow.cn/v1', wireApi: 'chat' },
    ],
  },
  {
    id: 'siliconflow-global', name: '硅基流动',
    docsUrl: 'https://docs.siliconflow.com/en/userguide/quickstart',
    endpoints: [
      { baseUrl: 'https://api.siliconflow.com/v1', wireApi: 'chat' },
    ],
  },
  {
    id: 'volcengine-agent-plan', name: '火山方舟 Agent Plan',
    docsUrl: 'https://docs.volcengine.com/docs/82379/2373738',
    endpoints: [
      { baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3', wireApi: 'chat' },
      { baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'volcengine-coding-plan', name: '火山方舟 Coding Plan',
    docsUrl: 'https://www.volcengine.com/docs/82379/1925114',
    endpoints: [
      { baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3', wireApi: 'chat' },
      { baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'tencentcloud-coding-plan', name: '腾讯云 Coding Plan',
    docsUrl: 'https://cloud.tencent.com/document/product/1823/130092',
    endpoints: [
      { baseUrl: 'https://api.lkeap.cloud.tencent.com/coding/v3', wireApi: 'chat' },
      { baseUrl: 'https://api.lkeap.cloud.tencent.com/coding/anthropic/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'opencode', name: 'OpenCode Zen',
    docsUrl: 'https://opencode.ai/docs/zen/',
    endpoints: [
      { baseUrl: 'https://opencode.ai/zen/v1', wireApi: 'chat' },
    ],
  },
  {
    id: 'opencode-go', name: 'OpenCode Go',
    docsUrl: 'https://opencode.ai/docs/go/',
    endpoints: [
      { baseUrl: 'https://opencode.ai/zen/go/v1', wireApi: 'chat' },
      { baseUrl: 'https://opencode.ai/zen/go/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'vercel-ai-gateway', name: 'Vercel AI Gateway',
    docsUrl: 'https://vercel.com/docs/ai-gateway/coding-agents',
    endpoints: [
      { baseUrl: 'https://ai-gateway.vercel.sh/v1', wireApi: 'chat' },
      { baseUrl: 'https://ai-gateway.vercel.sh/v1', wireApi: 'responses' },
      { baseUrl: 'https://ai-gateway.vercel.sh/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'stepfun', name: '阶跃星辰',
    docsUrl: 'https://platform.stepfun.com/docs/zh/quickstart/overview',
    endpoints: [
      { baseUrl: 'https://api.stepfun.com/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'stepfun-plan-cn', name: '阶跃星辰 Step Plan',
    docsUrl: 'https://platform.stepfun.com/docs/zh/step-plan/quick-start',
    endpoints: [
      { baseUrl: 'https://api.stepfun.com/step_plan/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'agnes', name: 'Agnes AI',
    docsUrl: 'https://wiki.agnes-ai.com/en/docs/overview',
    endpoints: [
      { baseUrl: 'https://apihub.agnes-ai.com/v1', wireApi: 'chat' },
      { baseUrl: 'https://apihub.agnes-ai.com/v1', wireApi: 'responses' },
      { baseUrl: 'https://apihub.agnes-ai.com/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'openhubs', name: 'OpenHubs',
    docsUrl: 'https://openhubs.zhidemai.com/docs',
    endpoints: [
      { baseUrl: 'https://openhubs.zhidemai.com/v1', wireApi: 'chat' },
      { baseUrl: 'https://openhubs.zhidemai.com/v1', wireApi: 'responses' },
      { baseUrl: 'https://openhubs.zhidemai.com/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'hinoki', name: 'Hinoki',
    docsUrl: 'https://hinoki.security',
    endpoints: [
      { baseUrl: 'https://inference.hinoki.security/v1', wireApi: 'chat' },
    ],
  },
  {
    id: 'ollama-cloud', name: 'Ollama Cloud',
    docsUrl: 'https://docs.ollama.com/cloud',
    endpoints: [
      { baseUrl: 'https://ollama.com/v1', wireApi: 'chat' },
      { baseUrl: 'https://ollama.com/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'magpie', name: 'Magpie',
    docsUrl: 'https://usemagpie.ai/docs/integrate',
    endpoints: [
      { baseUrl: 'http://127.0.0.1:3425/v1', wireApi: 'chat' },
      { baseUrl: 'http://127.0.0.1:3425/v1', wireApi: 'responses' },
      { baseUrl: 'http://127.0.0.1:3425/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'iflytek-maas', name: 'iFLYTEK Astron MaaS',
    docsUrl: 'https://maas.xfyun.cn/doc/guide/index.html',
    endpoints: [
      { baseUrl: 'https://maas-api.cn-huabei-1.xf-yun.com/v2', wireApi: 'chat' },
    ],
  },
  {
    id: 'open-design', name: 'Open Design',
    docsUrl: 'https://open-design.ai',
    endpoints: [
      { baseUrl: 'https://amr-link.open-design.ai/v1', wireApi: 'chat' },
    ],
  },
  {
    id: 'command-code', name: 'Command Code',
    docsUrl: 'https://commandcode.ai/docs/provider',
    endpoints: [
      { baseUrl: 'https://api.commandcode.ai/provider/v1', wireApi: 'chat' },
      { baseUrl: 'https://api.commandcode.ai/provider/v1', wireApi: 'responses' },
      { baseUrl: 'https://api.commandcode.ai/provider/v1', wireApi: 'anthropic' },
    ],
  },
  {
    id: 'tokenrhythm', name: '基元律动 · Token Rhythm',
    docsUrl: 'https://tokenrhythm.studio/docs/api-integration',
    endpoints: [
      { baseUrl: 'https://tokenrhythm.studio/v1', wireApi: 'chat' },
      { baseUrl: 'https://tokenrhythm.studio/v1', wireApi: 'responses' },
      { baseUrl: 'https://tokenrhythm.studio/v1', wireApi: 'anthropic' },
    ],
  },
])

function endpoint(input: string): { url: URL, local: boolean } | undefined {
  const raw = input.trim()
  if (raw.length > 2048 || /[\s\x00-\x1f\x7f\\?#{}]/u.test(raw)) return undefined
  // Check the original authority before URL normalizes integer, octal and shortened IPv4 spellings.
  const host = /^https?:\/\/(\[[\da-f:.]+\]|[^\/:@%]+)(?::\d{1,5})?(?:\/|$)/iu.exec(raw)?.[1]?.toLowerCase()
  if (!host) return undefined
  const url = URL.parse(raw)
  if (!url || url.port === '0' || url.username || url.password || url.search || url.hash) return undefined
  const local = host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
  if (local) {
    // Pin localhost to a literal so a later lookup cannot change the destination.
    if (host === 'localhost') url.hostname = '127.0.0.1'
  } else if (url.protocol !== 'https:' || isPrivateOrLoopbackHost(url.hostname)) {
    return undefined
  }
  return { url, local }
}

export function isLocalEndpoint(input: string): boolean {
  return endpoint(input)?.local === true
}

const ollama: LocalService = { name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', wireApi: 'chat' }
const knownEndpoints = [
  ...providerPresets.flatMap(preset => preset.endpoints).filter(service => !service.baseUrl.includes('{endpoint}')),
  ollama,
]

export function guessProvider(input: string): InferredProvider | undefined {
  const parsed = endpoint(input)
  if (!parsed) return undefined
  const { url } = parsed
  const path = url.pathname.replace(/\/+$/u, '')
  const operation = /\/(chat\/completions|responses|messages|models|decisions|systemone)$/u.exec(path)
  const prefix = operation ? path.slice(0, operation.index) : path
  const explicit = url.origin + prefix
  const known = knownEndpoints.find(item => item.baseUrl === explicit)
    ?? (!path ? knownEndpoints.find(item => item.baseUrl.startsWith(url.origin + '/')) : undefined)
  // A custom /models or /systemone can live directly at the origin. Inspecting
  // that URL and then saving the inferred base must not silently add a version.
  const versioned = url.hostname === 'api.openai.com' || url.hostname === 'api.anthropic.com'
  const baseUrl = path ? explicit : known?.baseUrl ?? url.origin + (versioned ? '/v1' : '')
  const wireApi = known?.wireApi ?? (url.hostname === 'api.anthropic.com' || /\/anthropic(?:\/|$)/u.test(prefix)
    ? 'anthropic' : url.hostname === 'api.openai.com' ? 'responses' : 'chat')
  switch (operation?.[1]) {
    case 'chat/completions': return { baseUrl, wireApi: 'chat' }
    case 'messages': return { baseUrl, wireApi: 'anthropic' }
    case 'responses': return { baseUrl, wireApi: 'responses' }
    case 'decisions': return { baseUrl, wireApi, decision: 'openai' }
    case 'systemone': return { baseUrl, wireApi, decision: 'systemone' }
    default: return { baseUrl, wireApi }
  }
}

const defaults: readonly LocalService[] = [
  ollama,
  ...providerPresets.flatMap(({ id, name, endpoints }) => {
    if (!['lmstudio', 'llamacpp', 'vllm', 'litellm'].includes(id)) return []
    const local = endpoints.find(item => item.wireApi === 'chat' && isLocalEndpoint(item.baseUrl))
    return local ? [{ name, ...local }] : []
  }),
]
const modelList = z.object({ data: z.array(z.object({ id: z.string().trim().min(1) })) })
const maxBytes = 1024 * 1024

/** Use a direct loopback socket. A service cannot redirect this unauthenticated probe to another host. */
function hasModelsEndpoint(baseUrl: string): Promise<boolean> {
  return new Promise(done => {
    const url = new URL(baseUrl + '/models')
    const transport = url.protocol === 'http:' ? http : https
    const request = transport.get(url, {
      agent: false, signal: AbortSignal.timeout(1_200), headers: { accept: 'application/json' },
    }, response => {
      response.on('error', () => done(false))
      if (response.statusCode !== 200 || Number(response.headers['content-length']) > maxBytes) {
        response.destroy()
        done(false)
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.byteLength
        if (size > maxBytes) {
          response.destroy()
          done(false)
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () => {
        try {
          done(response.complete && modelList.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).success)
        } catch {
          done(false)
        }
      })
    })
    request.on('error', () => done(false))
  })
}

export async function localServices(
  services: readonly LocalService[] = process.env.MEC_NETWORK_DISABLED === '1' || process.env.NODE_TEST_CONTEXT ? [] : defaults,
): Promise<LocalService[]> {
  const found = await Promise.all(services.map(async service => {
    const parsed = endpoint(service.baseUrl)
    if (!parsed?.local) return undefined
    const baseUrl = parsed.url.href.replace(/\/+$/u, '')
    if (await hasModelsEndpoint(baseUrl)) return { name: service.name, baseUrl, wireApi: service.wireApi }
    return undefined
  }))
  return found.filter(item => item !== undefined)
}
