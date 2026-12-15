import assert from 'node:assert/strict'
import { it } from 'node:test'
import { canonicalMecEnv, normalizeMecHeaders, readMecEnv } from '../bootstrap/legacy-compat.ts'
import { Capabilities } from '../capabilities.ts'
import { VirtualClock } from '../clock.ts'
import { createApi } from '../api/router.ts'
import { createCoreMcpHttpHandler } from '../mcp/server/http-handler.ts'
import { sanitizeChildEnv } from '../runtime/sandbox/env.ts'
import { sanitizeUpstreamHeaders } from '../security/egress-broker/network-policy.ts'
import { Store } from '../storage/store.ts'
import { inMemoryLoopbackClient } from './loopback.ts'

it('accepts previous input names for one release, gives canonical inputs priority and warns once without values', (t) => {
  const warning = t.mock.method(process, 'emitWarning', () => {})
  const env = { MEC_CORE_TOKEN: 'current-fixture', AIU_CORE_TOKEN: 'previous-fixture' }
  assert.equal(readMecEnv(env, 'MEC_CORE_TOKEN'), env.MEC_CORE_TOKEN)
  assert.equal(readMecEnv({ AIU_CORE_TOKEN: env.AIU_CORE_TOKEN }, 'MEC_CORE_TOKEN'), env.AIU_CORE_TOKEN)
  assert.equal(readMecEnv({ PACHAT_FIXTURE_TOKEN: 'gallery-fixture' }, 'MEC_FIXTURE_TOKEN'), 'gallery-fixture')
  assert.deepEqual({ ...canonicalMecEnv({ ...env, AIU_GATEWAY_API_KEY: 'gateway-fixture' }) }, {
    MEC_CORE_TOKEN: env.MEC_CORE_TOKEN, AIU_GATEWAY_API_KEY: 'gateway-fixture',
  })
  const headers = { 'X-AIU-Token': 'previous-fixture', 'X-MEC-Token': 'current-fixture' }
  normalizeMecHeaders(headers)
  assert.deepEqual(headers, { 'x-mec-token': 'current-fixture' })
  assert.equal(warning.mock.callCount(), 1)
  assert.doesNotMatch(String(warning.mock.calls[0]?.arguments[0]), /fixture/)
})

it('keeps both generations of credentials out of child environments and upstream HTTP', () => {
  const baseEnv = { AIU_CORE_TOKEN: 'owner-fixture', MEC_CORE_TOKEN: 'current-owner-fixture' }
  const scoped = sanitizeChildEnv({ baseEnv, envAllowlist: { AIU_SESSION_TOKEN: 'session-fixture' } })
  assert.equal(scoped.MEC_SESSION_TOKEN, 'session-fixture')
  assert.ok(!('AIU_SESSION_TOKEN' in scoped))
  assert.ok(!('MEC_CORE_TOKEN' in scoped))
  assert.throws(() => sanitizeChildEnv({ baseEnv, envAllowlist: { MEC_SESSION_TOKEN: 'owner-fixture' } }), /restricted secret/)
  for (const name of ['AIU_SECRET_DEMO', 'MEC_SECRET_DEMO', 'PACHAT_FIXTURE_TOKEN', 'MEC_FIXTURE_TOKEN']) {
    assert.throws(() => sanitizeChildEnv({ baseEnv, extraEnv: { [name]: 'fixture' } }), /restricted secret/)
  }
  const upstream = sanitizeUpstreamHeaders({
    'X-AIU-Token': 'old', 'x-mec-token': 'new', 'X-AIU-Mcp-Token': 'old', 'X-MEC-Mcp-Token': 'new',
    'X-AIU-Session-Token': 'old', 'x-mec-session-token': 'new', accept: 'application/json',
  }, [])
  assert.deepEqual(upstream, { accept: 'application/json' })
})

it('authenticates old and current owner headers on Core and session headers on standalone MCP', async (t) => {
  const request = inMemoryLoopbackClient(t)
  const store = new Store(':memory:')
  const clock = new VirtualClock('2026-12-10T00:00:00Z')
  const token = 'owner-test-only'
  const caps = new Capabilities([], clock, store, () => {})
  const api = createApi(store, [], caps, clock, undefined, undefined, undefined, undefined, { authToken: token })
  const mcp = createCoreMcpHttpHandler({ owner: 'fixture', store, clock, token: 'session-test-only' })
  t.after(async () => { await api.close(); await mcp.close(); store.close() })
  const url = await api.listen(0)
  for (const key of ['X-AIU-Token', 'X-MEC-Token']) {
    assert.equal((await request(url + '/api/conversations', { headers: { [key]: token } })).status, 200)
  }
  assert.equal((await request(url + '/api/conversations', { headers: { 'X-AIU-Token': token, 'X-MEC-Token': 'wrong' } })).status, 403)
  for (const key of ['X-AIU-Mcp-Token', 'X-MEC-Mcp-Token']) {
    const req = new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { [key]: mcp.token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'compat-fixture', version: '1' },
      } }),
    })
    const res = await mcp.handleWebRequest(req)
    assert.equal(res.status, 200)
    assert.ok(res.headers.get('mcp-session-id'))
  }
})
