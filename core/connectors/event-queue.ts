export interface EventQueue<T> extends AsyncIterable<T> {
  push(item: T): void
  fail(error: unknown): void
}

/** Bridges callback-style provider events to a pull iterator. Overflow fails the stream so
 * history-resuming sources repair the window instead of silently dropping events. */
export function createEventQueue<T>(signal: AbortSignal, limit = 1024): EventQueue<T> {
  const items: T[] = []
  let failure: { error: unknown } | undefined
  let wake: (() => void) | undefined
  const notify = () => { const resume = wake; wake = undefined; resume?.() }
  signal.addEventListener('abort', notify, { once: true })
  return {
    push(item) {
      if (failure || signal.aborted) return
      if (items.length >= limit) failure = { error: new Error('Event queue overflow') }
      else items.push(item)
      notify()
    },
    fail(error) {
      failure ??= { error }
      notify()
    },
    async *[Symbol.asyncIterator]() {
      try {
        while (!signal.aborted) {
          const next = items.shift()
          if (next !== undefined) { yield next; continue }
          if (failure) throw failure.error
          await new Promise<void>(resolve => { wake = resolve })
        }
      } finally {
        signal.removeEventListener('abort', notify)
      }
    },
  }
}
