type Message = { role: string; content: string | object[] | null }

export function breakpoint() {
  return { cache_control: { type: 'ephemeral' } }
}

export function cachedText(text: string) {
  return [{ type: 'text', text, ...breakpoint() }]
}

function hostOf(url: string): string | undefined {
  return URL.parse(url)?.hostname.toLowerCase()
}

function openRouter(url: string) {
  return hostOf(url) === 'openrouter.ai'
}

function bailian(url: string) {
  const host = hostOf(url)
  return host === 'dashscope.aliyuncs.com' || host === 'dashscope-intl.aliyuncs.com' || host === 'coding.dashscope.aliyuncs.com'
}

export function explicitChat(url: string, model: string) {
  const id = (model.split(':')[0] ?? model).toLowerCase()
  if (openRouter(url)) {
    return id.startsWith('anthropic/') || [
      'deepseek/deepseek-v3.2', 'qwen/qwen3-max', 'qwen/qwen-plus',
      'qwen/qwen3.6-plus', 'qwen/qwen3-coder-plus', 'qwen/qwen3-coder-flash',
    ].includes(id)
  }
  if (bailian(url)) {
    return id.startsWith('qwen')
  }
  return false
}

export function responsesCache(url: string, model: string) {
  return openRouter(url) && model.startsWith('anthropic/') ? breakpoint() : {}
}

export function chatMessages(url: string, model: string, messages: Message[], prefixLength?: number, stableHistory = false) {
  if (!explicitChat(url, model)) return messages
  // A moving content marker would rewrite every previously sent answer.
  const boundary = stableHistory ? messages.findIndex(m => m.role === 'assistant' && m.content) : undefined
  return cacheMessages(messages, prefixLength, boundary)
}

export function cacheMessages(messages: Message[], prefixLength?: number, boundary = messages.length - 2) {
  return messages.map((message, index) => {
    const { role, content } = message
    if (index === messages.length - 1 && prefixLength && typeof content === 'string' && prefixLength < content.length) {
      return { ...message, content: [...cachedText(content.slice(0, prefixLength)), { type: 'text', text: content.slice(prefixLength) }] }
    }
    if (role !== 'system' && index !== boundary) return message
    if (!content || role === 'tool') return message
    if (typeof content === 'string') return { ...message, content: cachedText(content) }
    const last = content.at(-1)
    if (!last) return message
    return { ...message, content: [...content.slice(0, -1), { ...last, ...breakpoint() }] }
  })
}
