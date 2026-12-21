// Adapted from Cindy packages/maker-scheduler/src/routine-event-admission.ts (17b5d3c3).
// Copyright 2026 XD Inc. Licensed under Apache-2.0.
// Changed to return a quota refusal without throwing away the remaining dispatch results.
const ROUTINE_EVENT_LIMITS = {
  windowMs: 60_000,
  perSource: 60,
  global: 240,
  pendingPerSource: 8,
  pendingGlobal: 32,
} as const

export class RoutineEventAdmission {
  private readonly windows = new Map<string, { start: number; count: number }>()
  private global = { start: 0, count: 0 }
  private readonly pending = new Map<string, number>()
  private totalPending = 0

  acquire(sourceId: string, now: number): (() => void) | null {
    const limits = ROUTINE_EVENT_LIMITS
    const expired = (start: number) => now < start || now - start >= limits.windowMs
    for (const [id, window] of this.windows)
      if (expired(window.start)) this.windows.delete(id)
    if (expired(this.global.start)) this.global = { start: now, count: 0 }
    const window = this.windows.get(sourceId) ?? { start: now, count: 0 }
    if (window.count >= limits.perSource || this.global.count >= limits.global)
      return null
    const pending = this.pending.get(sourceId) ?? 0
    if (pending >= limits.pendingPerSource || this.totalPending >= limits.pendingGlobal)
      return null
    window.count += 1
    this.global.count += 1
    this.windows.set(sourceId, window)
    this.pending.set(sourceId, pending + 1)
    this.totalPending += 1
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (this.pending.get(sourceId) ?? 1) - 1
      if (remaining) this.pending.set(sourceId, remaining)
      else this.pending.delete(sourceId)
      this.totalPending -= 1
    }
  }
}
