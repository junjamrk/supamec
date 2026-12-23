// 原型默认只在当前页面演示，不接触本机程序。只接受固定示例词，不保存输入。
export function previewConnection() {
  const programs = [
    { id: 'pi', label: 'Pi', state: 'not_installed' },
    { id: 'claude-code', label: 'Claude Code', state: 'adapter_missing', version: '示例' },
    { id: 'codex', label: 'Codex', state: 'ready', version: '示例' },
    { id: 'antigravity', label: 'Antigravity', state: 'not_installed' },
  ]
  const state = { providers: [], thinking: null, reading: null }
  const presets = ['DeepSeek', 'OpenAI', 'Anthropic'].map((name, i) => ({
    name, id: name.toLowerCase(), endpoints: [{ baseUrl: 'https://example.invalid/v1', wireApi: ['chat','responses','anthropic'][i] }],
  }))
  const row = id => programs.find(p => p.id === id)
  return {
    async get(path) {
      if (path.endsWith('/catalog')) return { presets }
      if (path.endsWith('/programs')) return { programs }
      return state
    },
    async put(_, {selected}) { state.thinking = selected },
    async post(path, input) {
      if (path.endsWith('/install')) {
        const p = row(input.id)
        p.state = p.state === 'adapter_missing' ? 'ready' : 'signed_out'
        p.version = '示例'
        return { programs }
      }
      if (path.endsWith('/connect')) {
        if (input.secret !== 'demo') throw Error('demo')
        const wanted = { chat:'pi', responses:'codex', anthropic:'claude-code' }[input.wireApi]
        const agent = row(wanted).state === 'not_installed' ? 'pi' : wanted
        const provider = { agent, id:'example', name:input.name, defaultModel:'示例模型' }
        state.providers = [provider]
        state.thinking = { kind:'provider', id:provider.id, model:provider.defaultModel }
        return { agent, provider }
      }
      if (path.endsWith('/ask')) return { stoppedReason:'completed', answer:'我能收到你的问题。现在使用的是示例数据。' }
      if (path.endsWith('/programs')) return { programs }
      if (path.endsWith('/test')) return { ok:true }
      throw Error('unknown')
    },
  }
}
