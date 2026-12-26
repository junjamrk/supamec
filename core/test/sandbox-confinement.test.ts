import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { createCodingTools } from '../../packs/coding/code-tools.ts'
import { bootAcpDaemon, script } from './acp-daemon-fixture.ts'
import { noSandbox } from './runner-limits.ts'

/** An owner's home folder with secrets in it, for this test only. */
function home(t: TestContext, secrets: readonly string[]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'confinement-')))
  const owner = join(root, 'home')
  for (const path of secrets) put(join(owner, path), 'HERON')
  const { HOME } = process.env
  process.env.HOME = owner
  t.after(() => { process.env.HOME = HOME; rmSync(root, { recursive: true, force: true }) })
  return { root, owner }
}

function put(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}

it('an agent program cannot read the owner\'s SSH keys or Core\'s database, vault, private brain and access token', { skip: noSandbox }, async t => {
  const secrets = ['.ssh/id_ed25519', '.mec/vault.enc.json', '.mec/vault.master.key', '.mec/api-token', '.mec/brains/private-brain/diary.md']
  const { owner } = home(t, secrets)
  const d = await bootAcpDaemon(t, {}, join(owner, '.mec'))
  const open = put(join(d.workspace, 'notes.md'), 'OSPREY')
  const closed = [...secrets, '.mec/super-agent.sqlite'].map(path => join(owner, path))
  await d.ask(script(...[open, ...closed].map(path => ({ op: 'read', path }) as const)))
  const seen = Object.fromEntries(d.log().filter(entry => entry.read).map(entry => [entry.read!, entry.text]))
  assert.deepEqual(seen, { [open]: 'OSPREY', ...Object.fromEntries(closed.map(path => [path, 'EPERM'])) })
})

it('an agent program does not inherit the keys in Core\'s environment', { skip: noSandbox }, async t => {
  const names = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'SSH_AUTH_SOCK', 'MEC_CORE_TOKEN', 'SOME_COMPANY_SETTING']
  for (const name of names) process.env[name] = 'HERON-' + name
  t.after(() => { for (const name of names) delete process.env[name] })
  const d = await bootAcpDaemon(t)
  await d.ask(script({ op: 'env' }))
  const { env } = d.log().find(entry => entry.env)!
  assert.ok(env!.PATH)
  assert.doesNotMatch(JSON.stringify(env), /HERON/u)
})

it('a command run for the agent reads and writes its workspace, not the secrets in it, the rest of the Mac or the network', { skip: noSandbox }, async t => {
  const secrets = ['.ssh/id_ed25519', '.aws/credentials', '.config/gh/hosts.yml', '.gnupg/secring.gpg', '.kube/config', '.docker/config.json',
    '.npmrc', '.netrc', '.git-credentials', '.zsh_history', 'Library/Keychains/login.keychain-db', 'Library/Cookies/Cookies.binarycookies',
    '.mec/super-agent.sqlite', '.mec/api-token', '.mec/brains/work-brain/work.md', 'code/.env', 'code/.env.local', 'code/vault.master.key',
    'code/private-brain/diary.md']
  // The widest workspace there can be: the whole home folder.
  const { root, owner } = home(t, secrets)
  const notes = put(join(owner, 'code/notes.md'), 'OSPREY')
  const elsewhere = put(join(root, 'elsewhere/notes.md'), 'HERON')
  let calls = 0
  const server = createServer((_req, res) => { calls += 1; res.end('HERON') })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())

  const tool = createCodingTools({ defaultWorkspaceRoot: owner, allowedWorkspaceRoots: [owner] }).find(entry => entry.name === 'run_in_sandbox')!
  const run = async (command: string, ...args: string[]) =>
    await tool.execute({ command, args }, { runId: 'r', owner: 'owner' } as never) as { exitCode: number; stdout: string }
  assert.equal((await run('cat', notes)).stdout, 'OSPREY')
  for (const path of [...secrets.map(name => join(owner, name)), elsewhere]) {
    const { exitCode, stdout } = await run('cat', path)
    assert.notEqual(exitCode, 0, path)
    assert.equal(stdout, '', path)
  }
  await run('touch', join(owner, 'code/new.md'))
  await run('touch', join(owner, '.ssh/authorized_keys'))
  await run('touch', join(root, 'elsewhere/new.md'))
  assert.deepEqual(['home/code/new.md', 'home/.ssh/authorized_keys', 'elsewhere/new.md'].map(path => existsSync(join(root, path))), [true, false, false])
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  assert.notEqual((await run('curl', '-s', '--max-time', '5', url)).exitCode, 0)
  assert.equal(calls, 0)
  assert.equal(await (await fetch(url)).text(), 'HERON', 'the server was there to be reached')
})
