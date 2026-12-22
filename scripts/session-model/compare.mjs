import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

// node scripts/session-model/compare.mjs <base-dir> <after-dir>
// One line per image: name, differing pixels, and the differing box (minX minY maxX maxY).
const [base, after] = process.argv.slice(2)
const temp = mkdtempSync(join(tmpdir(), 'pixel-diff-'))
function pixels(path) {
  const file = join(temp, 'image.bmp')
  execFileSync('sips', ['-s', 'format', 'bmp', path, '--out', file], { stdio: 'ignore' })
  const bmp = readFileSync(file)
  const width = bmp.readInt32LE(18)
  assert(bmp.readInt32LE(22) < 0, 'expected a top-down bitmap')
  assert.equal(bmp.readUInt16LE(28), 24)
  assert.equal(width * 3 % 4, 0)
  return { width, height: -bmp.readInt32LE(22), data: bmp.subarray(bmp.readUInt32LE(10)) }
}
function compareImages() {
  const files = dir => readdirSync(dir).filter(name => /\.(jpg|png)$/.test(name)).sort()
  const expected = files(base)
  assert(expected.length > 0)
  assert.deepEqual(files(after), expected)
  for (const name of expected) {
    const left = join(base, name)
    const right = join(after, name)
    let count = 0, minX = Infinity, minY = Infinity, maxX = 0, maxY = 0
    if (!readFileSync(left).equals(readFileSync(right))) {
      const a = pixels(left), b = pixels(right)
      assert.deepEqual([b.width, b.height], [a.width, a.height], name + ': size differs')
      for (let i = 0; i < a.data.length; i += 3) {
        if (a.data.readUIntLE(i, 3) === b.data.readUIntLE(i, 3)) continue
        const x = i / 3 % a.width, y = Math.floor(i / (a.width * 3))
        minX = Math.min(minX, x)
        minY = Math.min(minY, y)
        maxX = Math.max(maxX, x)
        maxY = Math.max(maxY, y)
        count++
      }
    }
    process.stdout.write([name, count, ...(count ? [minX, minY, maxX, maxY] : [])].join('\t') + '\n')
    if (count) process.exitCode = 1
  }
}

try {
  compareImages()
} finally {
  rmSync(temp, { recursive: true })
}
