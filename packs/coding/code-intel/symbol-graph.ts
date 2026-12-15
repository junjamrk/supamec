import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'
import { z } from 'zod'
import {
  type CanonicalToolDescriptor,
  type CodeEdgeOrigin,
  type CodeEdgeRecord,
  type CodeIntelStore,
  type CodeSymbolRecord,
  createCodeIntelStore,
  type GroundingReceipt,
  type McpShapeTool,
  type PolicyGatePort,
  ToolPolicyBlockedError,
} from '../../../core/sdk/index.ts'
import { assertAllowedWorkspaceRoot } from '../code-tools.ts'
import {
  parseFileAst,
  resolveDefaultTreeSitterWasmPath,
  type ParsedAstFile,
  type WasmParseOptions,
} from './ast-parser.ts'
import { CodeTrigramIndex } from './code-trigram-index.ts'

export {
  parseFileAst,
  resolveDefaultTreeSitterWasmPath,
  type ParsedAstFile,
  type WasmParseOptions,
}

function makeEdgeId(parts: readonly string[]): string {
  return `edge_${createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 20)}`
}

function resolveImportToRelPath(
  sourceRelPath: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | null {
  if (!specifier.startsWith('.')) {
    const dotted = specifier.replace(/\./g, '/')
    for (const candidate of [`${dotted}.py`, `${dotted}/__init__.py`, `${dotted}.ts`, `${dotted}.js`]) {
      if (knownFiles.has(candidate)) return candidate
    }
    return null
  }
  const baseDir = posix.dirname(sourceRelPath)
  const joined = posix.normalize(posix.join(baseDir, specifier))
  const candidates = [
    joined,
    `${joined}.ts`,
    `${joined}.tsx`,
    `${joined}.js`,
    `${joined}.jsx`,
    `${joined}.mts`,
    `${joined}.py`,
    `${joined}/index.ts`,
    `${joined}/index.tsx`,
    `${joined}/index.js`,
  ]
  for (const c of candidates) {
    if (knownFiles.has(c)) return c
  }
  return null
}

function isolatedGitEnv(): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('GIT_')) continue
    clean[k] = v
  }
  return {
    ...clean,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    NO_PROXY: '*',
  }
}

export interface RepoMapEntryV2 {
  path: string
  language: string
  rank: number
  symbols: string[]
  imports: string[]
  coChangedWith: Array<{ path: string; weight: number }>
}

export class SymbolGraphEngine {
  private readonly store: CodeIntelStore
  private readonly ownsStore: boolean
  private readonly wasmOpts: WasmParseOptions

  constructor(opts: { store?: CodeIntelStore } & WasmParseOptions = {}) {
    this.store = opts.store ?? createCodeIntelStore(':memory:')
    this.ownsStore = !opts.store
    this.wasmOpts = {
      wasmGrammars: opts.wasmGrammars,
      wasmBinaryPath: opts.wasmBinaryPath,
      requireWasm: opts.requireWasm,
    }
  }

  getStore(): CodeIntelStore {
    return this.store
  }

