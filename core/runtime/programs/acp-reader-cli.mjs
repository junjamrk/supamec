// Read-only ACP one-shot bridge for native ACP agents (Antigravity / OpenCode).
// Denies all permission prompts and fs writes; emits a single JSON result receipt on stdout.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

function parseArgs(argv) {
  let binary = ''
  let acpArgs = ['acp']
  let systemPrompt = ''
  let schema = ''
  let model = ''
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--binary') binary = argv[++i] ?? ''
    else if (arg === '--acp-args') acpArgs = JSON.parse(argv[++i] ?? '["acp"]')
    else if (arg === '--system-prompt') systemPrompt = argv[++i] ?? ''
    else if (arg === '--json-schema') schema = argv[++i] ?? ''
    else if (arg === '--model') model = argv[++i] ?? ''
  }
  return { binary, acpArgs, systemPrompt, schema, model }
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = []
    process.stdin.on('data', chunk => chunks.push(chunk))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', reject)
  })
}

function extractJson(raw) {
  const trimmed = raw.trim()
  try {
    JSON.parse(trimmed)
    return trimmed
  } catch { /* inspect fenced blocks below */ }
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed)
  if (fenced && fenced[1]) return fenced[1].trim()
  const embedded = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (embedded && embedded[1]) return embedded[1].trim()
  return trimmed
}

function hasMeaningfulSchema(rawSchema) {
  const trimmed = rawSchema?.trim() ?? ''
  if (!trimmed || trimmed === '{}') return false
  try {
    const parsed = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    return ['type', 'properties', 'required', 'anyOf', 'oneOf', 'allOf', 'enum', 'const', '$ref', 'items']
      .some(key => Object.hasOwn(parsed, key))
  } catch {
    return true
  }
}

function writeStdoutFlushed(chunk) {
  return new Promise((resolve, reject) => {
    process.stdout.write(chunk, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

async function main() {
  const { binary, acpArgs, systemPrompt, schema, model } = parseArgs(process.argv.slice(2))
  if (!binary) {
    process.exitCode = 2
    return
  }
  const structuredMode = hasMeaningfulSchema(schema)
  const promptText = await readStdin()
  const fullInstruction = [
    systemPrompt,
    'Read-only mode: do not call tools, edit files, or execute commands.',
    ...(structuredMode ? [`Return ONLY one valid JSON object matching this JSON Schema:\n${schema}`] : []),
  ].filter(Boolean).join('\n\n')

  const child = spawn(binary, acpArgs, {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['pipe', 'pipe', 'ignore'],
  })

  let nextId = 1
  const pending = new Map()
  let collectedText = ''

  const send = (payload) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n')
  }

  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    send({ id, method, params })
  })

  child.on('error', () => process.exit(1))
  child.on('close', () => {
    for (const p of pending.values()) p.reject(new Error('ACP agent closed unexpectedly'))
    pending.clear()
  })

  createInterface({ input: child.stdout }).on('line', (line) => {
    if (!line.trim()) return
    let msg
    try { msg = JSON.parse(line) } catch (err) {
      process.stderr.write(`[supamec][acp-reader] Ignoring malformed ACP JSON line: ${err instanceof Error ? err.message : String(err)}\n`)
      return
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = pending.get(msg.id)
      if (!waiter) return
      pending.delete(msg.id)
      if (msg.error) waiter.reject(new Error(msg.error.message || 'ACP error'))
      else waiter.resolve(msg.result)
      return
    }
    if (msg.method === 'session/request_permission' && msg.id !== undefined) {
      const rejectOpt = (msg.params?.options ?? []).find(o => o.kind === 'reject_once' || o.kind === 'reject_always')
      send({
        id: msg.id,
        result: rejectOpt
          ? { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
          : { outcome: { outcome: 'cancelled' } },
      })
      return
    }
    if (msg.method === 'fs/write_text_file' && msg.id !== undefined) {
      send({ id: msg.id, error: { code: -32000, message: 'Read-only ACP reader denies writes' } })
      return
    }
    if (msg.method === 'session/update') {
      const u = msg.params?.update
      if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && typeof u.content.text === 'string') {
        collectedText += u.content.text
      }
    }
  })

  try {
    const init = await rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      clientInfo: { name: 'supamec-reader', version: '0.1.0' },
    })
    const supportsSystemPrompt = Boolean(init?.agentCapabilities?.sessionCapabilities?.systemPrompt)
    const created = await rpc('session/new', {
      cwd: process.cwd(),
      mcpServers: [],
      ...(supportsSystemPrompt && fullInstruction
        ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: fullInstruction }] } }
        : {}),
    })
    const sessionId = created.sessionId
    if (model) {
      const opt = Array.isArray(created.configOptions)
        ? created.configOptions.find(o => o.type === 'select' && o.category === 'model')
        : undefined
      if (!opt) {
        throw new Error(`ACP agent does not expose model selection for requested model '${model}'`)
      }
      if (opt.currentValue !== model) {
        const switched = await rpc('session/set_config_option', { sessionId, configId: opt.id, value: model })
        const updated = Array.isArray(switched?.configOptions)
          ? switched.configOptions.find(o => o.id === opt.id)
          : undefined
        if (!updated || updated.currentValue !== model) {
          throw new Error(`ACP agent did not confirm requested model '${model}'`)
        }
      }
    }
    const promptBody = supportsSystemPrompt ? promptText : `${fullInstruction}\n\n${promptText}`
    const response = await rpc('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: promptBody }],
    })
    if (response?.stopReason === 'refusal' || response?.stopReason === 'cancelled') {
      throw new Error(`ACP reader stopped with reason: ${response.stopReason}`)
    }
    let structuredOutput
    if (structuredMode) {
      structuredOutput = JSON.parse(extractJson(collectedText))
    }
    const usage = response?.usage
      ? {
          input_tokens: response.usage.inputTokens ?? 0,
          output_tokens: response.usage.outputTokens ?? 0,
          ...(response.usage.cachedReadTokens != null ? { cache_read_input_tokens: response.usage.cachedReadTokens } : {}),
        }
      : undefined
    const receipt = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: collectedText,
      ...(structuredOutput !== undefined ? { structured_output: structuredOutput } : {}),
      ...(usage ? { usage } : {}),
    }
    await writeStdoutFlushed(JSON.stringify(receipt) + '\n')
    child.stdin.end()
    child.kill('SIGTERM')
    child.unref()
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    child.kill('SIGKILL')
    process.exitCode = 1
  }
}

await main()
