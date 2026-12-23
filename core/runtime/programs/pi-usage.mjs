// Pi 会把提供方漏报的分项填成零。只在密钥模式的聊天接口，把原有的数字交给计量器。
import { writeSync } from 'node:fs'

function counter(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export default function usage(pi) {
  pi.on('provider_stream_event', ({ provider, api, data }) => {
    if (provider !== 'supamec' || api !== 'openai-completions' || !data?.usage) return
    const u = data.usage
    const counts = {
      prompt_tokens: counter(u.prompt_tokens),
      completion_tokens: counter(u.completion_tokens),
      total_tokens: counter(u.total_tokens),
      prompt_cache_hit_tokens: counter(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens),
    }
    const bytes = Buffer.from(JSON.stringify({ type: 'supamec_usage', counts }) + '\n')
    for (let at = 0; at < bytes.length;) at += writeSync(1, bytes, at, bytes.length - at)
  })
}
