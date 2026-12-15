export type LifecycleCleanupFn = () => Promise<void> | void

export interface LifecycleEntry {
  readonly label: string
  readonly dispose: LifecycleCleanupFn
}

/**
 * Deterministic LIFO lifecycle stack for Engine bootstrap & shutdown.
 * Guarantees every registered cleanup runs in reverse registration order even if an intermediate cleanup throws.
 */
export class LifecycleRegistry {
  private readonly stack: LifecycleEntry[] = []
  private disposed = false

  get size(): number {
    return this.stack.length
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  defer(label: string, dispose: LifecycleCleanupFn | null | undefined): () => void {
    if (!dispose) return () => {}
    const entry: LifecycleEntry = { label, dispose }
    this.stack.push(entry)
    return () => {
      const idx = this.stack.indexOf(entry)
      if (idx >= 0) this.stack.splice(idx, 1)
    }
  }

  deferInterval(label: string, handle: ReturnType<typeof setInterval> | undefined): void {
    if (!handle) return
    this.defer(label, () => {
      clearInterval(handle)
    })
  }

  async disposeAll(onError?: (label: string, error: unknown) => void): Promise<void> {
    if (this.disposed && this.stack.length === 0) return
    this.disposed = true
    const entries = this.stack.splice(0, this.stack.length).reverse()
    let firstError: unknown
    for (const entry of entries) {
      try {
        await entry.dispose()
      } catch (err) {
        onError?.(entry.label, err)
        if (firstError === undefined) firstError = err
      }
    }
    if (firstError !== undefined) {
      throw firstError
    }
  }
}
