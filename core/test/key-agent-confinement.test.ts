import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { KeyAgent } from '../model/connection-types.ts'
import type { RuntimeStartInput } from '../runtime/adapter.ts'
import { KeyInjectedAgentAdapter } from '../runtime/key-agent-adapter.ts'
import { configureNativeKeyAgent } from '../runtime/programs/key.ts'
import { script, type StubStep } from './acp-daemon-fixture.ts'

const skip = process.platform !== 'darwin' && 'Core confines these agents with Seatbelt'
const key = { baseUrl: 'https://api.example.com/v1', secret: 'sk-test-secret' }

function folder(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'key-confine-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const name of ['workspace', 'elsewhere']) mkdirSync(join(root, name))
  return root
}

/** Runs one turn of a key-injected agent through the adapter's own launch path. */
async function run(t: TestContext, root: string, input: Partial<RuntimeStartInput>, ...steps: StubStep[]) {
  const adapter = new KeyInjectedAgentAdapter({
    id: 'acp:provider:p1',
    resolveTarget: () => ({ provider: { id: 'p1', wireApi: 'chat', defaultModel: 'some-chat', ...key }, secret: key.secret }),
    resolveExecutable: () => ({
      agent: 'pi', acpCommand: process.execPath, acpArgs: [fileURLToPath(new URL('./acp-stub-agent.mjs', import.meta.url))],
      executableEnvKey: 'PI_ACP_PI_COMMAND', cliCommand: process.execPath, searchPath: '/usr/bin:/bin',
    }),
  })
  const handle = await adapter.start({
    sessionId: 's1', runId: 'r1', cwd: join(root, 'workspace'), prompt: script(...steps), sandboxTier: 'seatbelt_ro', ...input,
  })
  t.after(() => adapter.dispose(handle))
  for await (const event of adapter.events(handle)) if (event.type === 'completed' || event.type === 'error') break
}

const targets = (root: string) => ({
  workspace: join(root, 'workspace', 'a.txt'), elsewhere: join(root, 'elsewhere', 'b.txt'),
  home: join(homedir(), `supamec-confinement-${process.pid}.txt`),
})
const attempts = (root: string) => Object.values(targets(root)).map(path => ({ op: 'write', path }) as const)

it('a read-only agent with a pasted key cannot write anywhere', { skip }, async t => {
  const root = folder(t)
  const { workspace, elsewhere, home } = targets(root)
  t.after(() => rmSync(home, { force: true }))
  await run(t, root, { workspacePermission: 'read_only' }, ...attempts(root))
  for (const path of [workspace, elsewhere, home]) assert.equal(existsSync(path), false, path)
})

it('a writer with a pasted key writes in its workspace and nowhere else', { skip }, async t => {
  const root = folder(t)
  const { workspace, elsewhere, home } = targets(root)
  t.after(() => rmSync(home, { force: true }))
  await run(t, root, { workspacePermission: 'accept_edits' }, ...attempts(root))
  assert.equal(existsSync(workspace), true)
  for (const path of [elsewhere, home]) assert.equal(existsSync(path), false, path)
})

it('a writer given a worktree writes there and not in the checkout it came from', { skip }, async t => {
  const root = folder(t)
  const worktreePath = join(root, 'worktree')
  mkdirSync(worktreePath)
  await run(t, root, { workspacePermission: 'accept_edits', worktreePath },
    { op: 'write', path: join(worktreePath, 'c.txt') }, { op: 'write', path: targets(root).workspace })
  assert.equal(existsSync(join(worktreePath, 'c.txt')), true)
  assert.equal(existsSync(targets(root).workspace), false)
})

it('each agent is set up to keep the key from its commands and to reach Core tools', t => {
  const mcpServers = [{ type: 'http', name: 'mec-core', url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'Authorization', value: 'Bearer tok-1' }] }]
  const configure = (agent: KeyAgent, wireApi: 'chat' | 'responses' | 'anthropic') => {
    const dir = mkdtempSync(join(tmpdir(), 'key-config-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const config = configureNativeKeyAgent(dir, agent, { ...key, wireApi }, 'some-model', '/usr/bin:/bin', { baseEnv: {}, confined: true, readOnly: true, mcpServers })
    return { ...config, file: (name: string) => readFileSync(join(dir, name), 'utf8') }
  }
  const pi = configure('pi', 'chat')
  // pi-acp drops the MCP servers a client passes, and lists models as provider/model.
  const server = JSON.parse(pi.file('mcp.json')).mcpServers['mec-core']
  assert.equal(server.url, 'http://127.0.0.1:1/mcp')
  assert.equal(server.exposure, 'direct')
  assert.doesNotMatch(pi.file('mcp.json') + pi.file('models.json') + pi.file('settings.json'), /tok-1|sk-test-secret/u)
  assert.equal(pi.modelPrefix, 'supamec/')

  const codex = configure('codex', 'responses')
  assert.equal(codex.mode, 'external-sandbox')
  assert.match(codex.file('config.toml'), /\[shell_environment_policy\]\nexclude = \["SUPAMEC_\*", "MEC_\*"\]/u)

  const claude = configure('claude-code', 'anthropic')
  assert.equal(claude.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1')
  assert.equal(claude.env.ENABLE_TOOL_SEARCH, 'false')
})
