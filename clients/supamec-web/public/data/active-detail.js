// Only the visible selection owns a request. Older responses cannot replace a newer selection.
export function activeDetail(read, onSettled, { keepPrevious = false, refreshWhile } = {}) {
  let current
  let timer
  return {
    clear() { clearTimeout(timer); current = undefined },
    open(row, revision = row.updatedAt) {
      const record = row.owner === undefined ? undefined : JSON.stringify(row)
      const same = current?.id === row.id && current.record === record
      if (same && current.revision === revision && current.event === row.eventRevision) return current
      const entry = { id: row.id, record, revision, event: row.eventRevision, loading: true }
      if (keepPrevious && same) entry.value = current.value
      clearTimeout(timer)
      current = entry
      async function load() {
        try {
          const value = await read(row)
          if (entry === current) entry.value = value
        } catch (error) {
          if (entry === current) entry.error = error
        }
        entry.loading = false
        if (entry === current) onSettled(entry.id)
        if (entry === current && !entry.error && refreshWhile?.(entry.value)) timer = setTimeout(load, 3000)
      }
      void load()
      return entry
    },
  }
}
