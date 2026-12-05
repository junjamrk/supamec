import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { z } from 'zod'
import {
  createAiuGatewayModel,
  GatewayBudgetError,
} from '../model/aiu-gateway.ts'
import {
  aggregateSseResponsesBody,
  HttpModel,
  ModelFailure,
  retryAfterDelayMs,
} from '../model/structured.ts'

it('honors 429 Retry-After integer seconds and HTTP dates, clamped safely', async () => {
  assert.equal(retryAfterDelayMs('3', 0, 0), 3000)
  assert.equal(retryAfterDelayMs('0', 0, 0), 250)
  assert.equal(retryAfterDelayMs('999', 0, 0), 60_000)
  const target = new Date(10_000).toUTCString()
  assert.equal(retryAfterDelayMs(target, 0, 5_000), 5_000)
  assert.equal(retryAfterDelayMs(null, 0, 0), 2000)

  const sleeps: number[] = []
  let calls = 0
  const model = new HttpModel(
    { endpoint: 'http://127.0.0.1:8788/v1/chat/completions', model: 'm1', firstParty: true },
    async () => {
      calls += 1
      if (calls === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } })
      }
      return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] })
    },
    async ms => { sleeps.push(ms) },
  )
  const out = await model.generate({
    purpose: 'classify',
    promptVersion: 'v1',
    sensitivity: 'normal',
    instructions: 'Return JSON',
    context: 'hi',
    schemaName: 'res',
    output: z.object({ ok: z.boolean() }).strict(),
  })
  assert.deepEqual(out, { ok: true })
  assert.equal(calls, 2)
  assert.deepEqual(sleeps, [2000])
})

it('aggregates SSE /v1/responses output streams cleanly', async () => {
  const sse = [
    'event: response.created',
    'data: {"type":"response.created","response":{"id":"resp_1","model":"Aiden/aiu-gpt-6-astra"}}',
    '',
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"{\\"ok\\":"}',
    '',
    'event: response.output_text.delta',
    'data: {"type":"response.output_text.delta","delta":"true}"}',
    '',
    'event: response.completed',
    'data: {"type":"response.completed","response":{"id":"resp_1","model":"Aiden/aiu-gpt-6-astra","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"{\\"ok\\":true}"}]}],"usage":{"input_tokens":12,"output_tokens":4,"total_tokens":16}}}',
    '',
  ].join('\n')
  const resp = new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
  const parsed = await aggregateSseResponsesBody(resp) as { model?: string, usage?: { total_tokens?: number } }
  assert.equal(parsed.model, 'Aiden/aiu-gpt-6-astra')
  assert.equal(parsed.usage?.total_tokens, 16)
})

it('reads providers.json, rotating gateway key, resolves case-insensitive slug, enforces firstParty & daily budget', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aiu-gw-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const stateDir = join(root, 'spy')
  const gwDir = join(root, 'gw')
  const appHome = join(root, 'app')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(join(gwDir, 'runtime'), { recursive: true })
  mkdirSync(appHome, { recursive: true })

  writeFileSync(join(stateDir, 'providers.json'), JSON.stringify({
    version: 1,
    activeProviderId: 'aiu-gateway',
    activeModel: 'aiden/aiu-gpt-6-astra',
  }))
  writeFileSync(join(gwDir, 'gateway.pid.json'), JSON.stringify({
    pid: 42424,
    openaiBaseUrl: 'http://127.0.0.1:8799/v1',
  }))
  writeFileSync(join(gwDir, 'runtime', 'api-key'), 'gw-secret-key-1\n', { mode: 0o600 })
  writeFileSync(join(appHome, 'model-catalog.json'), JSON.stringify({
    models: [{ id: 'Aiden/AIU-GPT-6-Astra' }],
  }))

  const seenAuth: string[] = []
  const seenUrls: string[] = []
  const gw = createAiuGatewayModel({
    stateDir,
    gatewayDataDir: gwDir,
    aiuAppHomeDir: appHome,
    role: 'chief',
    maxDailyCalls: 2,
    isPidAlive: pid => pid === 42424,
    transport: async (url, init) => {
      seenUrls.push(String(url))
      const headers = new Headers(init?.headers)
      seenAuth.push(headers.get('authorization') ?? '')
      assert.equal(headers.get('x-openai-actor-authorization'), 'aiu')
      return Response.json({
        model: 'Aiden/AIU-GPT-6-Astra',
        output: [
          { type: 'function_call', call_id: 'c1', name: 'list_obligations', arguments: '{"tier":"L1"}' },
        ],
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, input_tokens_details: { cached_tokens: 60 } },
      })
    },
  })

  assert.equal(gw.baseUrl, 'http://127.0.0.1:8799/v1')
  assert.equal(gw.model, 'Aiden/AIU-GPT-6-Astra')

  const turn1 = await gw.chat.turn({
    instructions: 'hi',
    messages: [{ role: 'user', content: '查 L1' }],
    tools: [{ name: 'list_obligations', description: 'list', parameters: { type: 'object' } }],
    sensitivity: 'l4',
  })
  assert.equal(turn1.toolCalls.length, 1)
  assert.equal(turn1.toolCalls[0]?.name, 'list_obligations')
  assert.equal(turn1.usage.cachedInputTokens, 60)

  // Rotate bearer key on disk and confirm lazy re-read picks it up without restart.
  writeFileSync(join(gwDir, 'runtime', 'api-key'), 'gw-secret-key-2\n', { mode: 0o600 })
  await gw.chat.turn({
    instructions: 'hi',
    messages: [{ role: 'user', content: '再查一次' }],
    tools: [],
    sensitivity: 'normal',
  })
  assert.deepEqual(seenAuth, ['Bearer gw-secret-key-1', 'Bearer gw-secret-key-2'])
  assert.equal(seenUrls[0], 'http://127.0.0.1:8799/v1/responses')

  // 3rd call hits daily budget circuit breaker.
  await assert.rejects(
    gw.chat.turn({ instructions: 'hi', messages: [{ role: 'user', content: '3rd' }], tools: [], sensitivity: 'normal' }),
    err => err instanceof GatewayBudgetError && err.code === 'MODEL_BUDGET_EXCEEDED',
  )

  // Per-model firstParty gate blocks l4 / unknown sensitivity.
  let thirdPartyCalls = 0
  const thirdParty = createAiuGatewayModel({
    stateDir,
    gatewayDataDir: gwDir,
    aiuAppHomeDir: appHome,
    isFirstPartyModel: () => false,
    transport: async () => { thirdPartyCalls += 1; return Response.json({}) },
  })
  await assert.rejects(
    thirdParty.chat.turn({ instructions: 'hi', messages: [{ role: 'user', content: 'secret' }], tools: [], sensitivity: 'l4' }),
    err => err instanceof ModelFailure && err.kind === 'route',
  )
  await assert.rejects(
    thirdParty.structured.generate({
      purpose: 'classify',
      promptVersion: 'v1',
      sensitivity: 'unknown',
      instructions: 'x',
      context: 'y',
      schemaName: 'z',
      output: z.object({ ok: z.boolean() }),
    }),
    err => err instanceof ModelFailure && err.kind === 'route',
  )
  assert.equal(thirdPartyCalls, 0)
})
