import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { createLiveSmtpMaildirServer } from '../live-smtp-maildir-server.mjs'

export const GITEA_BIN = '/private/tmp/supamec-p3-tools/gitea-1.24.7-darwin-10.12-arm64'
export const RADICALE_BIN = '/private/tmp/supamec-p3-radicale/bin/radicale'
export const GGUF_MODEL_PATH = '/tmp/supamec-rsi-qwen-3b.gguf'
export const GGUF_RUNTIME_DIR = '/tmp/supamec-rsi-runtime'

export function resolvePython312() {
  const candidates = [
    '/opt/homebrew/opt/python@3.12/bin/python3.12',
    '/private/tmp/supamec-p3-radicale/bin/python3.12',
    '/opt/homebrew/bin/python3.12',
    'python3.12',
    'python3',
  ]
  for (const bin of candidates) {
    if (bin.startsWith('/') && !existsSync(bin)) continue
    const probe = spawnSync(
      bin,
      ['-c', `import sys; sys.path.insert(0, '${GGUF_RUNTIME_DIR}'); import llama_cpp; print('ok')`],
      { encoding: 'utf8', timeout: 8000 },
    )
    if (probe.status === 0 && (probe.stdout ?? '').includes('ok')) {
      return bin
    }
  }
  throw new Error(`No Python interpreter capable of importing llama_cpp from ${GGUF_RUNTIME_DIR}`)
}

