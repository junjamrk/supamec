import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExtractedPdfDocument } from './pdf.ts'

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

function resolveVerifiedPrivateHelperDir(subname: string): string | null {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  const candidates = [
    join(homedir(), '.mec', 'cache', 'helpers', subname),
    join(tmpdir(), `supamec-helper-${uid ?? process.pid}`, subname),
  ]
  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const st = lstatSync(dir)
      if (!st.isDirectory() || st.isSymbolicLink()) continue
      if (uid !== null && st.uid !== uid) continue
      chmodSync(dir, 0o700)
      const recheck = lstatSync(dir)
      if ((recheck.mode & 0o077) !== 0) continue
      return dir
    } catch {
      // Try next candidate
    }
  }
  return null
}

const SWIFT_PDFKIT_SOURCE = `
import Foundation
import PDFKit
guard CommandLine.arguments.count > 1 else { print("{}"); exit(0) }
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let doc = PDFDocument(url: url) else { print("{}"); exit(0) }
let title = (doc.documentAttributes?[PDFDocumentAttribute.titleAttribute] as? String) ?? ""
var pages: [String] = []
let count = doc.pageCount
for i in 0..<count {
  if let page = doc.page(at: i), let s = page.string?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
    pages.append(count > 1 ? "## Page \\(i + 1)\\n\\n" + s : s)
  }
}
let payload: [String: Any] = ["title": title, "pageCount": max(1, count), "text": pages.joined(separator: "\\n\\n")]
if let data = try? JSONSerialization.data(withJSONObject: payload), let out = String(data: data, encoding: .utf8) {
  print(out)
} else { print("{}") }
`

/**
 * The Swift compiler of the installed developer tools, or null without them. `xcrun` is not asked: on a Mac
 * without the tools it opens Apple's installer window.
 */
function swiftCompiler(): string | null {
  try {
    const root = execFileSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return [join(root, 'usr/bin/swiftc'), join(root, 'Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc')].find(path => existsSync(path)) ?? null
  } catch {
    return null
  }
}

function helperBinary(): string | null {
  if (process.platform !== 'darwin') return null
  const dir = resolveVerifiedPrivateHelperDir('pdfkit')
  if (!dir) return null
  const hash = createHash('sha256').update(SWIFT_PDFKIT_SOURCE).digest('hex').slice(0, 12)
  const binPath = join(dir, `pdfkit-extract-${hash}`)
  if (existsSync(binPath)) return binPath
  if (!swiftCompiler()) return null
  const nonce = `${process.pid}-${randomUUID().slice(0, 8)}`
  const srcPath = join(dir, `pdfkit-extract-${hash}-${nonce}.swift`)
  const tmpBin = join(dir, `pdfkit-extract-${hash}-${nonce}.tmp`)
  try {
    writeFileSync(srcPath, SWIFT_PDFKIT_SOURCE, { encoding: 'utf8', mode: 0o600 })
    execFileSync('xcrun', ['swiftc', '-O', srcPath, '-o', tmpBin], {
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 15_000,
    })
    chmodSync(tmpBin, 0o700)
    renameSync(tmpBin, binPath)
    return existsSync(binPath) ? binPath : null
  } catch {
    return existsSync(binPath) ? binPath : null
  } finally {
    rmSync(srcPath, { force: true })
    rmSync(tmpBin, { force: true })
  }
}

/** Apple's own PDF reader, for files whose fonts the bundled parser cannot decode. */
export function extractPdfWithPdfKit(bytes: Uint8Array): ExtractedPdfDocument | null {
  if (process.platform !== 'darwin') return null
  const dir = resolveVerifiedPrivateHelperDir('pdfkit')
  if (!dir) return null
  const tmpPdf = join(dir, `doc-${process.pid}-${randomUUID()}.pdf`)
  try {
    writeFileSync(tmpPdf, bytes, { mode: 0o600 })
    const binPath = helperBinary()
    if (!binPath) return null
    const rawOut = execFileSync(binPath, [tmpPdf], {
      encoding: 'utf8',
      timeout: 8_000,
      maxBuffer: MAX_OUTPUT_BYTES,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const parsed = JSON.parse(rawOut.trim()) as { title?: unknown; text?: unknown; pageCount?: unknown }
    const text = typeof parsed.text === 'string' ? parsed.text.trim() : ''
    if (!text) return null
    return {
      ...(typeof parsed.title === 'string' && parsed.title.trim() ? { title: parsed.title.trim() } : {}),
      text,
      pageCount: typeof parsed.pageCount === 'number' && parsed.pageCount > 0 ? parsed.pageCount : 1,
    }
  } catch {
    return null
  } finally {
    rmSync(tmpPdf, { force: true })
  }
}

/** Whether this Mac has the reader built, or the tools to build it. */
export function canUsePdfKit(): boolean {
  return helperBinary() !== null
}
