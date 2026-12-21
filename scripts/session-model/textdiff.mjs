// Visible-text differences per page between two capture folders (pages.json from capture.mjs): lines only in the
// prototype ("-") and only in the product ("+"), in page order. Layout-only differences do not show here.
// node scripts/session-model/textdiff.mjs <prototype-dir> <product-dir>
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const [base, after] = process.argv.slice(2)
const read = dir => new Map(JSON.parse(readFileSync(join(dir, 'pages.json'), 'utf8')).map(p => [p.name, p]))
const a = read(base), b = read(after)
const lines = page => [page.title ?? '', ...(page.body ?? '').split('\n')].map(l => l.trim()).filter(Boolean)
for (const [name, left] of a) {
  const right = b.get(name)
  if (!right) { console.log('=== ' + name + ' (missing in product)'); continue }
  const l = lines(left), r = lines(right)
  const inR = new Map(), inL = new Map()
  for (const x of r) inR.set(x, (inR.get(x) ?? 0) + 1)
  for (const x of l) inL.set(x, (inL.get(x) ?? 0) + 1)
  const only = (list, other) => list.filter(x => { const n = other.get(x) ?? 0; if (n > 0) { other.set(x, n - 1); return false } return true })
  const minus = only(l, new Map(inR)), plus = only(r, new Map(inL))
  console.log(`=== ${name}  same ${l.length - minus.length}/${l.length}`)
  for (const x of minus) console.log('- ' + x.slice(0, 160))
  for (const x of plus) console.log('+ ' + x.slice(0, 160))
}
