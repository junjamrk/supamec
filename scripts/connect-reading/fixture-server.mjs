// Loopback only. The ledger never captures request headers, prompts or reply text.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { accuracyOf, chatReply, meter, nativeReply } from './fixture-model.mjs'

function completion(path, model, content, usage) {
  const text = typeof content === 'string' ? content : JSON.stringify(content)
  const options = usage ? { usage } : {}
  if (path === '/v1/messages') return {
    id: 'msg_fixture', type: 'message', role: 'assistant', model, stop_reason: 'end_turn',
    content: [{ type: 'text', text }], ...options,
  }
  if (path === '/v1/responses') return {
    id: 'resp_fixture', object: 'response', status: 'completed', model, output_text: text,
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], ...options,
  }
  return {
    id: 'chatcmpl-fixture', object: 'chat.completion', created: 1, model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }], ...options,
  }
}

function wireUsage(path, { input, output, cached }) {
  if (path === '/v1/chat/completions') return {
    prompt_tokens: input, completion_tokens: output, total_tokens: input + output,
    prompt_tokens_details: { cached_tokens: cached },
  }
  if (path === '/v1/responses') return {
    input_tokens: input, output_tokens: output, total_tokens: input + output,
    input_tokens_details: { cached_tokens: cached },
  }
  return { input_tokens: input, output_tokens: output }
}

function streamChat(res, { id, model, choices, usage }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const frame = choices => ({ id, model, object: 'chat.completion.chunk', created: 1, choices })
  const send = chunk => res.write('data: ' + JSON.stringify(chunk) + '\n\n')
  send(frame([{ index: 0, delta: choices[0].message, finish_reason: null }]))
  send(frame([{ index: 0, delta: {}, finish_reason: 'stop' }]))
  if (usage) send({ ...frame([]), usage })
  res.end('data: [DONE]\n\n')
}

function userPrompt(body) {
  const messages = body.messages ?? body.input
  const content = Array.isArray(messages) ? messages.findLast(message => message.role === 'user')?.content : messages
  const text = Array.isArray(content) ? content.map(part => part.text).join('') : content
  try { return JSON.parse(text) } catch { return undefined }
}

export async function startFixture({ accuracy = 1, respond, report = true, authorize, capabilities } = {}) {
  accuracyOf(accuracy)
  const calls = []
  const paths = ['/v1/decisions', '/v1/systemone', '/v1/chat/completions', '/v1/responses', '/v1/messages']
  const server = createServer(async (req, res) => {
    const path = req.url
    const send = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (authorize && !authorize(req)) return send(401, { error: 'rejected' })
    if (path === '/v1/models' && req.method === 'GET') {
      return send(200, { object: 'list', capabilities, data: ['fixture-a', 'fixture-b'].map(id => ({ id, object: 'model' })) })
    }
    if (req.method !== 'POST' || !paths.includes(path)) return send(404, { error: 'unsupported' })
    try {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        assert(size <= 4 * 1024 * 1024)
        chunks.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(chunks).toString())
      const { model } = body
      assert(typeof model === 'string' && model.length > 0)
      const native = path === '/v1/decisions' || path === '/v1/systemone'
      const prompt = userPrompt(body)
      const content = native ? nativeReply(body, accuracy, path === '/v1/systemone')
        : await respond?.(body, req) ?? (prompt?.questions ? chatReply(prompt, accuracy) : 'Fixture completed.')
      const usage = meter(body, content)
      if (native || path === '/v1/messages') usage.cached = 0
      const state = native ? body.state ?? body.input : prompt
      const count = (native && typeof state === 'string' ? JSON.parse(state) : state)?.items?.length ?? 0
      calls.push({ path, model, ...usage, reported: report, items: count })
      const wire = report ? wireUsage(path, usage) : undefined
      if (native) return send(200, { ...content, ...(wire && { usage: wire }) })
      const result = completion(path, model, content, wire)
      if (body.stream && path === '/v1/chat/completions') return streamChat(res, result)
      return send(200, result)
    } catch {
      send(422, { error: 'fixture_input_invalid' })
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/v1',
    calls,
    setAccuracy(value) { accuracy = accuracyOf(value) },
    close() {
      return new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
  }
}
