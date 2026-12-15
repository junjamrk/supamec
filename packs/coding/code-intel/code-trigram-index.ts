import { immutableSet } from '../../../core/sdk/collections.ts'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import {
  type CanonicalToolDescriptor,
  type CodeIntelStore,
  createCodeIntelStore,
  type GroundingReceipt,
  managedWorktreeDirs,
  type McpShapeTool,
  type PolicyGatePort,
  ToolPolicyBlockedError,
} from '../../../core/sdk/index.ts'
import { assertAllowedWorkspaceRoot } from '../code-tools.ts'

const MAX_INDEX_FILE_BYTES = 1024 * 1024
const IGNORED_DIRS = immutableSet([
  '.git',
  'node_modules',
  ...managedWorktreeDirs,
  'dist',
  'build',
  '.next',
  '.cache',
  '.venv',
  'venv',
  '.build',
  'coverage',
])

const TEXT_EXTENSIONS = immutableSet([
  '.ts', '.tsx', '.mts', '.cts',
  '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.swift', '.go', '.rs',
  '.java', '.kt', '.c', '.cc', '.cpp', '.h', '.hpp',
  '.rb', '.php', '.cs', '.scala', '.sql', '.sh', '.zsh',
  '.json', '.yaml', '.yml', '.toml', '.md', '.txt',
])

export function detectCodeLanguage(relPath: string): string {
  const ext = extname(relPath).toLowerCase()
  switch (ext) {
    case '.ts':
    case '.mts':
    case '.cts':
      return 'typescript'
    case '.tsx':
      return 'tsx'
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'javascript'
    case '.jsx':
      return 'jsx'
    case '.py':
      return 'python'
    case '.swift':
      return 'swift'
    case '.go':
      return 'go'
    case '.rs':
      return 'rust'
    case '.java':
      return 'java'
    case '.c':
    case '.h':
      return 'c'
    case '.cc':
    case '.cpp':
    case '.hpp':
      return 'cpp'
    case '.md':
      return 'markdown'
    case '.json':
      return 'json'
    case '.yaml':
    case '.yml':
      return 'yaml'
    case '.sql':
      return 'sql'
    case '.sh':
    case '.zsh':
      return 'shell'
    default:
      return ext ? ext.slice(1) : 'text'
  }
}

function containsPrivateBrain(p: string): boolean {
  return /(?:^|[/\\])private-brain(?:[/\\]|$)/iu.test(p)
}

export function collectIndexableWorkspaceFiles(workspaceRoot: string): string[] {
  const rootReal = realpathSync(resolve(workspaceRoot))
  if (containsPrivateBrain(rootReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name.toLowerCase())) continue
      const full = join(dir, entry.name)
      let real: string
      try {
        real = realpathSync(full)
      } catch {
        continue
      }
      if (containsPrivateBrain(real)) continue
      const rel = relative(rootReal, real)
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue
      if (entry.isDirectory()) {
        walk(real)
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase()
        if (TEXT_EXTENSIONS.has(ext)) {
          files.push(real)
        }
      }
    }
  }
  walk(rootReal)
  return files.sort()
}

export interface TrigramIndexSyncResult {
  workspaceRoot: string
  indexed: number
  skippedStatUnchanged: number
  skippedHashUnchanged: number
  removed: number
  totalFiles: number
  changedFiles: string[]
}

export interface TrigramSearchMatch {
  path: string
  language: string
  line: number
  col: number
  text: string
}

export interface TrigramSearchResult {
  engine: 'fts5_trigram' | 'sql_instr'
  query: string
  workspaceRoot: string
  indexedFiles: number
  count: number
  matches: TrigramSearchMatch[]
}

export class CodeTrigramIndex {
  private readonly store: CodeIntelStore
  private readonly ownsStore: boolean
  private readonly nowMs: () => number

