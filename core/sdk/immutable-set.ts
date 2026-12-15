/** Read-only views of constant lookup tables. Callbacks receive the view, never the backing table. */
export function immutableSet<T>(values: Iterable<T>): ReadonlySet<T> {
  const set = new Set(values)
  const view: ReadonlySet<T> = {
    size: set.size,
    has: value => set.has(value),
    keys: () => set.keys(),
    values: () => set.values(),
    entries: () => set.entries(),
    [Symbol.iterator]: () => set.values(),
    forEach(callback, thisArg) {
      set.forEach(value => callback.call(thisArg, value, value, view))
    },
  }
  return Object.freeze(view)
}
