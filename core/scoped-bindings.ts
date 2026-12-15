/** The most recent active registration wins, including when owners release out of order. */
export class ScopedBindings<T> {
  private readonly entries = new Map<string, Map<symbol, T>>()

  register(key: string, value: T): () => void {
    const entries = this.entries.get(key) ?? new Map<symbol, T>()
    const token = Symbol()
    entries.set(token, value)
    this.entries.set(key, entries)
    return () => {
      if (entries.delete(token) && !entries.size) this.entries.delete(key)
    }
  }

  get(key: string): T | undefined {
    return Array.from(this.entries.get(key)?.values() ?? []).at(-1)
  }

  current(): Record<string, T> {
    return Object.fromEntries([...this.entries.keys()].map(key => [key, this.get(key)!]))
  }
}