export async function allocateFreePort() {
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

export async function sha256File(filePath) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

export function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export async function waitForHttp(url, { timeoutMs = 30000, expectedStatuses = [200, 204, 207, 302, 303] } = {}) {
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

export async function terminateChild(proc, { graceMs = 2500 } = {}) {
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

export async function startGgufOpenAiServer(repoRoot) {
  if (!existsSync(GGUF_MODEL_PATH)) {
    throw new Error(`Missing local GGUF weights: ${GGUF_MODEL_PATH}`)
  }
  const pythonBin = resolvePython312()
  const scriptPath = resolve(repoRoot, 'scripts/live-gguf-openai-server.py')
  const proc = spawn(
    pythonBin,
    [
      scriptPath,
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--model',
      GGUF_MODEL_PATH,
      '--model-id',
      'qwen2.5-3b-instruct',
      '--runtime-dir',
      GGUF_RUNTIME_DIR,
      '--n-ctx',
      '16384',
    ],
    {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
    },
  )

  let stderrBuf = ''
  let exitInfo = null
  let stopping = false
  proc.stderr.on('data', (d) => {
    stderrBuf += d.toString('utf8')
    if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-8000)
  })
  proc.on('exit', (code, signal) => {
    exitInfo = { code, signal }
    if (!stopping) {
      console.error(`[live-9plus] GGUF server (pid=${proc.pid}) exited unexpectedly: code=${code} signal=${signal} stderr=${stderrBuf.slice(-600)}`)
    }
  })

  const rl = createInterface({ input: proc.stdout })
  const readyInfo = await Promise.race([
    (async () => {
      for await (const line of rl) {
        const trimmed = line.trim()
        if (trimmed.startsWith('{') && trimmed.includes('"listening"')) {
          return JSON.parse(trimmed)
        }
      }
      throw new Error(`GGUF server exited before ready: ${stderrBuf}`)
    })(),
    delay(45000).then(() => {
      throw new Error(`Timed out waiting for GGUF Metal server startup: ${stderrBuf}`)
    }),
  ])

  const origin = `http://127.0.0.1:${readyInfo.port}`
  await waitForHttp(`${origin}/health`, { expectedStatuses: [200] })
  const modelsRes = await fetch(`${origin}/v1/models`).then((r) => r.json())

  return {
    pid: proc.pid,
    port: readyInfo.port,
    origin,
    baseUrl: `${origin}/v1`,
    modelId: readyInfo.model,
    modelPath: readyInfo.modelPath,
    pythonBin,
    modelsList: modelsRes,
    async fetchStats() {
      if (exitInfo) {
        throw new Error(`GGUF server already exited (code=${exitInfo.code}, signal=${exitInfo.signal}): ${stderrBuf.slice(-600)}`)
      }
      const res = await fetch(`${origin}/stats`, { signal: AbortSignal.timeout(5000) })
      return res.json()
    },
    async chatCompletion(payload) {
      if (exitInfo) {
        throw new Error(`GGUF server already exited (code=${exitInfo.code}, signal=${exitInfo.signal}): ${stderrBuf.slice(-600)}`)
      }
      const res = await fetch(`${origin}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'qwen2.5-3b-instruct', ...payload }),
        signal: AbortSignal.timeout(60000),
      })
      if (!res.ok) {
        throw new Error(`GGUF chatCompletion HTTP ${res.status}: ${await res.text()}`)
      }
      return res.json()
    },
    async stop() {
      stopping = true
      rl.close()
      await terminateChild(proc)
    },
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

export async function startGiteaServer(runDir, binary = GITEA_BIN) {
  if (!existsSync(binary)) {
    throw new Error(`Missing Gitea binary: ${binary}`)
  }
  const port = await allocateFreePort()
  const giteaDir = join(runDir, 'gitea')
  const workPath = join(giteaDir, 'work')
  const customPath = join(giteaDir, 'custom')
  const dataPath = join(giteaDir, 'data')
  const reposPath = join(giteaDir, 'repos')
  const logPath = join(giteaDir, 'log')
  for (const d of [workPath, customPath, dataPath, reposPath, logPath]) {
    mkdirSync(d, { recursive: true })
  }

  const secretKey = randomBytes(24).toString('hex')
  const origin = `http://127.0.0.1:${port}`
  const appIniPath = join(giteaDir, 'app.ini')
  writeFileSync(
    appIniPath,
    [
      'APP_NAME = SupaMec Live Forge',
      'RUN_MODE = prod',
      `WORK_PATH = ${workPath}`,
      '',
      '[server]',
      'PROTOCOL = http',
      'HTTP_ADDR = 127.0.0.1',
      `HTTP_PORT = ${port}`,
      `ROOT_URL = ${origin}/`,
      'DISABLE_SSH = true',
      'START_SSH_SERVER = false',
      'LFS_START_SERVER = false',
      'OFFLINE_MODE = true',
      '',
      '[database]',
      'DB_TYPE = sqlite3',
      `PATH = ${join(dataPath, 'gitea.db')}`,
      '',
      '[repository]',
      `ROOT = ${reposPath}`,
      'DEFAULT_BRANCH = main',
      '',
      '[security]',
      'INSTALL_LOCK = true',
      `SECRET_KEY = ${secretKey}`,
      'PASSWORD_HASH_ALGO = pbkdf2',
      '',
      '[service]',
      'REGISTER_EMAIL_CONFIRM = false',
      'ENABLE_NOTIFY_MAIL = false',
      'DISABLE_REGISTRATION = false',
      'REQUIRE_SIGNIN_VIEW = false',
      '',
      '[log]',
      'MODE = console',
      'LEVEL = Error',
      `ROOT_PATH = ${logPath}`,
      '',
    ].join('\n'),
    'utf8',
  )

  const giteaEnv = {
    ...process.env,
    GITEA_WORK_DIR: workPath,
    GITEA_CUSTOM: customPath,
    HOME: giteaDir,
  }

  const runAdmin = (args) => {
    const res = spawnSync(binary, ['--config', appIniPath, '--work-path', workPath, '--custom-path', customPath, ...args], {
      cwd: giteaDir,
      env: giteaEnv,
      encoding: 'utf8',
      timeout: 30000,
    })
    if (res.status !== 0) {
      throw new Error(`Gitea CLI (${args.join(' ')}) failed (${res.status}): ${res.stderr}\n${res.stdout}`)
    }
    return res.stdout
  }

  runAdmin(['migrate'])
  const ownerPass = 'SupaMecOwnerPass!2026'
  const reviewerPass = 'SupaMecReviewPass!2026'
  runAdmin([
    'admin',
    'user',
    'create',
    '--username',
    'owner',
    '--password',
    ownerPass,
    '--email',
    'owner@supamec.local',
    '--admin',
    '--must-change-password=false',
  ])
  runAdmin([
    'admin',
    'user',
    'create',
    '--username',
    'reviewer',
    '--password',
    reviewerPass,
    '--email',
    'reviewer@supamec.local',
    '--must-change-password=false',
  ])

  const proc = spawn(
    binary,
    ['web', '--config', appIniPath, '--work-path', workPath, '--custom-path', customPath],
    {
      cwd: giteaDir,
      env: giteaEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )

  await waitForHttp(`${origin}/api/v1/version`, { expectedStatuses: [200] })
  const versionObj = await fetch(`${origin}/api/v1/version`).then((r) => r.json())

  async function mintToken(username, password, tokenName) {
    const basic = Buffer.from(`${username}:${password}`, 'utf8').toString('base64')
    const res = await fetch(`${origin}/api/v1/users/${username}/tokens`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: tokenName,
        scopes: ['all'],
      }),
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) {
      throw new Error(`Failed to mint Gitea token for ${username}: HTTP ${res.status} ${await res.text()}`)
    }
    const data = await res.json()
    return String(data.sha1)
  }

  const ownerToken = await mintToken('owner', ownerPass, 'live-9plus-owner')
  const reviewerToken = await mintToken('reviewer', reviewerPass, 'live-9plus-reviewer')

  async function api(path, { method = 'GET', body, auth = 'owner' } = {}) {
    const token = auth === 'reviewer' ? reviewerToken : ownerToken
    const maxAttempts = method === 'POST' && path.endsWith('/merge') ? 12 : 1
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const res = await fetch(`${origin}/api/v1${path}`, {
        method,
        headers: {
          Authorization: `token ${token}`,
          'Content-Type': 'application/json',
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15000),
      })
      const text = await res.text()
      if (!res.ok) {
        if (attempt < maxAttempts && res.status === 405 && /try again later/iu.test(text)) {
          await delay(Math.min(800, 150 * attempt))
          continue
        }
        throw new Error(`Gitea API ${method} ${path} failed (${res.status}): ${text}`)
      }
      try {
        return text ? JSON.parse(text) : null
      } catch {
        return text
      }
    }
    return null
  }

  return {
    pid: proc.pid,
    port,
    origin,
    version: versionObj?.version ?? '1.24.7',
    ownerUser: 'owner',
    reviewerUser: 'reviewer',
    ownerToken,
    reviewerToken,
    ownerAuthHeader: `token ${ownerToken}`,
    reviewerAuthHeader: `token ${reviewerToken}`,
    gitAuthOrigin(user = 'owner') {
      const tok = user === 'reviewer' ? reviewerToken : ownerToken
      return `http://${user}:${tok}@127.0.0.1:${port}`
    },
    api,
    async stop() {
      await terminateChild(proc)
    },
  }
}

export async function startSmtpServer(runDir) {
  const maildirPath = join(runDir, 'maildir')
  const smtp = createLiveSmtpMaildirServer({
    host: '127.0.0.1',
    port: 0,
    maildirPath,
    mirrorToCur: false,
  })
  await smtp.start()
  return smtp
}

export function writeProviderAndDaemonConfig({
  stateDir,
  dbPath,
  brainsDir,
  workspaceDir,
  ggufBaseUrl,
  owner = 'owner',
  apiPort = 0,
  enabledPacks = ['personal-ops', 'coding', 'research'],
  allowedDomains = ['api.partner-live.example'],
}) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 })
  const providersPath = join(stateDir, 'providers.json')
  writeFileSync(
    providersPath,
    JSON.stringify(
      {
        activeProviderId: 'local-gguf',
        activeModel: 'qwen2.5-3b-instruct',
        customProviders: [
          {
            id: 'local-gguf',
            kind: 'openai-compatible',
            enabled: true,
            baseUrl: ggufBaseUrl,
            wireApi: 'chat',
            apiKey: 'local-metal-gguf-token',
            defaultModel: 'qwen2.5-3b-instruct',
            models: ['qwen2.5-3b-instruct'],
            firstParty: true,
          },
        ],
      },
      null,
      2,
    ),
    { encoding: 'utf8', mode: 0o600 },
  )

  const configPath = join(stateDir, 'config.json')
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        profile: 'full',
        owner,
        tenant: 'local',
        stateDir,
        dbPath,
        apiPort,
        observeOnly: false,
        packs: {
          enabled: enabledPacks,
        },
        egress: {
          allowedDomains,
          tlsMitm: 'credentials_only',
        },
        gateway: {
          baseUrl: ggufBaseUrl,
          triageModel: 'qwen2.5-3b-instruct',
          chiefModel: 'qwen2.5-3b-instruct',
          wireApi: 'chat',
          firstParty: true,
        },
        knowledge: {
          brainsDir,
          allowedRoots: [workspaceDir],
          dreamIntervalMs: 0,
        },
        proactivity: {
          macosNotifications: false,
          frontAppPoll: false,
          briefingEnabled: false,
        },
        runtime: {
          workspaceDir,
          watchWorkspace: true,
          watchAgentSpecs: true,
        },
      },
      null,
      2,
    ),
    { encoding: 'utf8', mode: 0o600 },
  )
  return { configPath, providersPath }
}

