import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

export type StreamDeliveryMode = 'stream' | 'fallback_polling' | 'stopped'

export interface NdjsonSpawnLike {
  stdout: NodeJS.ReadableStream | null
  stderr: NodeJS.ReadableStream | null
  kill(signal?: NodeJS.Signals | number): boolean
  on(event: 'exit' | 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  on(event: 'error', listener: (err: Error) => void): this
}

export interface NdjsonEventStreamOptions<TEvent> {
  command: string; args: readonly string[]; env?: NodeJS.ProcessEnv
  readyMarker?: string | RegExp; readyTimeoutMs?: number; heartbeatTimeoutMs?: number
  fallbackTransitionMs?: number; pollBaseDelayMs?: number; pollMaxDelayMs?: number
  initialCursor?: string | null
  spawnFn?: (command: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => NdjsonSpawnLike
  parseLine: (line: string) => { event: TEvent; cursorValue?: string } | null
  onEvents: (events: readonly TEvent[], mode: 'stream' | 'fallback_polling' | 'local_trigger') => void | Promise<void>
  backfillFromWatermark: (cursorValue: string | null) => Promise<{ events: readonly TEvent[]; nextCursor?: string | null }>
  onModeChange?: (mode: StreamDeliveryMode, reason: string) => void
}

export class NdjsonEventStreamSource<TEvent> {
  private readonly opts: NdjsonEventStreamOptions<TEvent>
  private readonly spawnFn: NonNullable<NdjsonEventStreamOptions<TEvent>['spawnFn']>
  private readonly fallbackMs: number; private readonly heartbeatMs: number; private readonly readyTimeoutMs: number
  private readonly pollBaseMs: number; private readonly pollMaxMs: number
  private child: NdjsonSpawnLike | null = null
  private mode: StreamDeliveryMode = 'stopped'
  private cursorValue: string | null; private ready = false; private stopped = false
  private stdoutBuf = ''; private stderrBuf = ''; private pollAttempts = 0
  private stdoutDecoder = new StringDecoder('utf8')
  private stderrDecoder = new StringDecoder('utf8')
  private timers: Record<'heartbeat' | 'ready' | 'fallback' | 'poll', ReturnType<typeof setTimeout> | null> = { heartbeat: null, ready: null, fallback: null, poll: null }

  constructor(opts: NdjsonEventStreamOptions<TEvent>) {
    this.opts = opts
    this.cursorValue = opts.initialCursor ?? null
    this.fallbackMs = Math.min(500, Math.max(0, Math.floor(opts.fallbackTransitionMs ?? 150)))
    this.heartbeatMs = Math.max(200, Math.floor(opts.heartbeatTimeoutMs ?? 30_000))
    const defaultReady = Math.max(50, 450 - this.fallbackMs)
    this.readyTimeoutMs = Math.min(500, Math.max(50, Math.floor(opts.readyTimeoutMs ?? defaultReady)))
    this.pollBaseMs = Math.max(50, Math.floor(opts.pollBaseDelayMs ?? 5_000))
    this.pollMaxMs = Math.max(this.pollBaseMs, Math.floor(opts.pollMaxDelayMs ?? 60_000))
    this.spawnFn = opts.spawnFn ?? ((cmd, args, o) => spawn(cmd, [...args], { stdio: ['ignore', 'pipe', 'pipe'], env: o.env }) as ChildProcess)
  }

  getMode(): StreamDeliveryMode { return this.mode }
  getCursorValue(): string | null { return this.cursorValue }
  isReady(): boolean { return this.ready }

  async triggerLocalSignal(event: TEvent, cursorValue?: string): Promise<void> {
    if (this.stopped) return
    if (cursorValue) this.cursorValue = cursorValue
    await this.opts.onEvents([event], 'local_trigger')
  }

  private setTimer(key: keyof typeof this.timers, delayMs: number, fn: () => void): void {
    this.clearTimer(key)
    const h = setTimeout(() => { this.timers[key] = null; fn() }, delayMs)
    h.unref?.()
    this.timers[key] = h
  }

  private clearTimer(key: keyof typeof this.timers): void {
    const h = this.timers[key]
    if (h) clearTimeout(h)
    this.timers[key] = null
  }

