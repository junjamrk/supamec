/** What one app's process may cost Core. An app that stays within them never notices; the host enforces all of them. */
export const APP_LIMITS = {
  /** Messages from the worker, of any kind. */
  messages: { burst: 400, perSecond: 100 },
  /** Messages over the limit before the process counts as out of control and is stopped. */
  floodedMessages: 2_000,
  callsInFlight: 32,
  topics: 64,
  /** Changes the app reports, each of which the chief may read. */
  inboxEvents: { burst: 60, perSecond: 0.1 },
  sourceItems: { burst: 500, perSecond: 1 },
  notices: { burst: 5, perSecond: 1 / 300 },
  heartbeatMs: 20_000,
  heartbeatTimeoutMs: 10_000,
  /** One miss can be the Mac waking up. */
  heartbeatMisses: 2,
} as const

/** Refills steadily and allows a burst. Uses a monotonic clock, so a changed system time neither blocks nor frees an app. */
export class RateLimit {
  private readonly burst: number
  private readonly perSecond: number
  private left: number
  private at = performance.now()

  constructor({ burst, perSecond }: { readonly burst: number; readonly perSecond: number }) {
    this.burst = burst
    this.perSecond = perSecond
    this.left = burst
  }

  take(): boolean {
    const now = performance.now()
    this.left = Math.min(this.burst, this.left + ((now - this.at) / 1_000) * this.perSecond)
    this.at = now
    if (this.left < 1) return false
    this.left -= 1
    return true
  }

  get full(): boolean {
    return this.left >= this.burst - 1
  }
}

/** The allowances of one app. They outlive its process, so restarting does not refill them. */
export class AppAllowance {
  readonly messages = new RateLimit(APP_LIMITS.messages)
  readonly inboxEvents = new RateLimit(APP_LIMITS.inboxEvents)
  readonly sourceItems = new RateLimit(APP_LIMITS.sourceItems)
  readonly notices = new RateLimit(APP_LIMITS.notices)
  callsInFlight = 0
  private dropped = 0

  /** `drop` ignores the message; `stop` means the process does not slow down and has to end. */
  admitMessage(): 'admit' | 'drop' | 'stop' {
    if (this.messages.take()) {
      if (this.messages.full) this.dropped = 0
      return 'admit'
    }
    this.dropped += 1
    if (this.dropped < APP_LIMITS.floodedMessages) return 'drop'
    this.dropped = 0
    return 'stop'
  }
}