export async function spawnLiveCoreDaemonProcess({
  repoRoot,
  stateDir,
  dbPath,
  brainsDir,
  workspaceDir,
  ggufBaseUrl,
  smtpPort,
  maildirPath,
  owner = 'owner',
  token = 'live-9plus-owner-token-0001',
}) {
  const port = await allocateFreePort()
  const { configPath } = writeProviderAndDaemonConfig({
    stateDir,
    dbPath,
    brainsDir,
    workspaceDir,
    ggufBaseUrl,
    owner,
    apiPort: port,
  })
  writeFileSync(join(stateDir, 'api-token'), token, { encoding: 'utf8', mode: 0o600 })

  const child = spawn(
    process.execPath,
    [
      resolve(repoRoot, 'core/main.ts'),
      '--config',
      configPath,
      '--state-dir',
      stateDir,
      '--db',
      dbPath,
      '--port',
      String(port),
      '--live',
    ],
    {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOME: stateDir,
        MEC_CORE_TOKEN: token,
        SUPAMEC_SMTP_HOST: '127.0.0.1',
        SUPAMEC_SMTP_PORT: String(smtpPort),
        SUPAMEC_SMTP_FROM: 'chief@supamec.local',
        SUPAMEC_SMTP_MAILDIR: maildirPath,
      },
    },
  )

  let stderrBuf = ''
  child.stderr.on('data', (d) => {
    stderrBuf += d.toString('utf8')
    if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-8000)
  })

  const rl = createInterface({ input: child.stdout })
  const ready = await Promise.race([
    (async () => {
      for await (const line of rl) {
        const trimmed = line.trim()
        if (trimmed.startsWith('{') && trimmed.includes('"listening"')) {
          return JSON.parse(trimmed)
        }
      }
      throw new Error(`Core daemon exited before listening: ${stderrBuf}`)
    })(),
    delay(25000).then(() => {
      throw new Error(`Timed out waiting for Core daemon child process: ${stderrBuf}`)
    }),
  ])

  await waitForHttp(`${ready.url}/api/health`, { expectedStatuses: [200] })

  return {
    pid: child.pid,
    port,
    baseUrl: ready.url,
    token,
    readyPayload: ready,
    child,
    async sigkill() {
      rl.close()
      if (child.exitCode === null && child.signalCode === null) {
        const waitExit = new Promise((res) => child.once('exit', (code, sig) => res({ code, sig })))
        process.kill(child.pid, 'SIGKILL')
        return waitExit
      }
      return { code: child.exitCode, sig: child.signalCode }
    },
    async stop() {
      rl.close()
      await terminateChild(child)
    },
  }
}
