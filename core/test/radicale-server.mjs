// An isolated Radicale calendar server for shared-matter.test.ts with MEC_TEST_RADICALE=1.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const RADICALE_BIN = '/private/tmp/supamec-p3-radicale/bin/radicale'

async function allocateFreePort() {
  for (;;) {
    const port = await new Promise((resolvePromise, rejectPromise) => {
      const srv = net.createServer()
      srv.once('error', rejectPromise)
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address()
        const p = addr && typeof addr === 'object' ? addr.port : 0
        srv.close(() => resolvePromise(p))
      })
    })
    if (port > 0 && port !== 8787 && port !== 8318) {
      return port
    }
  }
}

async function waitForHttp(url, { timeoutMs = 30000, expectedStatuses = [200, 204, 207, 302, 303] } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastErr = 'timeout'
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(2500) })
      if (expectedStatuses.includes(res.status)) return res.status
      lastErr = `HTTP ${res.status}`
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err)
    }
    await delay(150)
  }
  throw new Error(`Timed out waiting for ${url}: ${lastErr}`)
}

async function terminateChild(proc, { graceMs = 2500 } = {}) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
  try {
    proc.kill('SIGTERM')
  } catch {
    return
  }
  const exited = await Promise.race([
    new Promise((res) => proc.once('exit', () => res(true))),
    delay(graceMs).then(() => false),
  ])
  if (!exited && proc.exitCode === null && proc.signalCode === null) {
    try {
      proc.kill('SIGKILL')
    } catch {
      // already gone
    }
    await Promise.race([
      new Promise((res) => proc.once('exit', () => res(true))),
      delay(1000),
    ])
  }
}

export async function startRadicaleServer(runDir) {
  if (!existsSync(RADICALE_BIN)) {
    throw new Error(`Missing Radicale binary: ${RADICALE_BIN}`)
  }
  const port = await allocateFreePort()
  const radicaleDir = join(runDir, 'radicale')
  const storageDir = join(radicaleDir, 'collections')
  mkdirSync(storageDir, { recursive: true })
  const cfgPath = join(radicaleDir, 'radicale.cfg')
  writeFileSync(
    cfgPath,
    [
      '[server]',
      `hosts = 127.0.0.1:${port}`,
      '[auth]',
      'type = none',
      '[storage]',
      `filesystem_folder = ${storageDir}`,
      '[logging]',
      'level = warning',
      '',
    ].join('\n'),
    'utf8',
  )

  const proc = spawn(RADICALE_BIN, ['--config', cfgPath], {
    cwd: radicaleDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const origin = `http://127.0.0.1:${port}`
  await waitForHttp(`${origin}/.web/`, { expectedStatuses: [200, 301, 302, 303] })

  const account = 'liveowner'
  const principalUrl = `${origin}/${account}/`
  const principalMkRes = await fetch(principalUrl, {
    method: 'MKCOL',
    signal: AbortSignal.timeout(8000),
  })
  if (![200, 201, 405].includes(principalMkRes.status)) {
    await terminateChild(proc)
    throw new Error(`Radicale principal MKCOL failed with HTTP ${principalMkRes.status}: ${await principalMkRes.text()}`)
  }

  const collectionUrl = `${origin}/${account}/calendar/`
  const mkcolBody = [
    '<?xml version="1.0" encoding="UTF-8" ?>',
    '<D:mkcol xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">',
    '  <D:set>',
    '    <D:prop>',
    '      <D:resourcetype><D:collection/><C:calendar/></D:resourcetype>',
    '      <D:displayname>SupaMec Live 9Plus Calendar</D:displayname>',
    '    </D:prop>',
    '  </D:set>',
    '</D:mkcol>',
  ].join('\n')

  const mkRes = await fetch(collectionUrl, {
    method: 'MKCOL',
    headers: { 'Content-Type': 'application/xml; charset=utf-8' },
    body: mkcolBody,
    signal: AbortSignal.timeout(8000),
  })
  if (![200, 201].includes(mkRes.status)) {
    await terminateChild(proc)
    throw new Error(`Radicale MKCOL failed with HTTP ${mkRes.status}: ${await mkRes.text()}`)
  }

  return {
    pid: proc.pid,
    port,
    origin,
    account,
    collectionUrl,
    storageDir,
    async propfindCount() {
      const res = await fetch(collectionUrl, {
        method: 'PROPFIND',
        headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
        body: '<?xml version="1.0" encoding="utf-8" ?><D:propfind xmlns:D="DAV:"><D:prop><D:getetag/></D:prop></D:propfind>',
        signal: AbortSignal.timeout(8000),
      })
      const xml = await res.text()
      const matches = xml.match(/\.ics<\/(?:D:|d:)?href>/giu) ?? []
      return { status: res.status, icsCount: matches.length, rawXml: xml }
    },
    async stop() {
      await terminateChild(proc)
    },
  }
}
