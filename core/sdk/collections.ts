export { immutableSet } from './immutable-set.ts'

export function immutableMap<K, V>(entries: Iterable<readonly [K, V]>): ReadonlyMap<K, V> {
  const map = new Map(entries)
  const view: ReadonlyMap<K, V> = {
    size: map.size,
    get: key => map.get(key),
    has: key => map.has(key),
    keys: () => map.keys(),
    values: () => map.values(),
    entries: () => map.entries(),
    [Symbol.iterator]: () => map.entries(),
    forEach(callback, thisArg) {
      map.forEach((value, key) => callback.call(thisArg, value, key, view))
    },
  }
  return Object.freeze(view)
}
