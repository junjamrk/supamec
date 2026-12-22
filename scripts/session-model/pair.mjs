// Side-by-side evidence for a pixel comparison: prototype | product | differing pixels in red.
// node scripts/session-model/pair.mjs <base-dir> <after-dir> <out-dir> [name ...] [--crop] [--margin=24] [--box=x0,y0,x1,y1]
// Names default to every .jpg in <base-dir>. --crop trims each image to the differing box plus margin.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const flags = args.filter(a => a.startsWith('--'))
const [base, after, out, ...names] = args.filter(a => !a.startsWith('--'))
const crop = flags.includes('--crop')
const margin = Number(flags.find(f => f.startsWith('--margin='))?.split('=')[1] ?? 24)
// --box=x0,y0,x1,y1 shows a fixed region instead of the differing box.
const fixedBox = flags.find(f => f.startsWith('--box='))?.slice(6).split(',').map(Number)
const temp = mkdtempSync(join(tmpdir(), 'pair-'))
mkdirSync(out, { recursive: true })

function decode(path) {
  const file = join(temp, 'in.bmp')
  execFileSync('sips', ['-s', 'format', 'bmp', path, '--out', file], { stdio: 'ignore' })
  const bmp = readFileSync(file)
  const width = bmp.readInt32LE(18)
  const rawHeight = bmp.readInt32LE(22)
  if (bmp.readUInt16LE(28) !== 24) throw Error(path + ': expected 24-bit BMP')
  const height = Math.abs(rawHeight)
  const stride = Math.ceil(width * 3 / 4) * 4
  const data = bmp.subarray(bmp.readUInt32LE(10))
  const rgb = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) {
    const row = rawHeight < 0 ? y : height - 1 - y
    data.copy(rgb, y * width * 3, row * stride, row * stride + width * 3)
  }
  return { width, height, rgb }
}

function encode(path, { width, height, rgb }) {
  const stride = Math.ceil(width * 3 / 4) * 4
  const bmp = Buffer.alloc(54 + stride * height)
  bmp.write('BM', 0)
  bmp.writeUInt32LE(bmp.length, 2)
  bmp.writeUInt32LE(54, 10)
  bmp.writeUInt32LE(40, 14)
  bmp.writeInt32LE(width, 18)
  bmp.writeInt32LE(-height, 22)
  bmp.writeUInt16LE(1, 26)
  bmp.writeUInt16LE(24, 28)
  bmp.writeUInt32LE(stride * height, 34)
  for (let y = 0; y < height; y++) rgb.copy(bmp, 54 + y * stride, y * width * 3, (y + 1) * width * 3)
  const file = join(temp, 'out.bmp')
  writeFileSync(file, bmp)
  execFileSync('sips', ['-s', 'format', 'png', file, '--out', path], { stdio: 'ignore' })
}

const images = readdirSync(base).filter(n => /\.(jpg|png)$/.test(n)).sort()
const list = names.length ? names.map(n => images.find(i => i === n || i.replace(/\.(jpg|png)$/, '') === n) ?? n) : images
function writeComparisons() {
  for (const name of list) {
    const a = decode(join(base, name))
    const b = decode(join(after, name))
    if (a.width !== b.width || a.height !== b.height) throw Error(name + ': size differs')
    const { width, height } = a
    let minX = width, minY = height, maxX = -1, maxY = -1
    const mask = Buffer.alloc(width * height * 3)
    for (let i = 0, p = 0; p < width * height; p++, i += 3) {
      const same = a.rgb[i] === b.rgb[i] && a.rgb[i + 1] === b.rgb[i + 1] && a.rgb[i + 2] === b.rgb[i + 2]
      const grey = Math.round((a.rgb[i] + a.rgb[i + 1] + a.rgb[i + 2]) / 3 * 0.35 + 165)
      // BMP stores blue, green, red.
      if (same) mask.fill(grey, i, i + 3)
      else {
        mask[i] = 30; mask[i + 1] = 30; mask[i + 2] = 230
        const x = p % width, y = Math.floor(p / width)
        minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y)
      }
    }
    if (maxX < 0) { process.stdout.write(name + '\t0\n'); continue }
    const box = fixedBox ? fixedBox : crop
      ? [Math.max(0, minX - margin), Math.max(0, minY - margin), Math.min(width - 1, maxX + margin), Math.min(height - 1, maxY + margin)]
      : [0, 0, width - 1, height - 1]
    const w = box[2] - box[0] + 1, h = box[3] - box[1] + 1, gap = 8
    const panels = [a.rgb, b.rgb, mask]
    const total = { width: w * 3 + gap * 2, height: h, rgb: Buffer.alloc((w * 3 + gap * 2) * h * 3, 255) }
    for (let y = 0; y < h; y++) {
      panels.forEach((src, k) => {
        const from = ((box[1] + y) * width + box[0]) * 3
        src.copy(total.rgb, (y * total.width + k * (w + gap)) * 3, from, from + w * 3)
      })
    }
    const file = join(out, name.replace(/\.(jpg|png)$/, '.png'))
    encode(file, total)
    process.stdout.write([name, minX, minY, maxX, maxY, file].join('\t') + '\n')
  }
}

try {
  writeComparisons()
} finally {
  rmSync(temp, { recursive: true })
}
