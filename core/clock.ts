export interface Clock {
  now(): Date
  schedule(delayMs: number, task: () => void | Promise<void>): () => void
}

export class SystemClock implements Clock {
  private lastMs = 0
  /** Monotonic wall-clock clamp so NTP backward jumps do not fail monotonic queue assertions. */
  now(): Date {
    const raw = Date.now()
    if (raw > this.lastMs) this.lastMs = raw
    return new Date(this.lastMs)
  }
  schedule(delayMs: number, task: () => void | Promise<void>) {
    const timer = setTimeout(task, delayMs)
    return () => clearTimeout(timer)
  }
}

export class VirtualClock implements Clock {
  private time: number
  private sequence = 0
  private timers = new Map<number, { at: number, task: () => void | Promise<void> }>()

  constructor(start: Date | string | number = 0) {
    this.time = new Date(start).getTime()
    if (!Number.isFinite(this.time)) throw new RangeError('Invalid initial time')
  }
  now(): Date { return new Date(this.time) }
  schedule(delayMs: number, task: () => void | Promise<void>) {
    if (!Number.isFinite(delayMs) || delayMs < 0) throw new RangeError('Invalid delay')
    const id = ++this.sequence
    this.timers.set(id, { at: this.time + delayMs, task })
    return () => { this.timers.delete(id) }
  }
  async advanceBy(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError('Invalid advance')
    const end = this.time + ms
    for (;;) {
      let next: [number, { at: number, task: () => void | Promise<void> }] | undefined
      for (const entry of this.timers) {
        if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry
      }
      if (!next) break
      this.timers.delete(next[0])
      this.time = next[1].at
      await next[1].task()
    }
    this.time = end
  }
}

/** IANA zone of the machine Core runs on; the default whenever config names none. */
export function hostTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

/** A time as the owner reads it: `2026-12-25 00:53 +08:00 (Asia/Shanghai)`. */
export function localTimestamp(ms: number, timeZone = hostTimeZone()): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZoneName: 'longOffset',
  }).formatToParts(ms).map(part => [part.type, part.value]))
  const offset = parts.timeZoneName!.replace('GMT', '') || '+00:00'
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${offset} (${timeZone})`
}
