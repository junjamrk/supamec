import assert from 'node:assert/strict'
import { it } from 'node:test'
import { DocumentConversionError } from '../knowledge/ingest/limits.ts'
import { extractPdfDocument } from '../knowledge/ingest/pdf.ts'

it('says that a PDF needs the developer tools instead of saving unreadable text', t => {
  if (process.platform !== 'darwin') return t.skip('PDFKit only exists on macOS')
  // Point xcode-select at a folder without a compiler, as on a Mac that never installed the tools.
  const previous = process.env.DEVELOPER_DIR
  process.env.DEVELOPER_DIR = '/var/empty'
  t.after(() => { if (previous === undefined) delete process.env.DEVELOPER_DIR; else process.env.DEVELOPER_DIR = previous })
  const page = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'
    + '3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1')
  assert.throws(() => extractPdfDocument(new Uint8Array(page)), (error: unknown) =>
    error instanceof DocumentConversionError && error.code === 'needs_developer_tools')
})