  async indexWorkspace(
    workspaceRoot: string,
    opts: WasmParseOptions & { force?: boolean; includeGitCoChange?: boolean } = {},
  ): Promise<{
    workspaceRoot: string
    filesIndexed: number
    symbolsCount: number
    edgesCount: number
    coChangeEdges: number
    wasmParsedFiles: number
    fallbackParsedFiles: number
  }> {
    const rootReal = realpathSync(resolve(workspaceRoot))
    const trigram = new CodeTrigramIndex({ store: this.store })
    const syncRes = trigram.indexWorkspace(rootReal, { force: opts.force })
    const allFiles = this.store.listFiles(rootReal)
    const knownRelPaths = new Set(allFiles.map(f => f.relPath))
    const changedSet = new Set(syncRes.changedFiles)

    let wasmParsedFiles = 0
    let fallbackParsedFiles = 0
    const parseOpts: WasmParseOptions = {
      wasmGrammars: opts.wasmGrammars ?? this.wasmOpts.wasmGrammars,
      wasmBinaryPath: opts.wasmBinaryPath ?? this.wasmOpts.wasmBinaryPath,
      requireWasm: opts.requireWasm ?? this.wasmOpts.requireWasm,
    }

    const parsedByFile = new Map<string, ParsedAstFile>()
    for (const file of allFiles) {
      const hasSymbols = this.store.listSymbols(rootReal, { relPath: file.relPath, limit: 1 }).length > 0
      if (!opts.force && !changedSet.has(file.relPath) && hasSymbols) continue
      const parsed = await parseFileAst(file.relPath, file.content, { ...parseOpts, language: file.language })
      parsedByFile.set(file.relPath, parsed)
      if (parsed.astEngine === 'wasm_tree_sitter') wasmParsedFiles += 1
      else fallbackParsedFiles += 1
    }

    const symbolLookup = new Map<string, Array<{ symbolId: string; relPath: string }>>()
    for (const sym of this.store.listSymbols(rootReal, { limit: 5000 })) {
      if (parsedByFile.has(sym.relPath)) continue
      const list = symbolLookup.get(sym.name) ?? []
      list.push({ symbolId: sym.symbolId, relPath: sym.relPath })
      symbolLookup.set(sym.name, list)
    }
    for (const parsed of parsedByFile.values()) {
      for (const sym of parsed.symbols) {
        const list = symbolLookup.get(sym.name) ?? []
        list.push({ symbolId: sym.symbolId, relPath: sym.relPath })
        symbolLookup.set(sym.name, list)
      }
    }

    for (const [relPath, parsed] of parsedByFile.entries()) {
      const origin: CodeEdgeOrigin = parsed.astEngine === 'wasm_tree_sitter' ? 'wasm_ast' : 'fallback_ast'
      const syms: CodeSymbolRecord[] = parsed.symbols.map(s => ({ ...s, workspaceRoot: rootReal }))
      const edges: CodeEdgeRecord[] = []

      for (const sym of syms) {
        edges.push({
          edgeId: makeEdgeId([rootReal, relPath, 'DEFINES', sym.symbolId]),
          workspaceRoot: rootReal,
          sourceKind: 'file',
          sourceId: relPath,
          sourceFile: relPath,
          targetKind: 'symbol',
          targetId: sym.symbolId,
          targetFile: relPath,
          relation: 'DEFINES',
          weight: 1.0,
          line: sym.startLine,
          col: sym.startCol,
          origin,
          metadata: { name: sym.name, kind: sym.kind },
        })
      }

      for (const imp of parsed.imports) {
        const resolvedTarget = resolveImportToRelPath(relPath, imp.specifier, knownRelPaths)
        edges.push({
          edgeId: makeEdgeId([rootReal, relPath, 'IMPORTS', resolvedTarget ?? imp.specifier, String(imp.line)]),
          workspaceRoot: rootReal,
          sourceKind: 'file',
          sourceId: relPath,
          sourceFile: relPath,
          targetKind: 'file',
          targetId: resolvedTarget ?? imp.specifier,
          targetFile: resolvedTarget,
          relation: 'IMPORTS',
          weight: resolvedTarget ? 1.0 : 0.4,
          line: imp.line,
          col: imp.col,
          origin,
          metadata: { specifier: imp.specifier },
        })
      }

      for (const call of parsed.calls) {
        const candidates = symbolLookup.get(call.callee) ?? []
        const target = candidates.find(c => c.relPath !== relPath) ?? candidates[0]
        const targetId = target ? `${target.relPath}#${call.callee}` : call.callee
        edges.push({
          edgeId: makeEdgeId([rootReal, relPath, 'CALLS', call.callerSymbol ?? relPath, targetId, String(call.line)]),
          workspaceRoot: rootReal,
          sourceKind: call.callerSymbol ? 'symbol' : 'file',
          sourceId: call.callerSymbol ? `${relPath}#${call.callerSymbol}` : relPath,
          sourceFile: relPath,
          targetKind: 'symbol',
          targetId,
          targetFile: target?.relPath ?? null,
          relation: 'CALLS',
          weight: target ? 0.9 : 0.5,
          line: call.line,
          col: call.col,
          origin,
          metadata: { callee: call.callee },
        })
      }

      for (const ref of parsed.references) {
        const candidates = symbolLookup.get(ref.name) ?? []
        if (candidates.length === 0) continue
        const target = candidates.find(c => c.relPath !== relPath) ?? candidates[0]!
        if (target.relPath === relPath && syms.some(s => s.name === ref.name && s.startLine === ref.line)) continue
        edges.push({
          edgeId: makeEdgeId([rootReal, relPath, 'REFERENCES', `${target.relPath}#${ref.name}`, String(ref.line)]),
          workspaceRoot: rootReal,
          sourceKind: 'file',
          sourceId: relPath,
          sourceFile: relPath,
          targetKind: 'symbol',
          targetId: `${target.relPath}#${ref.name}`,
          targetFile: target.relPath,
          relation: 'REFERENCES',
          weight: 0.6,
          line: ref.line,
          col: ref.col,
          origin,
          metadata: { symbol: ref.name },
        })
      }

      this.store.replaceFileSymbolsAndEdges(rootReal, relPath, syms, edges)
    }

    let coChangeEdges = 0
    if (opts.includeGitCoChange !== false) {
      coChangeEdges = this.indexGitCoChange(rootReal)
    }

    const stats = this.store.getStats(rootReal)
    return {
      workspaceRoot: rootReal,
      filesIndexed: syncRes.totalFiles,
      symbolsCount: stats.symbolCount,
      edgesCount: stats.edgeCount,
      coChangeEdges,
      wasmParsedFiles,
      fallbackParsedFiles,
    }
  }

