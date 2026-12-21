import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// Never put the search term in a process argument, nor inspect unrelated processes.
export function leakCheck(values) {
  const patterns = values.flatMap(value => [Buffer.from(value), Buffer.from(Buffer.from(value).toString('base64'))])
  const clean = input => {
    const bytes = Buffer.from(input)
    assert(!patterns.some(value => bytes.includes(value)), 'Detected an exposed fixture credential')
  }
  function files(dir) {
    let count = 0
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      clean(entry.name)
      if (entry.isDirectory()) count += files(path)
      if (entry.isFile()) { clean(readFileSync(path)); count++ }
    }
    return count
  }
  function ps(pid = process.pid) {
    const found = spawnSync('/usr/bin/pgrep', ['-P', String(pid)], { encoding: 'utf8' })
    const pids = [pid, ...found.stdout.trim().split('\n').filter(s => /^\d+$/.test(s))]
    const snapshot = spawnSync('/bin/ps', ['-ww', '-p', pids.join(','), '-o', 'command='])
    assert.equal(snapshot.status, 0)
    clean(snapshot.stdout)
  }
  return { files, ps, clean }
}
