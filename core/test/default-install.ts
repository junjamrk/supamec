import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { exportAppBundle } from '../extensions/app-distribution.ts'

type InstalledCore = Awaited<ReturnType<typeof defaultInstall>>
type Reply = { status: number; body: any }

/**
 * Starts `core/main.ts` the way an owner's install runs: a fresh HOME, state in `~/.mec`, no overrides.
 * `prepare` may put files into that HOME before Core reads it.
 */
export async function defaultInstall(t: TestContext, prepare: (state: string) => void = () => {}, args: readonly string[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'default-install-'))
  const home = join(root, 'home'), state = join(home, '.mec')
  mkdirSync(state, { recursive: true, mode: 0o700 })
  prepare(state)
  const core = spawn(process.execPath, ['core/main.ts', '--port', '0', ...args], {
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
    state, url,
    /** Ends it as a power cut would. */
    crash: async () => { core.kill('SIGKILL'); await exited },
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

/** Signs a one-page app and installs it over the same routes the market uses. */
export async function installApp(t: TestContext, core: InstalledCore, id: string, manifest: object, files: Record<string, string> = {}) {
  const receipt = await tryInstallApp(t, core, id, manifest, files)
  assert.equal(receipt.status, 201, JSON.stringify(receipt.body))
}

/**
 * Runs an action that needs no approval. About one random installation id in 300 reads as a card number, and then Core
 * asks for every action of that app; the owner says yes here, so that a test does not depend on the id.
 */
export async function runAppAction(core: InstalledCore, app: string, actionId: string, args: object): Promise<Reply> {
  const path = `/api/apps/v2/${app}/actions/`
  const first = await core.post(path + 'invoke', { actionId, args })
  return first.body.outcome === 'pending_owner_approval' ? core.post(path + first.body.actionLogId + '/decision', { decision: 'approve' }) : first
}

export const newSigningKey = () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

export async function tryInstallApp(
  t: TestContext, core: InstalledCore, id: string, manifest: object, files: Record<string, string> = {}, key = newSigningKey(), approval: object = {},
): Promise<Reply> {
  const dir = mkdtempSync(join(tmpdir(), 'signed-app-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const content: Record<string, string> = {
    'app.json': JSON.stringify({
      protocol: 'supamec.app.v2', id, name: id, version: '1.0.0', author: 'Test', description: 'Test app.',
      provenance: 'owner_authored', zeroNpmInstall: true, sources: [], actions: [],
      tabs: [{ id: 'main', title: 'Main', entryPath: 'ui/index.html', default: true }], ...manifest,
    }),
    'ui/index.html': `<!doctype html><html><head></head><body>${id}</body></html>`, ...files,
  }
  for (const [path, text] of Object.entries(content)) {
    mkdirSync(dirname(join(dir, 'app', path)), { recursive: true })
    writeFileSync(join(dir, 'app', path), text)
  }
  const outputPath = join(dir, id + '.supamecpkg')
  exportAppBundle({ appDir: join(dir, 'app'), privateKeyPemOrPath: key, outputPath })
  const bundleBase64 = readFileSync(outputPath).toString('base64')
  const { snapshotSha256 } = (await core.post('/api/apps/registry/inspect', { bundleBase64 })).body
  return core.post('/api/apps/registry/install', { bundleBase64, approvedDigest: snapshotSha256, ...approval })
}