  indexGitCoChange(workspaceRoot: string, opts: { maxCommits?: number } = {}): number {
    const rootReal = realpathSync(resolve(workspaceRoot))
    if (!existsSync(join(rootReal, '.git'))) return 0

    const maxCommits = Math.max(10, Math.min(500, Math.floor(opts.maxCommits ?? 120)))
    let rawLog = ''
    try {
      rawLog = execFileSync(
        'git',
        ['-C', rootReal, 'log', '--name-only', '--pretty=format:__COMMIT__:%H', '-n', String(maxCommits)],
        { encoding: 'utf8', env: isolatedGitEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
      )
    } catch {
      return 0
    }

    const pairCounts = new Map<string, number>()
    let currentFiles: string[] = []
    const flushCommit = () => {
      const uniq = [...new Set(currentFiles)].sort()
      if (uniq.length >= 2 && uniq.length <= 25) {
        for (let i = 0; i < uniq.length; i += 1) {
          for (let j = i + 1; j < uniq.length; j += 1) {
            const key = `${uniq[i]!}\0${uniq[j]!}`
            pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1)
          }
        }
      }
      currentFiles = []
    }

    for (const line of rawLog.split(/\r?\n/u)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      if (trimmed.startsWith('__COMMIT__:')) {
        flushCommit()
        continue
      }
      const norm = trimmed.replace(/\\/g, '/')
      if (existsSync(join(rootReal, norm))) currentFiles.push(norm)
    }
    flushCommit()

    const edges: CodeEdgeRecord[] = []
    for (const [key, count] of pairCounts.entries()) {
      const [fileA, fileB] = key.split('\0') as [string, string]
      const weight = Number(Math.min(1.0, count / 4).toFixed(4))
      edges.push(
        {
          edgeId: makeEdgeId([rootReal, 'FILE_CHANGES_WITH', fileA, fileB]),
          workspaceRoot: rootReal,
          sourceKind: 'file',
          sourceId: fileA,
          sourceFile: fileA,
          targetKind: 'file',
          targetId: fileB,
          targetFile: fileB,
          relation: 'FILE_CHANGES_WITH',
          weight,
          line: null,
          col: null,
          origin: 'git_cochange',
          metadata: { commitCount: count },
        },
        {
          edgeId: makeEdgeId([rootReal, 'FILE_CHANGES_WITH', fileB, fileA]),
          workspaceRoot: rootReal,
          sourceKind: 'file',
          sourceId: fileB,
          sourceFile: fileB,
          targetKind: 'file',
          targetId: fileA,
          targetFile: fileA,
          relation: 'FILE_CHANGES_WITH',
          weight,
          line: null,
          col: null,
          origin: 'git_cochange',
          metadata: { commitCount: count },
        },
      )
    }

    this.store.replaceEdgesByOrigin(rootReal, 'git_cochange', edges)
    return edges.length
  }

  async goToDefinition(
    workspaceRoot: string,
    opts: { symbol: string; filePath?: string; limit?: number; autoIndex?: boolean },
  ): Promise<{ workspaceRoot: string; symbol: string; definitions: CodeSymbolRecord[] }> {
    const rootReal = realpathSync(resolve(workspaceRoot))
    if (opts.autoIndex !== false) await this.indexWorkspace(rootReal)
    const definitions = this.store.findDefinitions(rootReal, opts.symbol, {
      relPath: opts.filePath,
      limit: opts.limit ?? 20,
    })
    return { workspaceRoot: rootReal, symbol: opts.symbol, definitions }
  }

