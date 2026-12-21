const ignored = new Set(['node_modules', '__pycache__', 'dist', 'target', 'coverage', 'vendor'])
const tooMany = 2000
const maxBytes = 8 * 1024 * 1024
const ignoredPath = path => path.split('/').some(p => p.startsWith('.') || ignored.has(p))

async function* walk(entry) {
  const path = entry.fullPath.replace(/^\/+/, '')
  if (ignoredPath(path)) {
    yield { path, skip: 'unsafe_path' }
  } else if (entry.isDirectory) {
    const reader = entry.createReader()
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
      if (!batch.length) return
      for (const child of batch) yield* walk(child)
    }
  } else if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject))
    yield { file, path }
  }
}

async function* enumerate(items) {
  let count = 0
  for (const item of items) {
    const group = item.entry ? walk(item.entry) : [item]
    for await (const value of group) {
      if (++count > tooMany) throw Error('too_many')
      yield value
    }
  }
}

export function droppedItems(data) {
  // Retain entries synchronously. Browsers invalidate DataTransfer after drop.
  const files = [...data.items].filter(item => item.kind === 'file').map(item => {
    const entry = item.webkitGetAsEntry?.()
    if (entry) return { entry }
    const file = item.getAsFile()
    return { file, path: file?.name }
  })
  if (files.length) return files
  if (data.files?.length) return [...data.files].map(f => ({ file: f, path: f.webkitRelativePath || f.name }))
  const url = data.getData('text/uri-list').split(/\r?\n/).find(line => line && !line.startsWith('#'))
  return url ? [{ url, path: url }] : []
}

function encoded(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(Error('unavailable'))
    reader.readAsDataURL(file)
  })
}

export async function uploadFiles(items, send, active, progress) {
  const report = { completed: 0, chunks: 0, skipped: [] }
  try {
    for await (const { file, url, path, skip } of enumerate(items)) {
      if (!active()) break
      progress(report, path)
      try {
        if (skip) throw Error(skip)
        if (!file && !url) throw Error('unavailable')
        if (file && ignoredPath(path)) throw Error('unsafe_path')
        if (file && file.size > maxBytes) throw Error('too_large')
        if (file && !file.size) throw Error('empty')
        const source = url ? { kind: 'url', url }
          : { kind: 'file', path, mediaType: file.type, data: await encoded(file) }
        if (!active()) break
        const { page } = await send(source)
        report.completed++
        report.chunks += page.parts
      } catch (error) {
        report.skipped.push({ path, reason: error.message })
      }
    }
  } catch (error) {
    report.skipped.push({ path: '', reason: error.message })
  }
  return report
}