  constructor(opts: { store?: CodeIntelStore; nowMs?: () => number } = {}) {
    this.store = opts.store ?? createCodeIntelStore(':memory:')
    this.ownsStore = !opts.store
    this.nowMs = opts.nowMs ?? (() => Date.now())
  }

  getStore(): CodeIntelStore {
    return this.store
  }

  indexWorkspace(workspaceRoot: string, opts: { force?: boolean } = {}): TrigramIndexSyncResult {
    const rootReal = realpathSync(resolve(workspaceRoot))
    if (containsPrivateBrain(rootReal)) {
      throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
    }
    const now = this.nowMs()
    const existingMeta = new Map(
      this.store.listFileMetadata(rootReal).map(m => [m.relPath, m]),
    )
    const liveFiles = collectIndexableWorkspaceFiles(rootReal)
    const seenRel = new Set<string>()
    const changedFiles: string[] = []
    let indexed = 0
    let skippedStatUnchanged = 0
    let skippedHashUnchanged = 0

    for (const fullPath of liveFiles) {
      const relPath = relative(rootReal, fullPath).replace(/\\/g, '/')
      let st
      try {
        st = statSync(fullPath)
      } catch {
        continue
      }
      if (!st.isFile() || st.size > MAX_INDEX_FILE_BYTES) continue
      seenRel.add(relPath)

      const prev = existingMeta.get(relPath)
      if (!opts.force && prev && prev.mtimeMs === st.mtimeMs && prev.sizeBytes === st.size) {
        skippedStatUnchanged += 1
        continue
      }

      let raw: string
      try {
        raw = readFileSync(fullPath, 'utf8')
      } catch {
        continue
      }
      if (raw.includes('\0')) continue

      const sha = createHash('sha256').update(raw, 'utf8').digest('hex')
      if (!opts.force && prev && prev.contentSha256 === sha) {
        this.store.updateFileStat(rootReal, relPath, st.mtimeMs, st.size, now)
        skippedHashUnchanged += 1
        continue
      }

      const lineCount = raw ? raw.split(/\r?\n/u).length : 0
      this.store.upsertFileAndFts({
        workspaceRoot: rootReal,
        relPath,
        language: detectCodeLanguage(relPath),
        mtimeMs: st.mtimeMs,
        sizeBytes: st.size,
        contentSha256: sha,
        lineCount,
        content: raw,
        indexedAt: now,
      })
      indexed += 1
      changedFiles.push(relPath)
    }

    let removed = 0
    for (const relPath of existingMeta.keys()) {
      if (!seenRel.has(relPath)) {
        if (this.store.deleteFile(rootReal, relPath)) {
          removed += 1
          changedFiles.push(relPath)
        }
      }
    }

    this.store.setMeta(rootReal, 'last_trigram_sync_at', String(now), now)
    return {
      workspaceRoot: rootReal,
      indexed,
      skippedStatUnchanged,
      skippedHashUnchanged,
      removed,
      totalFiles: seenRel.size,
      changedFiles,
    }
  }

  search(
    workspaceRoot: string,
    opts: {
      query: string
      path?: string
      caseSensitive?: boolean
      maxMatches?: number
      autoIndex?: boolean
    },
  ): TrigramSearchResult {
    const rootReal = realpathSync(resolve(workspaceRoot))
    if (containsPrivateBrain(rootReal)) {
      throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
    }
    const q = opts.query.trim()
    if (!q) {
      throw new Error('code_search_trigram requires a non-empty query')
    }
    if (opts.autoIndex !== false) {
      this.indexWorkspace(rootReal)
    }

    const maxMatches = Math.max(1, Math.min(200, Math.floor(opts.maxMatches ?? 50)))
    const candidateRes = this.store.searchFtsTrigram(rootReal, q, {
      pathPrefix: opts.path,
      limit: Math.max(maxMatches * 3, 100),
    })
    const needle = opts.caseSensitive ? q : q.toLowerCase()
    const matches: TrigramSearchMatch[] = []

    for (const file of candidateRes.files) {
      if (matches.length >= maxMatches) break
      const lines = file.content.split(/\r?\n/u)
      for (let i = 0; i < lines.length; i += 1) {
        const lineText = lines[i]!
        const hay = opts.caseSensitive ? lineText : lineText.toLowerCase()
        const colIdx = hay.indexOf(needle)
        if (colIdx >= 0) {
          matches.push({
            path: file.relPath,
            language: file.language,
            line: i + 1,
            col: colIdx + 1,
            text: lineText,
          })
          if (matches.length >= maxMatches) break
        }
      }
    }

    return {
      engine: candidateRes.engine,
      query: opts.query,
      workspaceRoot: rootReal,
      indexedFiles: this.store.getStats(rootReal).fileCount,
      count: matches.length,
      matches,
    }
  }