  async findReferences(
    workspaceRoot: string,
    opts: { symbol: string; limit?: number; autoIndex?: boolean },
  ): Promise<{
    workspaceRoot: string
    symbol: string
    definitions: CodeSymbolRecord[]
    references: Array<{ path: string; line: number; col: number; relation: string; origin: string; text: string }>
  }> {
    const rootReal = realpathSync(resolve(workspaceRoot))
    if (opts.autoIndex !== false) await this.indexWorkspace(rootReal)

    const definitions = this.store.findDefinitions(rootReal, opts.symbol, { limit: 10 })
    const edgeRefs = this.store.findReferences(rootReal, opts.symbol, { limit: opts.limit ?? 100 })
    const filesByPath = new Map(this.store.listFiles(rootReal).map(f => [f.relPath, f]))

    const seen = new Set<string>()
    const references: Array<{ path: string; line: number; col: number; relation: string; origin: string; text: string }> = []
    for (const e of edgeRefs) {
      const line = e.line ?? 1
      const key = `${e.sourceFile}:${line}`
      if (seen.has(key)) continue
      seen.add(key)
      const f = filesByPath.get(e.sourceFile)
      const lineText = f ? (f.content.split(/\r?\n/u)[line - 1] ?? '') : ''
      references.push({
        path: e.sourceFile,
        line,
        col: e.col ?? 1,
        relation: e.relation,
        origin: e.origin,
        text: lineText.trim(),
      })
    }
    return { workspaceRoot: rootReal, symbol: opts.symbol, definitions, references }
  }

  async impactAnalysis(
    workspaceRoot: string,
    opts: { target: string; maxDepth?: number; includeCoChange?: boolean; autoIndex?: boolean },
  ): Promise<{
    workspaceRoot: string
    target: string
    seedFiles: string[]
    impacted: Array<{ path: string; depth: number; score: number; reasons: string[] }>
  }> {
    const rootReal = realpathSync(resolve(workspaceRoot))
    if (opts.autoIndex !== false) await this.indexWorkspace(rootReal)

    const allFiles = new Set(this.store.listFiles(rootReal).map(f => f.relPath))
    const seedFiles: string[] = []
    if (allFiles.has(opts.target)) {
      seedFiles.push(opts.target)
    } else {
      for (const def of this.store.findDefinitions(rootReal, opts.target, { limit: 10 })) {
        if (!seedFiles.includes(def.relPath)) seedFiles.push(def.relPath)
      }
    }
    if (seedFiles.length === 0) {
      return { workspaceRoot: rootReal, target: opts.target, seedFiles: [], impacted: [] }
    }

    const edges = this.store.listEdges(rootReal, { limit: 5000 })
    const revAdj = new Map<string, Array<{ other: string; weight: number; reason: string }>>()
    const addAdj = (from: string, to: string, weight: number, reason: string) => {
      if (!from || !to || from === to) return
      const list = revAdj.get(from) ?? []
      list.push({ other: to, weight, reason })
      revAdj.set(from, list)
    }

    for (const e of edges) {
      if (e.relation === 'FILE_CHANGES_WITH') {
        if (opts.includeCoChange === false) continue
        addAdj(e.sourceFile, e.targetFile ?? e.targetId, e.weight * 0.85, `FILE_CHANGES_WITH(${e.origin})`)
      } else if (e.targetFile && e.targetFile !== e.sourceFile) {
        addAdj(e.targetFile, e.sourceFile, e.weight, `${e.relation}(${e.origin})`)
      }
    }

    const maxDepth = Math.max(1, Math.min(5, Math.floor(opts.maxDepth ?? 3)))
    const best = new Map<string, { depth: number; score: number; reasons: Set<string> }>()
    const queue: Array<{ path: string; depth: number; score: number }> = seedFiles.map(p => ({ path: p, depth: 0, score: 1.0 }))
    const seedSet = new Set(seedFiles)

    while (queue.length > 0) {
      const cur = queue.shift()!
      if (cur.depth >= maxDepth) continue
      for (const next of revAdj.get(cur.path) ?? []) {
        if (seedSet.has(next.other)) continue
        const nextScore = cur.score * next.weight * 0.75
        const nextDepth = cur.depth + 1
        const prev = best.get(next.other)
        if (!prev) {
          best.set(next.other, { depth: nextDepth, score: nextScore, reasons: new Set([next.reason]) })
          queue.push({ path: next.other, depth: nextDepth, score: nextScore })
        } else {
          prev.reasons.add(next.reason)
          if (nextScore > prev.score) prev.score = nextScore
          if (nextDepth < prev.depth) prev.depth = nextDepth
        }
      }
    }

    const impacted = [...best.entries()]
      .map(([path, info]) => ({
        path,
        depth: info.depth,
        score: Number(info.score.toFixed(6)),
        reasons: [...info.reasons].sort(),
      }))
      .sort((a, b) => b.score - a.score || a.depth - b.depth || a.path.localeCompare(b.path))

    return { workspaceRoot: rootReal, target: opts.target, seedFiles, impacted }
  }

