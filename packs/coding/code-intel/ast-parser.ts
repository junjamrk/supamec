import { immutableSet } from '../../../core/sdk/collections.ts'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Language, Parser, type Node as SyntaxNode } from 'web-tree-sitter'
import type { CodeSymbolRecord } from '../../../core/sdk/index.ts'
import { detectCodeLanguage } from './code-trigram-index.ts'

declare global {
  interface EmscriptenModule {
    locateFile?(path: string, prefix: string): string
  }
}

export interface WasmParseOptions {
  wasmGrammars?: Readonly<Record<string, string>>
  wasmBinaryPath?: string
  requireWasm?: boolean
}

export interface ParsedAstFile {
  language: string
  astEngine: 'wasm_tree_sitter' | 'fallback_ast'
  symbols: Omit<CodeSymbolRecord, 'workspaceRoot'>[]
  imports: Array<{ specifier: string; line: number; col: number }>
  calls: Array<{ callee: string; callerSymbol: string | null; line: number; col: number }>
  references: Array<{ name: string; line: number; col: number }>
}

const loadedLanguages = new Map<string, Promise<Language>>()
let initializedWasmBinaryPath: string | null = null
let wasmInitPromise: Promise<void> | null = null

export function resolveDefaultTreeSitterWasmPath(): string {
  const local = join(process.cwd(), 'node_modules', 'web-tree-sitter', 'web-tree-sitter.wasm')
  if (existsSync(local)) return local
  return join(dirname(import.meta.dirname), '..', '..', 'node_modules', 'web-tree-sitter', 'web-tree-sitter.wasm')
}

async function ensureWasmParserInitialized(wasmBinaryPath?: string): Promise<void> {
  const targetBin = resolve(wasmBinaryPath ?? resolveDefaultTreeSitterWasmPath())
  if (!existsSync(targetBin)) {
    throw new Error(`web-tree-sitter WASM runtime binary not found at '${targetBin}'`)
  }
  const bytes = readFileSync(targetBin)
  if (bytes.byteLength < 8 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    throw new Error(`Invalid web-tree-sitter WASM runtime binary at '${targetBin}'`)
  }
  if (!wasmInitPromise || initializedWasmBinaryPath !== targetBin) {
    initializedWasmBinaryPath = targetBin
    wasmInitPromise = Parser.init({
      locateFile: () => targetBin,
    }).catch((err) => {
      wasmInitPromise = null
      initializedWasmBinaryPath = null
      throw err
    })
  }
  await wasmInitPromise
}

async function loadWasmLanguage(grammarPath: string): Promise<Language> {
  const resolved = resolve(grammarPath)
  if (!existsSync(resolved)) {
    throw new Error(`Tree-sitter language WASM grammar not found at '${resolved}'`)
  }
  let cached = loadedLanguages.get(resolved)
  if (!cached) {
    cached = Language.load(resolved).catch((err) => {
      loadedLanguages.delete(resolved)
      throw new Error(`Failed to load tree-sitter WASM grammar '${resolved}': ${err instanceof Error ? err.message : String(err)}`)
    })
    loadedLanguages.set(resolved, cached)
  }
  return cached
}

function makeSymbolId(relPath: string, qualifiedName: string, kind: string, startLine: number): string {
  const h = createHash('sha256').update(`${relPath}\0${qualifiedName}\0${kind}\0${startLine}`).digest('hex').slice(0, 16)
  return `sym_${h}`
}

