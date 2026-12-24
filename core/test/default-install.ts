import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

type Reply = { status: number; body: any }

/**
 * Starts `core/main.ts` the way an owner's install runs: a fresh HOME, state in `~/.mec`, no overrides.
 * `prepare` may put files into that HOME before Core reads it.
 */
export async function defaultInstall(t: TestContext, prepare: (state: string) => void = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'default-install-'))
  const home = join(root, 'home'), state = join(home, '.mec')
  mkdirSync(state, { recursive: true, mode: 0o700 })
  prepare(state)
  const core = spawn(process.execPath, ['core/main.ts', '--port', '0'], {
    cwd: resolve(import.meta.dirname, '../..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { HOME: home, TMPDIR: root, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', MEC_NETWORK_DISABLED: '1' },
  })
  const exited = new Promise(done => core.once('exit', done))
  t.after(async () => {
    core.kill()
    await Promise.race([exited, sleep(5_000, undefined, { ref: false }).then(() => core.kill('SIGKILL'))])
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  let output = '', errors = ''
  core.stdout.on('data', chunk => { output += chunk })
  core.stderr.on('data', chunk => { errors += chunk })
  const url = await until(() => core.exitCode === null
    ? output.includes('"listening"') && /http:\/\/127\.0\.0\.1:\d+/.exec(output)?.[0]
    : assert.fail('Core exited: ' + errors), 'Core to listen', 60_000)
  const token = readFileSync(join(state, 'api-token'), 'utf8').trim()
  async function call(method: string, path: string, body?: unknown): Promise<Reply> {
    const res = await fetch(url + path, {
      method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    return { status: res.status, body: await res.json() }
  }
  return {
    state,
    get: (path: string) => call('GET', path),
    post: (path: string, body: unknown) => call('POST', path, body),
    patch: (path: string, body: unknown) => call('PATCH', path, body),
  }
}

export async function until<T>(read: () => T | Promise<T>, what: string, ms = 20_000): Promise<Exclude<T, false | null | undefined | ''>> {
  const end = Date.now() + ms
  for (;;) {
    const value = await read()
    if (value) return value as Exclude<T, false | null | undefined | ''>
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what)
    await sleep(100)
  }
}