  async repoMapPpr(
    workspaceRoot: string,
    opts: { maxFiles?: number; query?: string; focusFiles?: readonly string[]; includeCoChange?: boolean; autoIndex?: boolean } = {},
  ): Promise<{ workspaceRoot: string; rankedByPpr: true; files: RepoMapEntryV2[] }> {
    const rootReal = realpathSync(resolve(workspaceRoot))
    if (opts.autoIndex !== false) await this.indexWorkspace(rootReal)

    const allFiles = this.store.listFiles(rootReal)
    const filePaths = allFiles.map(f => f.relPath)
    if (filePaths.length === 0) return { workspaceRoot: rootReal, rankedByPpr: true, files: [] }

    const adj = new Map<string, Array<{ to: string; weight: number }>>()
    const coChanges = new Map<string, Array<{ path: string; weight: number }>>()
    const importsByFile = new Map<string, string[]>()
    for (const p of filePaths) {
      adj.set(p, [])
      importsByFile.set(p, [])
    }

    for (const e of this.store.listEdges(rootReal, { limit: 5000 })) {
      if (e.relation === 'IMPORTS') {
        const list = importsByFile.get(e.sourceFile) ?? []
        const spec = typeof e.metadata.specifier === 'string' ? e.metadata.specifier : (e.targetFile ?? e.targetId)
        if (spec && !list.includes(spec)) list.push(spec)
        importsByFile.set(e.sourceFile, list)
      }
      if (!e.targetFile || e.targetFile === e.sourceFile) continue
      if (e.relation === 'FILE_CHANGES_WITH') {
        if (opts.includeCoChange === false) continue
        const cc = coChanges.get(e.sourceFile) ?? []
        cc.push({ path: e.targetFile, weight: e.weight })
        coChanges.set(e.sourceFile, cc)
        adj.get(e.sourceFile)?.push({ to: e.targetFile, weight: e.weight * 0.7 })
      } else if (e.relation === 'IMPORTS' || e.relation === 'CALLS' || e.relation === 'REFERENCES' || e.relation === 'IMPLEMENTS') {
        adj.get(e.sourceFile)?.push({ to: e.targetFile, weight: e.weight })
        adj.get(e.targetFile)?.push({ to: e.sourceFile, weight: e.weight * 0.85 })
      }
    }

    const teleport = new Map<string, number>()
    const focusSet = new Set((opts.focusFiles ?? []).map(f => f.replace(/\\/g, '/')))
    const qLower = opts.query?.trim().toLowerCase() ?? ''
    const symbolsByFile = new Map<string, CodeSymbolRecord[]>()
    for (const s of this.store.listSymbols(rootReal, { limit: 5000 })) {
      const list = symbolsByFile.get(s.relPath) ?? []
      list.push(s)
      symbolsByFile.set(s.relPath, list)
    }

    let seedSum = 0
    for (const f of allFiles) {
      let seedW = focusSet.has(f.relPath) ? 4.0 : 0.0
      if (qLower) {
        if (f.relPath.toLowerCase().includes(qLower)) seedW += 2.5
        if ((symbolsByFile.get(f.relPath) ?? []).some(s => s.name.toLowerCase().includes(qLower))) seedW += 3.0
      }
      if (seedW === 0 && focusSet.size === 0 && !qLower) {
        seedW = 1.0 + Math.min(3.0, (adj.get(f.relPath)?.length ?? 0) * 0.25)
      }
      if (seedW > 0) {
        teleport.set(f.relPath, seedW)
        seedSum += seedW
      }
    }
    if (seedSum === 0) {
      for (const p of filePaths) teleport.set(p, 1 / filePaths.length)
    } else {
      for (const [p, w] of teleport.entries()) teleport.set(p, w / seedSum)
    }

    let rank = new Map<string, number>()
    for (const p of filePaths) rank.set(p, teleport.get(p) ?? 0)

    const alpha = 0.2
    for (let iter = 0; iter < 20; iter += 1) {
      const next = new Map<string, number>()
      for (const p of filePaths) next.set(p, alpha * (teleport.get(p) ?? 0))
      for (const u of filePaths) {
        const mass = rank.get(u) ?? 0
        if (mass <= 1e-9) continue
        const outs = adj.get(u) ?? []
        if (outs.length === 0) {
          for (const [tp, tw] of teleport.entries()) {
            next.set(tp, (next.get(tp) ?? 0) + (1 - alpha) * mass * tw)
          }
          continue
        }
        const totalW = outs.reduce((s, o) => s + o.weight, 0)
        for (const o of outs) {
          const share = ((1 - alpha) * mass * o.weight) / totalW
          next.set(o.to, (next.get(o.to) ?? 0) + share)
        }
      }
      rank = next
    }

    const maxFiles = Math.max(1, Math.min(500, Math.floor(opts.maxFiles ?? 200)))
    const entries: RepoMapEntryV2[] = allFiles
      .map(f => ({
        path: f.relPath,
        language: f.language,
        rank: Number((rank.get(f.relPath) ?? 0).toFixed(6)),
        symbols: (symbolsByFile.get(f.relPath) ?? []).map(s => s.name).slice(0, 40),
        imports: (importsByFile.get(f.relPath) ?? []).slice(0, 30),
        coChangedWith: (coChanges.get(f.relPath) ?? []).sort((a, b) => b.weight - a.weight).slice(0, 10),
      }))
      .sort((a, b) => b.rank - a.rank || a.path.localeCompare(b.path))
      .slice(0, maxFiles)

    return { workspaceRoot: rootReal, rankedByPpr: true, files: entries }
  }