  start(): void {
    if (this.mode !== 'stopped' && !this.stopped) return
    this.stopped = false
    this.ready = !this.opts.readyMarker
    this.stdoutBuf = ''; this.stderrBuf = ''
    this.stdoutDecoder = new StringDecoder('utf8')
    this.stderrDecoder = new StringDecoder('utf8')
    this.mode = 'stream'
    this.opts.onModeChange?.('stream', 'starting')
    try { this.child = this.spawnFn(this.opts.command, this.opts.args, { env: this.opts.env }) }
    catch (err) { this.scheduleFallback(`spawn_error:${err instanceof Error ? err.message : String(err)}`); return }
    this.armHeartbeat()
    if (this.opts.readyMarker) this.setTimer('ready', this.readyTimeoutMs, () => { if (!this.ready && !this.stopped) this.scheduleFallback('ready_marker_timeout') })
    this.child.stdout?.on('data', (chunk: Buffer | string) => this.consumeStdout(chunk, false))
    this.child.stdout?.on('end', () => this.consumeStdout('', true))
    this.child.stderr?.on('data', (chunk: Buffer | string) => this.consumeStderr(chunk))
    this.child.on('error', (err) => this.scheduleFallback(`child_error:${err.message}`))
    this.child.on('exit', (code) => {
      this.consumeStdout('', true)
      if (!this.stopped && this.mode === 'stream') this.scheduleFallback(`stream_exit:${code ?? 'null'}`)
    })
  }

  private consumeStderr(chunk: Buffer | string): void {
    this.stderrBuf += typeof chunk === 'string' ? chunk : this.stderrDecoder.write(chunk)
    this.armHeartbeat()
    const marker = this.opts.readyMarker
    if (!this.ready && marker && (typeof marker === 'string' ? this.stderrBuf.includes(marker) : marker.test(this.stderrBuf))) {
      this.ready = true
      this.clearTimer('ready')
      this.stderrBuf = ''
    }
  }

  private consumeStdout(chunk: Buffer | string, flushTail: boolean): void {
    if (flushTail) {
      this.stdoutBuf += this.stdoutDecoder.end()
    } else {
      this.stdoutBuf += typeof chunk === 'string' ? chunk : this.stdoutDecoder.write(chunk)
      this.armHeartbeat()
    }
    const lines = this.stdoutBuf.split(/\r?\n/u)
    this.stdoutBuf = flushTail ? '' : (lines.pop() ?? '')
    const batch: TEvent[] = []
    for (const raw of lines) {
      const parsed = raw.trim() ? this.opts.parseLine(raw.trim()) : null
      if (!parsed) continue
      if (parsed.cursorValue) this.cursorValue = parsed.cursorValue
      batch.push(parsed.event)
    }
    if (batch.length > 0) void this.opts.onEvents(batch, 'stream')
  }

  private armHeartbeat(): void {
    if (this.stopped || this.mode !== 'stream') return
    this.setTimer('heartbeat', this.heartbeatMs, () => { if (!this.stopped && this.mode === 'stream') this.scheduleFallback('heartbeat_timeout') })
  }

  private scheduleFallback(reason: string): void {
    if (this.stopped || this.mode === 'fallback_polling' || this.timers.fallback) return
    this.clearTimer('heartbeat')
    this.clearTimer('ready')
    this.tryKillChild()
    const enterFallback = () => {
      if (this.stopped) return
      this.mode = 'fallback_polling'
      this.pollAttempts = 0
      this.opts.onModeChange?.('fallback_polling', reason)
      void this.runBackfillTick()
    }
    if (this.fallbackMs === 0) enterFallback()
    else this.setTimer('fallback', this.fallbackMs, enterFallback)
  }

  private async runBackfillTick(): Promise<void> {
    if (this.stopped || this.mode !== 'fallback_polling') return
    try {
      const res = await this.opts.backfillFromWatermark(this.cursorValue)
      if (res.nextCursor) this.cursorValue = res.nextCursor
      if (res.events.length > 0) await this.opts.onEvents(res.events, 'fallback_polling')
      this.pollAttempts = 0
    } catch { this.pollAttempts += 1 }
    if (!this.stopped && this.mode === 'fallback_polling') {
      const delay = Math.min(this.pollMaxMs, this.pollBaseMs * Math.pow(2, Math.min(6, this.pollAttempts)))
      this.setTimer('poll', delay, () => { void this.runBackfillTick() })
    }
  }

  private tryKillChild(): void {
    if (!this.child) return
    try { this.child.kill() } catch { /* ignore */ }
    this.child = null
  }

  stop(): void {
    this.stopped = true
    this.mode = 'stopped'
    this.clearTimer('heartbeat')
    this.clearTimer('ready')
    this.clearTimer('fallback')
    this.clearTimer('poll')
    this.tryKillChild()
    this.opts.onModeChange?.('stopped', 'stopped')
  }
}
