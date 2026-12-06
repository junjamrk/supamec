import { execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

export type AsyncLocalEmbedder = (text: string) => Promise<Float32Array>

export interface AppleNlEmbedderProbe {
  available: boolean
  binaryPath: string
  dim: number
  zhDim: number
  enDim: number
  reason: string
}

export interface AppleNlEmbedderOptions {
  binaryPath?: string
  sourcePath?: string
  autoCompile?: boolean
  maxCacheEntries?: number
  requestTimeoutMs?: number
}

interface PendingEmbed {
  resolve: (vec: Float32Array) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

const DEFAULT_SOURCE_PATH = join(dirname(fileURLToPath(import.meta.url)), 'nl-embed.swift')

export function defaultNlEmbedBinaryPath(stateDir?: string): string {
  const root = stateDir ?? join(homedir(), '.aiu-spy', 'v2')
  return join(root, 'bin', 'nl-embed')
}

function needsCompile(sourcePath: string, binaryPath: string): boolean {
  if (!existsSync(binaryPath)) return true
  try {
    return statSync(sourcePath).mtimeMs > statSync(binaryPath).mtimeMs
  } catch {
    return true
  }
}

export function ensureNlEmbedBinary(options: {
  sourcePath?: string
  binaryPath?: string
  autoCompile?: boolean
} = {}): { ok: boolean, binaryPath: string, reason: string } {
  const sourcePath = options.sourcePath ?? DEFAULT_SOURCE_PATH
  const binaryPath = options.binaryPath ?? defaultNlEmbedBinaryPath()
  if (process.platform !== 'darwin') {
    return { ok: false, binaryPath, reason: 'non_macos' }
  }
  if (!existsSync(sourcePath)) {
    return { ok: false, binaryPath, reason: 'source_missing' }
  }
  if (!needsCompile(sourcePath, binaryPath)) {
    return { ok: true, binaryPath, reason: 'cached' }
  }
  if (options.autoCompile === false) {
    return { ok: false, binaryPath, reason: 'binary_missing' }
  }
  try {
    mkdirSync(dirname(binaryPath), { recursive: true, mode: 0o700 })
    execFileSync('/usr/bin/swiftc', ['-O', sourcePath, '-o', binaryPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    })
    return { ok: true, binaryPath, reason: 'compiled' }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return { ok: false, binaryPath, reason: `compile_failed:${msg.slice(0, 120)}` }
  }
}

export function probeAppleNlEmbedder(options: AppleNlEmbedderOptions = {}): AppleNlEmbedderProbe {
  const bin = ensureNlEmbedBinary(options)
  if (!bin.ok) {
    return {
      available: false,
      binaryPath: bin.binaryPath,
      dim: 0,
      zhDim: 0,
      enDim: 0,
      reason: bin.reason,
    }
  }
  try {
    const stdout = execFileSync(bin.binaryPath, ['--probe'], {
      encoding: 'utf8',
      timeout: 8_000,
      env: { ...process.env, AIU_NETWORK_DISABLED: '1', NO_PROXY: '*' },
    }).trim()
    const parsed = JSON.parse(stdout) as { ok?: boolean, dim?: number, zhDim?: number, enDim?: number }
    const dim = Number(parsed.dim ?? 0)
    const zhDim = Number(parsed.zhDim ?? 0)
    const enDim = Number(parsed.enDim ?? 0)
    if (parsed.ok === true && dim > 0) {
      return {
        available: true,
        binaryPath: bin.binaryPath,
        dim,
        zhDim,
        enDim,
        reason: 'ok',
      }
    }
    return {
      available: false,
      binaryPath: bin.binaryPath,
      dim: 0,
      zhDim,
      enDim,
      reason: 'nl_assets_unavailable',
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return {
      available: false,
      binaryPath: bin.binaryPath,
      dim: 0,
      zhDim: 0,
      enDim: 0,
      reason: `probe_failed:${msg.slice(0, 120)}`,
    }
  }
}

/**
 * Persistent warm macOS `NaturalLanguage.framework` sentence embedder.
 * Loads on-device `zh` (640-d) and `en` (512-d) neural models once in RAM over stdin/stdout JSONL.
 * Strictly offline (zero network calls) so it satisfies Loophole 6 even for L4 `private-brain/`.
 */
export class AppleNlEmbedder {
  readonly binaryPath: string
  readonly dim: number
  readonly zhDim: number
  readonly enDim: number
  private readonly maxCacheEntries: number
  private readonly requestTimeoutMs: number
  private readonly cache = new Map<string, Float32Array>()
  private readonly pending = new Map<string, PendingEmbed>()
  private child: ChildProcessByStdio<Writable, Readable, null> | null = null
  private stdoutBuf = ''
  private nextId = 1
  private closed = false

  constructor(probe: { binaryPath: string, dim: number, zhDim: number, enDim: number }, options: {
    maxCacheEntries?: number
    requestTimeoutMs?: number
  } = {}) {
    this.binaryPath = probe.binaryPath
    this.dim = probe.dim
    this.zhDim = probe.zhDim
    this.enDim = probe.enDim
    this.maxCacheEntries = Math.max(32, options.maxCacheEntries ?? 2048)
    this.requestTimeoutMs = Math.max(500, options.requestTimeoutMs ?? 8_000)
  }

  private rejectAllFor(child: ChildProcessByStdio<Writable, Readable, null>, reason: string): void {
    if (this.child === child) {
      this.child = null
      this.stdoutBuf = ''
    }
    for (const [id, req] of this.pending.entries()) {
      this.pending.delete(id)
      clearTimeout(req.timer)
      req.reject(new Error(reason))
    }
  }

  private resetWorker(child: ChildProcessByStdio<Writable, Readable, null>, reason: string): void {
    this.rejectAllFor(child, reason)
    try {
      child.kill('SIGTERM')
    } catch {
      // best-effort termination
    }
  }

  private ensureWorker(): ChildProcessByStdio<Writable, Readable, null> {
    if (this.closed) {
      throw new Error('AppleNlEmbedder is closed')
    }
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child
    }
    // Ignore stderr so CoreML/NaturalLanguage warnings can never fill the 64 KB OS pipe buffer and deadlock.
    const child = spawn(this.binaryPath, [], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, AIU_NETWORK_DISABLED: '1', NO_PROXY: '*' },
    })
    child.unref()
    this.stdoutBuf = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      this.stdoutBuf += chunk
      let idx = this.stdoutBuf.indexOf('\n')
      while (idx >= 0) {
        const line = this.stdoutBuf.slice(0, idx).trim()
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1)
        idx = this.stdoutBuf.indexOf('\n')
        if (!line) continue
        try {
          const parsed = JSON.parse(line) as { id?: string, ok?: boolean, vec?: number[] }
          const id = parsed.id
          if (!id) continue
          const req = this.pending.get(id)
          if (!req) continue
          this.pending.delete(id)
          clearTimeout(req.timer)
          if (parsed.ok && Array.isArray(parsed.vec) && parsed.vec.length > 0) {
            req.resolve(Float32Array.from(parsed.vec))
          } else {
            req.reject(new Error('Apple NLEmbedding returned empty vector'))
          }
        } catch {
          // ignore malformed stdout line
        }
      }
    })
    child.stdin.on('error', err => this.resetWorker(child, `nl-embed stdin error: ${err.message}`))
    child.on('error', err => this.rejectAllFor(child, `nl-embed worker error: ${err.message}`))
    child.on('exit', code => this.rejectAllFor(child, `nl-embed worker exited (${String(code)})`))
    this.child = child
    return child
  }

  private cacheKey(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex')
  }

  embed = async (rawText: string): Promise<Float32Array> => {
    const text = rawText.trim().slice(0, 2400)
    if (!text) return new Float32Array(this.dim)
    const key = this.cacheKey(text)
    const cached = this.cache.get(key)
    if (cached) return cached

    const child = this.ensureWorker()
    const id = String(this.nextId++)
    const vec = await new Promise<Float32Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.resetWorker(child, 'Apple NLEmbedding request timed out')
      }, this.requestTimeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      try {
        child.stdin.write(`${JSON.stringify({ id, text })}\n`)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.resetWorker(child, `nl-embed stdin write failed: ${msg}`)
      }
    })

    if (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    this.cache.set(key, vec)
    return vec
  }

  close(): void {
    this.closed = true
    for (const [id, req] of this.pending.entries()) {
      this.pending.delete(id)
      clearTimeout(req.timer)
      req.reject(new Error('AppleNlEmbedder closed'))
    }
    if (this.child) {
      try {
        this.child.stdin.end()
        this.child.kill('SIGTERM')
      } catch {
        // ignore
      }
      this.child = null
    }
  }
}

export function createAppleNlEmbedderIfAvailable(options: AppleNlEmbedderOptions = {}): {
  embedder: AppleNlEmbedder | null
  probe: AppleNlEmbedderProbe
} {
  const probe = probeAppleNlEmbedder(options)
  if (!probe.available) {
    return { embedder: null, probe }
  }
  return {
    embedder: new AppleNlEmbedder(probe, {
      maxCacheEntries: options.maxCacheEntries,
      requestTimeoutMs: options.requestTimeoutMs,
    }),
    probe,
  }
}
