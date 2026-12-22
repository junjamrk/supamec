import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createServer } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')

// 在两个客户端上模拟审批晚于请求截止。只记录生命周期，不执行工具。
async function observe(mode) {
  const trace = []
  const start = performance.now()
  const note = label => trace.push([Math.round(performance.now() - start), label])
  const mcp = new Server({ name: 'probe', version: '1' }, { capabilities: { tools: {} } })
  const wire = new StreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID(), enableJsonResponse: true })
  const lifetime = new AsyncLocalStorage()
  let signal
  let connection
  const waiting = Promise.withResolvers()
  const final = Promise.withResolvers()
  mcp.setRequestHandler(CallToolRequestSchema, async (_, info) => {
    note('开始等待')
    signal = info.signal
    connection = lifetime.getStore()
    signal.addEventListener('abort', () => note('协议取消'), { once: true })
    connection.addEventListener('abort', () => note('连接断开'), { once: true })
    waiting.resolve()
    await wait(550)
    note('模拟本人晚到')
    final.resolve()
    return { content: [{ type: 'text', text: '仅测量' }] }
  })
  await mcp.connect(wire)
  const http = createServer((req, res) => {
    const disconnect = new AbortController()
    res.once('close', () => { if (!res.writableEnded) disconnect.abort() })
    lifetime.run(disconnect.signal, () => wire.handleRequest(req, res)).catch(() => res.destroy())
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  const url = new URL('http://127.0.0.1:' + http.address().port + '/mcp')
  const client = new Client({ name: '外部程序', version: '1' })
  const transport = new StreamableHTTPClientTransport(url)
  try {
    await client.connect(transport)
    const tool = { name: 'wait', arguments: {} }
    if (mode === 'sdk') {
      await assert.rejects(client.callTool(tool, undefined, { timeout: 170 }), error => error.code === -32001)
      note('客户端请求超时')
    } else {
      const request = fetch(url, {
        method: 'POST',
        headers: { 'mcp-session-id': transport.sessionId, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: tool }),
        signal: AbortSignal.timeout(170),
      })
      await assert.rejects(request, error => error.name === 'TimeoutError')
      note('HTTP 请求超时')
    }
    await Promise.all([waiting.promise, final.promise])
    console.log(mode, trace, '协议已取消', signal.aborted, '连接已断', connection.aborted)
    assert(signal.aborted || connection.aborted, '晚到之前必须能识别失效')
    if (mode === 'sdk') assert(signal.aborted)
    if (mode === 'raw') assert(connection.aborted)
  } finally {
    await client.close()
    await mcp.close()
    http.closeAllConnections()
    http.close()
  }
}

await observe('sdk')
await observe('raw')