  close(): void {
    if (this.ownsStore) {
      this.store.close()
    }
  }
}

export function createCodeSearchTrigramTool(opts: {
  getStore: () => CodeIntelStore
  getActiveWorkspaceRoot?: () => string | null
  defaultWorkspaceRoot?: string
  allowedWorkspaceRoots?: readonly string[]
}): McpShapeTool {
  const resolveRoot = (inputRoot?: string): string => {
    const fallback = inputRoot ?? opts.defaultWorkspaceRoot ?? opts.getActiveWorkspaceRoot?.() ?? process.cwd()
    const allowed = opts.allowedWorkspaceRoots && opts.allowedWorkspaceRoots.length > 0
      ? opts.allowedWorkspaceRoots
      : [fallback]
    if (!existsSync(resolve(fallback))) {
      throw new Error(`workspaceRoot does not exist: '${fallback}'`)
    }
    return assertAllowedWorkspaceRoot(fallback, allowed)
  }

  const tool: McpShapeTool<{
    workspaceRoot?: string
    query: string
    path?: string
    caseSensitive?: boolean
    maxMatches?: number
  }, TrigramSearchResult> & Pick<
    CanonicalToolDescriptor<{
      workspaceRoot?: string
      query: string
      path?: string
      caseSensitive?: boolean
      maxMatches?: number
    }, TrigramSearchResult>,
    'source' | 'category' | 'defaultPolicy' | 'sandboxRequirement' | 'replay' | 'groundingExtractor'
  > = {
    name: 'code_search_trigram',
    description: 'Incremental SQLite FTS5 trigram code search with dirty-file check and exact substring verification.',
    readOnly: true,
    source: 'pack:coding',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'seatbelt_ro',
    replay: 'safe',
    groundingExtractor: (args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: `code_search_trigram:${args.query}`, summary: `engine=${res.engine};matches=${res.count}` },
    ],
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      query: z.string().min(1).max(300),
      path: z.string().trim().min(1).optional(),
      caseSensitive: z.boolean().optional(),
      maxMatches: z.number().int().min(1).max(200).optional(),
    }).strict(),
    execute(input, ctx) {
      const root = resolveRoot(input.workspaceRoot)
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
        owner?: string
        policyGate?: PolicyGatePort
        codeIntelStore?: CodeIntelStore
      }
      if (rec.policyGate) {
        const verdict = rec.policyGate.evaluateToolCall({
          owner: rec.owner ?? 'owner',
          tool: 'code_search_trigram',
          args: input as unknown as Record<string, unknown>,
          toolKind: 'read',
          cwd: root,
        })
        if (verdict.decision !== 'always_allow') {
          throw new ToolPolicyBlockedError(
            verdict.decision === 'require_approval' ? 'policy_approval_required' : 'policy_denied',
            'code_search_trigram',
            verdict.reason,
          )
        }
      }
      const idx = new CodeTrigramIndex({ store: rec.codeIntelStore ?? opts.getStore() })
      return idx.search(root, input)
    },
  }
  return tool as McpShapeTool
}
