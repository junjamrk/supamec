import { it } from 'node:test'
import assert from 'node:assert/strict'
import { runConnectorContract } from './connector-contract.ts'
import { scenario, stream } from './fixture.ts'

runConnectorContract('ReplayConnector', scenario)
it('reconciles configured unsuccessful outcomes and reports simulated link changes', async () => {
  const { connector } = scenario()
  const { grantVersion } = await connector.me()
  for (const [target, state] of [['beta', 'unknown'], ['gamma', 'denied'], ['delta', 'unsupported']] as const) {
    const result = await connector.write(stream(target), { kind: 'send', text: 'fixture' }, target, grantVersion)
    assert.equal(result.state, state)
    assert.deepEqual(await connector.reconcile(target), result)
  }
  for (const link of ['degraded', 'offline', 'online'] as const) {
    connector.setLink(link)
    assert.equal((await connector.status()).link, link)
  }
})
