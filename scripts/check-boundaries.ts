/**
 * Three rules `npm run typecheck` keeps:
 * 1. A pack reaches Core only through core/sdk, and Core (outside main.ts, which wires them) imports no pack.
 * 2. Tables, indexes, views and triggers change only in core/storage/migrations, so upgrades stay ordered and backed up.
 * 3. No hand-written source file is longer than 1,500 lines (docs/adr/0010-file-ownership.md).
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const MAX_LINES = 1500
const TABLE_CHANGE = /\b(?:CREATE\s+(?:(?:TEMP(?:ORARY)?|UNIQUE|VIRTUAL)\s+)*|(?:ALTER|DROP)\s+)(?:TABLE|INDEX|VIEW|TRIGGER)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?[\w"`$]/iu

const problems: string[] = []

function sources(directory: string, extension: string): string[] {
  return readdirSync(join(ROOT, directory), { recursive: true, encoding: 'utf8' })
    .filter(path => path.endsWith(extension) && !/(?:^|\/)(?:node_modules|\.build)\//u.test(path))
    .map(path => `${directory}/${path}`)
    .filter(path => !path.startsWith('core/test/') && !path.endsWith('.gen.swift'))
}

function checkImports(file: string, text: string): void {
  for (const { fileName, pos } of ts.preProcessFile(text, true, true).importedFiles) {
    if (!fileName.startsWith('.')) continue
    const target = join(dirname(file), fileName)
    const at = `${file}:${text.slice(0, pos).split('\n').length}`
    if (file.startsWith('packs/') && target.startsWith('core/') && !target.startsWith('core/sdk/')) {
      problems.push(`${at}: a pack imports ${target}; packs may use only core/sdk`)
    }
    if (file.startsWith('core/') && file !== 'core/main.ts' && target.startsWith('packs/')) {
      problems.push(`${at}: Core imports ${target}; only core/main.ts wires packs in`)
    }
  }
}

function checkTableChanges(file: string, text: string): void {
  if (file.startsWith('core/storage/migrations/')) return
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
  const visit = (node: ts.Node): void => {
    if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) && TABLE_CHANGE.test(node.getText(source))) {
      problems.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: changes a table outside core/storage/migrations`)
    } else ts.forEachChild(node, visit)
  }
  visit(source)
}

const typescript = [...sources('core', '.ts'), ...sources('packs', '.ts')]
const swift = [...sources('clients/supamec-mac/Sources', '.swift'), ...sources('clients/supamec-mac/host', '.swift')]
for (const file of [...typescript, ...swift]) {
  const text = readFileSync(join(ROOT, file), 'utf8')
  const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
  if (lines > MAX_LINES) problems.push(`${file}: ${lines} lines, limit ${MAX_LINES}`)
  if (file.endsWith('.ts')) {
    checkImports(file, text)
    checkTableChanges(file, text)
  }
}

if (problems.length > 0) {
  console.error(problems.join('\n'))
  process.exitCode = 1
}