  close(): void {
    if (this.ownsStore) this.store.close()
  }
}

function makeCodingToolRootResolver(opts: { getActiveWorkspaceRoot?: () => string | null; defaultWorkspaceRoot?: string; allowedWorkspaceRoots?: readonly string[] }) {
  return (inputRoot?: string): string => {
    const fallback = inputRoot ?? opts.defaultWorkspaceRoot ?? opts.getActiveWorkspaceRoot?.() ?? process.cwd()
    const allowed = opts.allowedWorkspaceRoots && opts.allowedWorkspaceRoots.length > 0 ? opts.allowedWorkspaceRoots : [fallback]
    if (!existsSync(resolve(fallback))) throw new Error(`workspaceRoot does not exist: '${fallback}'`)
    return assertAllowedWorkspaceRoot(fallback, allowed)
  }
}

function checkGate(toolName: string, root: string, input: Record<string, unknown>, ctx: unknown): void {
  const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as { owner?: string; policyGate?: PolicyGatePort }
  if (!rec.policyGate) return
  const verdict = rec.policyGate.evaluateToolCall({
    owner: rec.owner ?? 'owner',
    tool: toolName,
    args: input,
    toolKind: 'read',
    cwd: root,
  })
  if (verdict.decision !== 'always_allow') {
    throw new ToolPolicyBlockedError(
      verdict.decision === 'require_approval' ? 'policy_approval_required' : 'policy_denied',
      toolName,
      verdict.reason,
    )
  }
}

