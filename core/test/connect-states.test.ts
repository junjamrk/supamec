import assert from 'node:assert/strict'
import { it } from 'node:test'
import { InstallError, installFailure } from '../runtime/programs/install.ts'
import { bootAcpDaemon } from './acp-daemon-fixture.ts'

const npm = (code: string) => Object.assign(new Error('Command failed'), { code: 1, stderr: `npm error code ${code}\nnpm error /Users/someone/secret/path` })

it('an install that stops says why, without the paths in the program output', () => {
  assert.equal(installFailure(npm('ENOTFOUND')), 'install_network')
  assert.equal(installFailure(npm('ENOSPC')), 'install_disk_full')
  assert.equal(installFailure(npm('EINTEGRITY')), 'install_corrupt')
  assert.equal(installFailure(npm('E404')), 'install_registry')
  assert.equal(installFailure(new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) })), 'install_network')
  assert.equal(installFailure(Object.assign(new Error('x'), { killed: true })), 'install_timeout')
  assert.equal(installFailure(new InstallError('install_proxy', 'x')), 'install_proxy')
  assert.equal(installFailure(npm('SOMETHING_NEW')), 'install_failed')
})

it('the install button gets the reason from the real installer', { skip: process.platform !== 'darwin' }, async t => {
  const d = await bootAcpDaemon(t)
  // Tests run offline and nothing is cached.
  const refused = await d.api('POST', '/api/runtimes/programs/install', { id: 'pi' })
  assert.equal(refused.status, 503)
  assert.equal(refused.body.code, 'install_offline')
})

it('Pi on a subscription is marked as unable to be the chief', async t => {
  const d = await bootAcpDaemon(t)
  const { programs } = (await d.api('GET', '/api/runtimes/programs')).body
  assert.equal(programs.find((p: { id: string }) => p.id === 'pi').canChief, false)
  assert.equal(programs.find((p: { id: string }) => p.id === 'codex').canChief, undefined)
})