function extractTreeSitterAst(
  root: SyntaxNode,
  relPath: string,
  language: string,
): ParsedAstFile {
  const symbols: Omit<CodeSymbolRecord, 'workspaceRoot'>[] = []
  const imports: Array<{ specifier: string; line: number; col: number }> = []
  const calls: Array<{ callee: string; callerSymbol: string | null; line: number; col: number }> = []
  const references: Array<{ name: string; line: number; col: number }> = []
  const seenRefs = new Set<string>()

  const isExported = (node: SyntaxNode): boolean => {
    const parentType = node.parent?.type ?? ''
    if (parentType === 'export_statement') return true
    return node.text.trimStart().startsWith('export ') || node.text.trimStart().startsWith('pub ')
  }

  const pushSym = (node: SyntaxNode, nameNode: SyntaxNode | null, kind: string, scopePrefix: string): string => {
    const name = nameNode?.text.trim() ?? ''
    if (!name) return scopePrefix
    const qualifiedName = scopePrefix ? `${scopePrefix}.${name}` : name
    const startLine = node.startPosition.row + 1
    const endLine = Math.max(startLine, node.endPosition.row + 1)
    symbols.push({
      symbolId: makeSymbolId(relPath, qualifiedName, kind, startLine),
      relPath,
      name,
      qualifiedName,
      kind,
      language,
      startLine,
      endLine,
      startCol: node.startPosition.column + 1,
      endCol: node.endPosition.column + 1,
      signature: node.text.split(/\r?\n/u)[0]?.trim().slice(0, 180) ?? name,
      exported: isExported(node),
      source: 'wasm_ast',
    })
    return qualifiedName
  }

  const walk = (node: SyntaxNode, scopePrefix: string): void => {
    let nextScope = scopePrefix
    switch (node.type) {
      case 'function_declaration':
      case 'function_definition':
      case 'function_item':
      case 'func_declaration':
        nextScope = pushSym(node, node.childForFieldName('name'), 'function', scopePrefix)
        break
      case 'method_definition':
      case 'method_declaration':
        nextScope = pushSym(node, node.childForFieldName('name'), 'method', scopePrefix)
        break
      case 'class_declaration':
      case 'class_definition':
      case 'struct_item':
      case 'struct_declaration':
        nextScope = pushSym(node, node.childForFieldName('name'), 'class', scopePrefix)
        break
      case 'interface_declaration':
      case 'protocol_declaration':
      case 'trait_item':
        nextScope = pushSym(node, node.childForFieldName('name'), 'interface', scopePrefix)
        break
      case 'type_alias_declaration':
      case 'enum_declaration':
        nextScope = pushSym(node, node.childForFieldName('name'), 'type', scopePrefix)
        break
      case 'variable_declarator': {
        const val = node.childForFieldName('value')
        if (val && (val.type === 'arrow_function' || val.type === 'function_expression' || val.type === 'function')) {
          nextScope = pushSym(node, node.childForFieldName('name'), 'function', scopePrefix)
        }
        break
      }
      case 'import_statement': {
        const src = node.childForFieldName('source')
        const raw = src?.text.replace(/^['"]|['"]$/gu, '').trim()
        if (raw) imports.push({ specifier: raw, line: node.startPosition.row + 1, col: node.startPosition.column + 1 })
        break
      }
      case 'import_from_statement': {
        const mod = node.childForFieldName('module_name')
        const raw = mod?.text.trim()
        if (raw) imports.push({ specifier: raw, line: node.startPosition.row + 1, col: node.startPosition.column + 1 })
        break
      }
      case 'call_expression':
      case 'new_expression':
      case 'call': {
        const fnNode = node.childForFieldName('function') ?? node.childForFieldName('constructor') ?? node.namedChild(0)
        const rawCallee = fnNode?.text.trim() ?? ''
        const callee = rawCallee.split('.').at(-1)?.replace(/[^A-Za-z0-9_$]/gu, '') ?? ''
        if (callee) {
          calls.push({ callee, callerSymbol: scopePrefix || null, line: node.startPosition.row + 1, col: node.startPosition.column + 1 })
        }
        break
      }
      case 'identifier':
      case 'type_identifier': {
        const ident = node.text.trim()
        if (ident.length >= 2) {
          const line = node.startPosition.row + 1
          const key = `${ident}:${line}`
          if (!seenRefs.has(key)) {
            seenRefs.add(key)
            references.push({ name: ident, line, col: node.startPosition.column + 1 })
          }
        }
        break
      }
      default:
        break
    }

    for (const child of node.namedChildren) walk(child, nextScope)
  }

  walk(root, '')
  return { language, astEngine: 'wasm_tree_sitter', symbols, imports, calls, references }
}

const CALL_IGNORE = immutableSet([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'await', 'async',
  'function', 'class', 'import', 'from', 'export', 'new', 'throw', 'super', 'def',
])

function extractFallbackAst(relPath: string, language: string, content: string): ParsedAstFile {
  const lines = content.split(/\r?\n/u)
  const symbols: Omit<CodeSymbolRecord, 'workspaceRoot'>[] = []
  const imports: Array<{ specifier: string; line: number; col: number }> = []
  const calls: Array<{ callee: string; callerSymbol: string | null; line: number; col: number }> = []
  const references: Array<{ name: string; line: number; col: number }> = []
  const seenRefs = new Set<string>()
  let activeScope: string | null = null

  const pushSym = (name: string, kind: string, lineNum: number, exported: boolean, signature: string) => {
    symbols.push({
      symbolId: makeSymbolId(relPath, name, kind, lineNum),
      relPath,
      name,
      qualifiedName: name,
      kind,
      language,
      startLine: lineNum,
      endLine: lineNum,
      startCol: 1,
      endCol: Math.max(1, signature.length),
      signature: signature.slice(0, 180),
      exported,
      source: 'fallback_ast',
    })
    activeScope = name
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const trimmed = line.trim()
    const lineNum = i + 1
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('/*')) continue

    const esImp = /(?:import|export)\s+[^'"]*?\bfrom\s+['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/u.exec(line)
    const spec = esImp?.[1] ?? esImp?.[2] ?? esImp?.[3]
    if (spec) imports.push({ specifier: spec, line: lineNum, col: Math.max(1, line.indexOf(spec) + 1) })
    if (language === 'python') {
      const pyFrom = /^\s*from\s+([A-Za-z0-9_.]+)\s+import\b/u.exec(line)
      if (pyFrom?.[1]) imports.push({ specifier: pyFrom[1], line: lineNum, col: 1 })
      const pyImp = /^\s*import\s+([A-Za-z0-9_.]+)/u.exec(line)
      if (pyImp?.[1]) imports.push({ specifier: pyImp[1], line: lineNum, col: 1 })
    }

    const exported = /^\s*(?:export\s+(?:default\s+)?|pub\s+(?:\([^)]+\)\s+)?|public\s+|open\s+)/u.test(line)
    const tsFn = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(line)
    const tsArrow = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/u.exec(line)
    const tsConst = /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/u.exec(line)
    const tsType = /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?(class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(line)
    const pyDef = /^\s*(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(line)
    const swiftGoRust = /^\s*(?:pub\s+|public\s+|private\s+|internal\s+|fileprivate\s+|open\s+)?(func|fn|struct|protocol|trait|class|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/u.exec(line)

    if (tsFn?.[1]) pushSym(tsFn[1], 'function', lineNum, exported, trimmed)
    else if (tsArrow?.[1]) pushSym(tsArrow[1], 'function', lineNum, exported, trimmed)
    else if (tsConst?.[1]) pushSym(tsConst[1], 'const', lineNum, true, trimmed)
    else if (tsType?.[2]) pushSym(tsType[2], tsType[1]!, lineNum, exported, trimmed)
    else if (pyDef?.[2]) pushSym(pyDef[2], pyDef[1] === 'def' ? 'function' : 'class', lineNum, !pyDef[2].startsWith('_'), trimmed)
    else if (swiftGoRust?.[2]) pushSym(swiftGoRust[2], swiftGoRust[1] === 'func' || swiftGoRust[1] === 'fn' ? 'function' : swiftGoRust[1]!, lineNum, exported, trimmed)

    for (const cm of line.matchAll(/(?:\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\()/gu)) {
      const callee = cm[1]!
      if (!CALL_IGNORE.has(callee)) {
        calls.push({ callee, callerSymbol: activeScope, line: lineNum, col: (cm.index ?? 0) + 1 })
      }
    }

    for (const idm of line.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]{1,64})\b/gu)) {
      const ident = idm[1]!
      if (CALL_IGNORE.has(ident)) continue
      const key = `${ident}:${lineNum}`
      if (!seenRefs.has(key)) {
        seenRefs.add(key)
        references.push({ name: ident, line: lineNum, col: (idm.index ?? 0) + 1 })
      }
    }
  }

  return { language, astEngine: 'fallback_ast', symbols, imports, calls, references }
}

export async function parseFileAst(
  relPath: string,
  content: string,
  opts: WasmParseOptions & { language?: string } = {},
): Promise<ParsedAstFile> {
  const language = opts.language ?? detectCodeLanguage(relPath)
  const grammarPath = opts.wasmGrammars?.[language] ?? opts.wasmGrammars?.[`.${relPath.split('.').pop() ?? ''}`]

  if (opts.requireWasm) {
    if (!grammarPath) {
      throw new Error(`WASM tree-sitter grammar required for language '${language}' (${relPath}) but no grammar path was provided`)
    }
    await ensureWasmParserInitialized(opts.wasmBinaryPath)
    const lang = await loadWasmLanguage(grammarPath)
    const parser = new Parser()
    parser.setLanguage(lang)
    const tree = parser.parse(content)
    try {
      if (!tree) throw new Error(`web-tree-sitter failed to parse '${relPath}'`)
      return extractTreeSitterAst(tree.rootNode, relPath, language)
    } finally {
      tree?.delete()
      parser.delete()
    }
  }

  if (grammarPath && existsSync(resolve(grammarPath))) {
    await ensureWasmParserInitialized(opts.wasmBinaryPath)
    const lang = await loadWasmLanguage(grammarPath)
    const parser = new Parser()
    parser.setLanguage(lang)
    const tree = parser.parse(content)
    try {
      if (tree) return extractTreeSitterAst(tree.rootNode, relPath, language)
    } finally {
      tree?.delete()
      parser.delete()
    }
  }

  return extractFallbackAst(relPath, language, content)
}
