import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as pause } from 'node:timers/promises'

export async function until(test, label, timeoutMs = 9000) {
  const end = Date.now() + timeoutMs
  do {
    const value = await test()
    if (value) return value
    await pause(40)
  } while (Date.now() < end)
  throw Error('Timed out waiting for ' + label)
}

// options.stderr: keep the demo's stderr for the check (stderr() in its context) instead of passing it through.
export async function withDemo(args, execute, options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'session-check-')))
  const child = spawn(process.execPath, [join(import.meta.dirname, 'demo.mjs'), ...args], {
    cwd: root, env: { HOME: root, TMPDIR: root, PATH: '', MEC_NETWORK_DISABLED: '1' },
    stdio: ['pipe', 'pipe', options.stderr ? 'pipe' : 'inherit'],
  })
  let errors = ''
  child.stderr?.setEncoding('utf8').on('data', chunk => { errors += chunk })
  const closed = once(child, 'close')
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const abort = new AbortController()
  const stop = () => child.kill('SIGTERM')
  const signals = ['SIGINT', 'SIGHUP', 'SIGTERM']
  for (const signal of signals) process.on(signal, stop)
  const timeout = setTimeout(() => { abort.abort(); stop() }, 180_000)
  let env
  const next = async () => {
    const { value, done } = await output.next()
    assert(!done, 'Demo exited early')
    return JSON.parse(value)
  }
  const address = async () => {
    const current = await next()
    for (const url of [current.core, current.web]) assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/)
    assert.equal(dirname(dirname(current.stateDir)), root)
    assert.equal(realpathSync(current.stateDir), current.stateDir)
    assert.equal(dirname(current.workspace), dirname(current.stateDir))
    if (env) assert.equal(current.stateDir, env.stateDir)
    env = current
  }
  async function command(value) {
    assert((args.includes('--reading-lab') && args.includes('--mixed-reading') && value === 'calibrate') ||
      (args.includes('--reading-lab') && args.some(arg => arg.startsWith('--hold-reading=')) && value === 'release-reading') ||
      (args.includes('--reading-lab') && args.includes('--archive') && ['archive-probe','release-history'].includes(value)) ||
      (args.includes('--reading-lab') && args.includes('--programs') && /^programs (missing|logout|ready|new)$/.test(value)) ||
      (args.includes('--reading-lab') && /^traffic [A-Za-z0-9_-]+$/.test(value)) || ['dm', 'group', 'work-dm', 'work-group', 'hold-write', 'release-write', 'restart', 'receipts', 'fail-retire', 'audience-small', 'audience-large', 'audience-shared',
      'audience-partial', 'audience-unverified', 'silent', 'quiet', 'multiline', 'promise', 'suggest', 'next-hour',
      'inject', 'agree', 'share', 'media', 'judge-log', 'break-downgrade', 'heal-downgrade', 'triage-group',
      'waiting-dm', 'waiting-plan', 'waiting-group',
      'transfer', 'edit', 'follow-up', 'look', 'resend', 'triage-first-party', 'hold-recovery', 'release-recovery', 'break-claim-dm', 'heal-claim'].includes(value) ||
      /^test-alert (?:batch|muted|masked) [a-z.0-9-]+:person:[a-z0-9_-]{43}$/i.test(value))
    child.stdin.write(value + '\n')
    assert.equal((await next()).received, value)
    if (value === 'restart') await address()
  }
  async function api(path, method = 'GET', body, status = 200) {
    assert(!path.includes('://') && !path.startsWith('/'))
    const response = await fetch(env.web + '/core/api/' + path, {
      method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
    })
    const value = await response.text()
    assert.equal(response.status, status, method + ' ' + path + ' ' + response.status + ' ' + value.slice(0, 140))
    return value ? JSON.parse(value) : undefined
  }
  const rows = (sql, ...bindings) => {
    const db = new DatabaseSync(join(env.stateDir, 'super-agent.sqlite'), { readOnly: true, timeout: 2000 })
    try { return db.prepare(sql).all(...bindings) } finally { db.close() }
  }
  try {
    await address()
    return await execute({ command, api, rows, root, get core() { return env.core }, get web() { return env.web },
      ...(args.includes('--reading-lab') && { get provider() { return env.provider }, pid: child.pid }),
      stateDir: env.stateDir, workspace: env.workspace, stderr: () => errors })
  } finally {
    clearTimeout(timeout)
    for (const signal of signals) process.off(signal, stop)
    stop()
    const hardStop = setTimeout(() => child.kill('SIGKILL'), 12000)
    const [code] = await closed
    clearTimeout(hardStop)
    assert.equal(code, 0, 'Demo must exit cleanly')
  }
}
