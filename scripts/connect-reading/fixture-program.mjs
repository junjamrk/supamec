// Disposable executable wrappers for the demo. They never discover or invoke an installed CLI.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { accuracyOf, chatReply, meter } from './fixture-model.mjs'

const adapters = { claude: 'claude-agent-acp', codex: 'codex-acp' }
const cliNames = ['claude', 'codex', 'opencode']

export function installPrograms(bin, {
  accuracy = 1, signedIn = true, adapter = true, report = true, quota, programs = cliNames, checkPath = false,
} = {}) {
  accuracyOf(accuracy)
  assert(programs.every(name => cliNames.includes(name)))
  const dir = resolve(bin)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const root = realpathSync(dir)
  assert(root.startsWith(realpathSync(tmpdir()) + '/') || root.startsWith('/private/tmp/'))
  assert(!lstatSync(dir).isSymbolicLink())
  const paths = Object.fromEntries([...cliNames, ...Object.values(adapters)].map(name => [name, join(dir, name)]))
  const prefix = '#!' + process.execPath + '\n// connect-reading demo executable\n'
  const config = { accuracy, signedIn, report, quota, ...(checkPath && { searchPath: root }) }
  function update(name, install) {
    const path = paths[name]
    const exists = existsSync(path)
    if (exists) {
      assert(lstatSync(path).isFile() && readFileSync(path, 'utf8').startsWith(prefix), 'Not a fixture program')
    }
    if (!install) {
      if (exists) unlinkSync(path)
      return
    }
    const args = JSON.stringify([name, config])
    const code = prefix + 'import(' + JSON.stringify(import.meta.url) + ').then(m => m.runFixtureProgram(...' +
      args + ')).catch(() => { process.stderr.write("Rejected fixture command\\n"); process.exitCode = 2 })\n'
    const temp = path + '.' + randomUUID()
    writeFileSync(temp, code, { flag: 'wx', mode: 0o700 })
    renameSync(temp, path)
  }
  function refresh() {
    for (const name of programs) update(name, true)
  }
  function setAdapter(value) {
    for (const name of programs) {
      if (adapters[name]) update(adapters[name], value)
    }
  }
  refresh()
  setAdapter(adapter)
  return {
    paths, claude: paths.claude, codex: paths.codex, opencode: paths.opencode,
    claudeAdapter: paths[adapters.claude], codexAdapter: paths[adapters.codex],
    setAdapter,
    setAccuracy(value) { config.accuracy = accuracyOf(value); refresh() },
    setSignedIn(value) { config.signedIn = value; refresh() },
  }
}

export async function runFixtureProgram(name, { accuracy, signedIn, report, quota, searchPath }) {
  const args = process.argv.slice(2)
  const write = value => process.stdout.write(JSON.stringify(value) + '\n')
  if (args.length === 1 && args[0] === '--version') {
    process.stdout.write(name + ' 2.5.0\n')
    return
  }
  if (name === 'claude' && args.join(' ') === 'auth status') {
    write({ loggedIn: signedIn })
    if (!signedIn) process.exitCode = 1
    return
  }
  if (name === 'codex' && args.join(' ') === 'login status') {
    process.stderr.write(signedIn ? 'Logged in\n' : 'Not logged in\n')
    if (!signedIn) process.exitCode = 1
    return
  }
  if ((Object.values(adapters).includes(name) && !args.length) || (name === 'opencode' && args.join(' ') === 'acp')) {
    assert.equal(process.cwd(), process.env.DEMO_WORKSPACE)
    await import('../session-model/agent.mjs')
    return
  }
  assert(signedIn)
  if (searchPath) assert.equal(process.env.PATH, searchPath)
  if (name === 'claude') assert(args.includes('-p') || args.includes('--print'))
  else assert(name === 'codex' && args[0] === 'exec')
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const prompt = JSON.parse(Buffer.concat(chunks).toString())
  const response = chatReply(prompt, accuracy)
  const { input, output, cached } = meter(prompt, response)
  if (name === 'claude') {
    write({
      type: 'result', subtype: 'success', is_error: false, structured_output: response, result: JSON.stringify(response),
      ...(report && { usage: { input_tokens: input, output_tokens: output } }),
    })
  } else {
    write({ type: 'turn.started' })
    if (quota) write({ method: 'account/rateLimits/updated', params: {rateLimits: quota} })
    write({ type: 'item.completed', item: { type: 'agent_message', id: 'response', text: JSON.stringify(response) } })
    write({ type: 'turn.completed', ...(report && { usage: {
      input_tokens: input, cached_input_tokens: cached, output_tokens: output,
    } }) })
  }
}
