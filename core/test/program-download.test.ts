import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { fetchAcpRegistryCatalog, installAcpRegistryAgent } from '../runtime/programs.ts'
import { noLoopback } from './runner-limits.ts'

it('an agent program from the public registry is installed only when the download is the published one', async t => {
  if (await noLoopback(t)) return
  const dir = mkdtempSync(join(tmpdir(), 'program-download-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'my-agent'), '#!/bin/sh\necho "my-agent 1.2.3"\n', { mode: 0o700 })
  execFileSync('/usr/bin/tar', ['-czf', join(dir, 'a.tar.gz'), '-C', dir, 'my-agent'])
  const archive = readFileSync(join(dir, 'a.tar.gz'))
  const published = createHash('sha256').update(archive).digest('hex')
  const platform = `${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}`
  let entry: { sha256?: string; cmd: string } = { sha256: published, cmd: 'my-agent' }
  const server = createServer((req, res) => {
    if (req.url !== '/registry.json') { res.end(archive); return }
    res.end(JSON.stringify({ version: '1.0', agents: [{ id: 'my-agent', name: 'My agent', version: '1.2.3',
      distribution: { binary: { [platform]: { archive: `${url}/a.tar.gz`, args: [], ...entry } } } }] }))
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const state = join(dir, 'state')
  mkdirSync(state, { mode: 0o700 })
  const install = async (next: typeof entry) => {
    entry = next
    const { agents } = await fetchAcpRegistryCatalog({ registryUrl: url + '/registry.json' })
    if (!agents[0]) throw new Error('not offered')
    return installAcpRegistryAgent(state, agents[0])
  }
  await assert.rejects(install({ cmd: 'my-agent' }), 'no digest was published')
  await assert.rejects(install({ cmd: 'my-agent', sha256: '0'.repeat(64) }), 'the file is not the published one')
  await assert.rejects(install({ cmd: '../../../../my-agent', sha256: published }), 'the program is outside the download')
  const registry = join(state, 'programs/registry')
  assert.deepEqual(existsSync(registry) ? readdirSync(registry) : [], [], 'nothing is left behind')
  const { command } = await install({ cmd: 'my-agent', sha256: published })
  assert.match(execFileSync(command, { encoding: 'utf8' }), /my-agent 1\.2\.3/u)
})