export function createSymbolGraphTools(opts: {
  getStore: () => CodeIntelStore
  getActiveWorkspaceRoot?: () => string | null
  defaultWorkspaceRoot?: string
  allowedWorkspaceRoots?: readonly string[]
}): readonly McpShapeTool[] {
  const resolveRoot = makeCodingToolRootResolver(opts)
  const storeFromCtx = (ctx: unknown) => {
    const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as { codeIntelStore?: CodeIntelStore }
    return rec.codeIntelStore ?? opts.getStore()
  }

  type ToolMeta<I, O> = McpShapeTool<I, O> & Pick<
    CanonicalToolDescriptor<I, O>,
    'source' | 'category' | 'defaultPolicy' | 'sandboxRequirement' | 'replay' | 'groundingExtractor'
  >

  const goToDefTool: ToolMeta<{ workspaceRoot?: string; symbol: string; filePath?: string; limit?: number }, Awaited<ReturnType<SymbolGraphEngine['goToDefinition']>>> = {
    name: 'code_go_to_definition',
    description: 'Resolve symbol definitions across workspace files using AST + SCIP symbol graph.',
    readOnly: true,
    source: 'pack:coding',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'seatbelt_ro',
    replay: 'safe',
    groundingExtractor: (args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: `code_go_to_definition:${args.symbol}`, summary: `defs=${res.definitions.length}` },
    ],
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      symbol: z.string().trim().min(1).max(240),
      filePath: z.string().trim().min(1).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }).strict(),
    execute(input, ctx) {
      const root = resolveRoot(input.workspaceRoot)
      checkGate('code_go_to_definition', root, input as unknown as Record<string, unknown>, ctx)
      return new SymbolGraphEngine({ store: storeFromCtx(ctx) }).goToDefinition(root, input)
    },
  }

  const findRefsTool: ToolMeta<{ workspaceRoot?: string; symbol: string; limit?: number }, Awaited<ReturnType<SymbolGraphEngine['findReferences']>>> = {
    name: 'code_find_references',
    description: 'Find cross-file calls, imports, and references to a symbol.',
    readOnly: true,
    source: 'pack:coding',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'seatbelt_ro',
    replay: 'safe',
    groundingExtractor: (args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: `code_find_references:${args.symbol}`, summary: `refs=${res.references.length}` },
    ],
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      symbol: z.string().trim().min(1).max(240),
      limit: z.number().int().min(1).max(500).optional(),
    }).strict(),
    execute(input, ctx) {
      const root = resolveRoot(input.workspaceRoot)
      checkGate('code_find_references', root, input as unknown as Record<string, unknown>, ctx)
      return new SymbolGraphEngine({ store: storeFromCtx(ctx) }).findReferences(root, input)
    },
  }

  const impactTool: ToolMeta<{ workspaceRoot?: string; target: string; maxDepth?: number; includeCoChange?: boolean }, Awaited<ReturnType<SymbolGraphEngine['impactAnalysis']>>> = {
    name: 'code_impact_analysis',
    description: 'Compute transitive impact blast radius across AST calls/imports, SCIP edges, and Git FILE_CHANGES_WITH co-change edges.',
    readOnly: true,
    source: 'pack:coding',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'seatbelt_ro',
    replay: 'safe',
    groundingExtractor: (args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: `code_impact_analysis:${args.target}`, summary: `impacted=${res.impacted.length}` },
    ],
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      target: z.string().trim().min(1).max(240),
      maxDepth: z.number().int().min(1).max(5).optional(),
      includeCoChange: z.boolean().optional(),
    }).strict(),
    execute(input, ctx) {
      const root = resolveRoot(input.workspaceRoot)
      checkGate('code_impact_analysis', root, input as unknown as Record<string, unknown>, ctx)
      return new SymbolGraphEngine({ store: storeFromCtx(ctx) }).impactAnalysis(root, input)
    },
  }

  const repoMapPprTool: ToolMeta<{ workspaceRoot?: string; maxFiles?: number; query?: string; focusFiles?: string[]; includeCoChange?: boolean }, Awaited<ReturnType<SymbolGraphEngine['repoMapPpr']>>> = {
    name: 'repo_map',
    description: 'Personalized PageRank repository symbol, import, and Git co-change map.',
    readOnly: true,
    source: 'pack:coding',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'seatbelt_ro',
    replay: 'safe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: 'repo_map', summary: `files=${res.files.length}` },
    ],
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      maxFiles: z.number().int().min(1).max(500).optional(),
      query: z.string().trim().min(1).max(240).optional(),
      focusFiles: z.array(z.string().trim().min(1)).max(50).optional(),
      includeCoChange: z.boolean().optional(),
    }).strict(),
    execute(input, ctx) {
      const root = resolveRoot(input.workspaceRoot)
      checkGate('repo_map', root, input as unknown as Record<string, unknown>, ctx)
      return new SymbolGraphEngine({ store: storeFromCtx(ctx) }).repoMapPpr(root, input)
    },
  }

  return [
    goToDefTool as McpShapeTool,
    findRefsTool as McpShapeTool,
    impactTool as McpShapeTool,
    repoMapPprTool as McpShapeTool,
  ]
}
