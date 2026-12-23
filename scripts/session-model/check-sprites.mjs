import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const dir = mkdtempSync(join(tmpdir(), 'live-motion-'))
const output = join(dir, 'frame.bmp')
function checkMotion() {
  for (const series of process.argv.slice(2)) {
    const boxes = JSON.parse(readFileSync(join(series, 'boxes.json'), 'utf8'))
    const hashes = new Set()
    const center = boxes.at(-1)
    for (const [i, box] of boxes.entries()) {
      if (Math.abs(box.w - center.w) > 0.1 || box.y !== center.y) continue
      execFileSync('sips', ['-s', 'format', 'bmp', join(series, i + '.jpg'), '--out', output])
      const bmp = readFileSync(output)
      assert.equal(bmp.readUInt16LE(28), 24)
      const width = bmp.readInt32LE(18)
      const start = bmp.readUInt32LE(10)
      const digest = createHash('sha256')
      for (let y = box.y - 9; y <= box.y + 9; y++) {
        const offset = start + (y * width + box.x - 9) * 3
        digest.update(bmp.subarray(offset, offset + 19 * 3))
      }
      hashes.add(digest.digest('hex'))
    }
    console.log(JSON.stringify({ series, center, hashes: [...hashes] }))
    assert(hashes.size >= 3, 'Fewer than three distinct frames inside a stationary icon')
  }
}

try {
  checkMotion()
} finally {
  rmSync(dir, { recursive: true })
}
