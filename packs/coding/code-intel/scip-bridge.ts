import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import {
  type CanonicalToolDescriptor,
  type CodeEdgeRecord,
  type CodeIntelStore,
  type CodeSymbolRecord,
  type GroundingReceipt,
  type McpShapeTool,
  type PolicyGatePort,
  ToolPolicyBlockedError,
} from '../../../core/sdk/index.ts'
import { assertAllowedWorkspaceRoot, resolveSafeRepoPath } from '../code-tools.ts'
import { detectCodeLanguage } from './code-trigram-index.ts'
import {
  decodeScipProtobuf,
  encodeScipProtobuf,
  parseScipIndex,
  SCIP_ROLE_DEFINITION,
  SCIP_ROLE_IMPORT,
  SCIP_ROLE_READ_ACCESS,
  SCIP_ROLE_WRITE_ACCESS,
  type ScipDocument,
  type ScipIndex,
  type ScipOccurrence,
  type ScipRelationship,
  type ScipSymbolInfo,
} from './scip-proto.ts'

export {
  decodeScipProtobuf,
  encodeScipProtobuf,
  parseScipIndex,
  SCIP_ROLE_DEFINITION,
  SCIP_ROLE_IMPORT,
  SCIP_ROLE_READ_ACCESS,
  SCIP_ROLE_WRITE_ACCESS,
  type ScipDocument,
  type ScipIndex,
  type ScipOccurrence,
  type ScipRelationship,
  type ScipSymbolInfo,
}

export function extractShortSymbolName(scipSymbol: string): string {
  const clean = scipSymbol.trim()
  if (!clean) return ''
  const parts = clean.split(/[/.#()\[\]]+/u).filter(Boolean)
  return parts.at(-1) ?? clean
}

function parseScipRange(range: readonly number[]): { startLine: number; startCol: number; endLine: number; endCol: number } {
  const startLine = (range[0] ?? 0) + 1
  const startCol = (range[1] ?? 0) + 1
  if (range.length >= 4) {
    return { startLine, startCol, endLine: (range[2] ?? 0) + 1, endCol: (range[3] ?? 0) + 1 }
  }
  return { startLine, startCol, endLine: startLine, endCol: (range[2] ?? range[1] ?? 0) + 1 }
}

function scipId(prefix: string, parts: readonly string[]): string {
  return `${prefix}_${createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 18)}`
}

export function ingestScipIndex(
  workspaceRoot: string,
  input: Buffer | Uint8Array | string | ScipIndex,
  store: CodeIntelStore,
): { workspaceRoot: string; documents: number; symbolsIndexed: number; edgesIndexed: number } {
  const rootReal = realpathSync(resolve(workspaceRoot))
  const scip = parseScipIndex(input)
  const symbols: CodeSymbolRecord[] = []
  const edges: CodeEdgeRecord[] = []
  const defFileByScipSymbol = new Map<string, string>()
  const symInfoById = new Map<string, ScipSymbolInfo>()

  for (const doc of scip.documents) {
    const relPath = doc.relativePath.replace(/\\/g, '/')
    for (const s of doc.symbols) {
      if (s.symbol) symInfoById.set(s.symbol, s)
    }
    for (const occ of doc.occurrences) {
      if ((occ.symbolRoles & SCIP_ROLE_DEFINITION) !== 0 && occ.symbol) {
        defFileByScipSymbol.set(occ.symbol, relPath)
      }
    }
  }

  for (const doc of scip.documents) {
    const relPath = doc.relativePath.replace(/\\/g, '/')
    const language = doc.language || detectCodeLanguage(relPath)

    for (const occ of doc.occurrences) {
      if (!occ.symbol || occ.symbol.startsWith('local ')) continue
      const pos = parseScipRange(occ.range)
      const info = symInfoById.get(occ.symbol)
      const shortName = info?.displayName?.trim() || extractShortSymbolName(occ.symbol)
      const isDef = (occ.symbolRoles & SCIP_ROLE_DEFINITION) !== 0
      const defFile = defFileByScipSymbol.get(occ.symbol) ?? null

      if (isDef) {
        const symId = scipId('scip', [rootReal, relPath, occ.symbol, String(pos.startLine)])
        symbols.push({
          symbolId: symId,
          workspaceRoot: rootReal,
          relPath,
          name: shortName,
          qualifiedName: occ.symbol,
          kind: occ.symbol.endsWith('().') ? 'function' : 'symbol',
          language,
          startLine: pos.startLine,
          endLine: pos.endLine,
          startCol: pos.startCol,
          endCol: pos.endCol,
          signature: info?.documentation?.[0]?.slice(0, 180) ?? shortName,
          exported: true,
          source: 'scip',
        })
        edges.push({
          edgeId: scipId('se', [rootReal, relPath, 'DEFINES', occ.symbol, String(pos.startLine)]),
          workspaceRoot: rootReal,
          sourceKind: 'file',
          sourceId: relPath,
          sourceFile: relPath,
          targetKind: 'symbol',
          targetId: occ.symbol,
          targetFile: relPath,
          relation: 'DEFINES',
          weight: 1.0,
          line: pos.startLine,
          col: pos.startCol,
          origin: 'scip',
          metadata: { scipSymbol: occ.symbol },
        })
      } else {
        const relation = (occ.symbolRoles & SCIP_ROLE_IMPORT) !== 0 ? 'IMPORTS' : 'REFERENCES'
        edges.push({
          edgeId: scipId('se', [rootReal, relPath, relation, occ.symbol, String(pos.startLine), String(pos.startCol)]),
          workspaceRoot: rootReal,
          sourceKind: 'file',
          sourceId: relPath,
          sourceFile: relPath,
          targetKind: 'symbol',
          targetId: defFile ? `${defFile}#${shortName}` : occ.symbol,
          targetFile: defFile,
          relation,
          weight: defFile ? 1.0 : 0.7,
          line: pos.startLine,
          col: pos.startCol,
          origin: 'scip',
          metadata: { scipSymbol: occ.symbol, roles: occ.symbolRoles },
        })
      }
    }

    for (const s of doc.symbols) {
      for (const rel of s.relationships ?? []) {
        const edgeRel = rel.isImplementation ? 'IMPLEMENTS' : 'REFERENCES'
        const targetFile = defFileByScipSymbol.get(rel.symbol) ?? null
        edges.push({
          edgeId: scipId('se', [rootReal, relPath, edgeRel, s.symbol, rel.symbol]),
          workspaceRoot: rootReal,
          sourceKind: 'symbol',
          sourceId: s.symbol,
          sourceFile: relPath,
          targetKind: 'symbol',
          targetId: targetFile ? `${targetFile}#${extractShortSymbolName(rel.symbol)}` : rel.symbol,
          targetFile,
          relation: edgeRel,
          weight: 0.9,
          line: null,
          col: null,
          origin: 'scip',
          metadata: { fromScipSymbol: s.symbol, toScipSymbol: rel.symbol },
        })
      }
    }
  }

  store.upsertScipSymbolsAndEdges(rootReal, symbols, edges)
  return {
    workspaceRoot: rootReal,
    documents: scip.documents.length,
    symbolsIndexed: symbols.length,
    edgesIndexed: edges.length,
  }
}

export interface SourcegraphHttpTransport {
  postJson(url: string, body: unknown, headers: Record<string, string>, timeoutMs: number): Promise<{
    status: number
    json: unknown
  }>
}

export interface SourcegraphSearchMatch {
  repository: string
  path: string
  line: number
  preview: string
}

export interface SourcegraphLocation {
  repository: string
  path: string
  line: number
  character: number
}

const defaultHttpTransport: SourcegraphHttpTransport = {
  async postJson(url, body, headers, timeoutMs) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const json = await resp.json().catch(() => ({}))
      return { status: resp.status, json }
    } finally {
      clearTimeout(timer)
    }
  },
}

export class SourcegraphClient {
  readonly endpoint: string
  private readonly accessToken?: string
  private readonly transport: SourcegraphHttpTransport
  private readonly timeoutMs: number

  constructor(opts: {
    endpoint: string
    accessToken?: string
    transport?: SourcegraphHttpTransport
    timeoutMs?: number
  }) {
    const clean = opts.endpoint.trim().replace(/\/+$/u, '')
    if (!clean) throw new Error('SourcegraphClient requires a non-empty endpoint URL')
    this.endpoint = clean
    this.accessToken = opts.accessToken?.trim() || undefined
    this.transport = opts.transport ?? defaultHttpTransport
    this.timeoutMs = Math.max(500, Math.floor(opts.timeoutMs ?? 10_000))
  }

  private async graphql(query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(this.accessToken ? { authorization: `token ${this.accessToken}` } : {}),
    }
    const { status, json } = await this.transport.postJson(
      `${this.endpoint}/.api/graphql`,
      { query, variables },
      headers,
      this.timeoutMs,
    )
    if (status < 200 || status >= 300) {
      throw new Error(`Sourcegraph GraphQL HTTP ${status}`)
    }
    const obj = (json && typeof json === 'object' ? json : {}) as {
      data?: Record<string, unknown>
      errors?: Array<{ message?: string }>
    }
    if (Array.isArray(obj.errors) && obj.errors.length > 0) {
      throw new Error(`Sourcegraph GraphQL error: ${obj.errors.map(e => e.message ?? 'unknown').join('; ')}`)
    }
    return obj.data ?? {}
  }

  async search(query: string, opts: { limit?: number } = {}): Promise<{ query: string; matches: SourcegraphSearchMatch[] }> {
    const gql = `query SearchCode($query: String!) {
      search(query: $query) {
        results {
          results {
            ... on FileMatch {
              repository { name }
              file { path }
              lineMatches { lineNumber preview }
            }
          }
        }
      }
    }`
    const data = await this.graphql(gql, { query })
    const searchObj = (data.search ?? {}) as { results?: { results?: Array<Record<string, unknown>> } }
    const rawResults = searchObj.results?.results ?? []
    const matches: SourcegraphSearchMatch[] = []
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 30)))

    for (const item of rawResults) {
      const repo = String((item.repository as { name?: unknown } | undefined)?.name ?? '')
      const filePath = String((item.file as { path?: unknown } | undefined)?.path ?? '')
      const lineMatches = Array.isArray(item.lineMatches) ? item.lineMatches : []
      for (const lm of lineMatches) {
        const rec = lm as { lineNumber?: unknown; preview?: unknown }
        matches.push({
          repository: repo,
          path: filePath,
          line: Number(rec.lineNumber ?? 0) + 1,
          preview: String(rec.preview ?? ''),
        })
        if (matches.length >= limit) return { query, matches }
      }
    }
    return { query, matches }
  }

  async getDefinition(opts: {
    repository: string
    rev?: string
    path: string
    line: number
    character: number
  }): Promise<SourcegraphLocation[]> {
    return this.queryLsifLocations('definitions', opts)
  }

  async getReferences(opts: {
    repository: string
    rev?: string
    path: string
    line: number
    character: number
  }): Promise<SourcegraphLocation[]> {
    return this.queryLsifLocations('references', opts)
  }

  private async queryLsifLocations(
    field: 'definitions' | 'references',
    opts: { repository: string; rev?: string; path: string; line: number; character: number },
  ): Promise<SourcegraphLocation[]> {
    const gql = `query LsifLocations($repo: String!, $rev: String!, $path: String!, $line: Int!, $char: Int!) {
      repository(name: $repo) {
        commit(rev: $rev) {
          blob(path: $path) {
            lsif {
              ${field}(line: $line, character: $char) {
                nodes {
                  resource { path repository { name } }
                  range { start { line character } }
                }
              }
            }
          }
        }
      }
    }`
    const data = await this.graphql(gql, {
      repo: opts.repository,
      rev: opts.rev ?? 'HEAD',
      path: opts.path,
      line: Math.max(0, opts.line - 1),
      char: Math.max(0, opts.character - 1),
    })
    const repoObj = data.repository as {
      commit?: { blob?: { lsif?: Record<string, { nodes?: Array<Record<string, unknown>> }> } }
    } | undefined
    const nodes = repoObj?.commit?.blob?.lsif?.[field]?.nodes ?? []
    return nodes.map((n) => {
      const resource = (n.resource ?? {}) as { path?: unknown; repository?: { name?: unknown } }
      const start = ((n.range ?? {}) as { start?: { line?: unknown; character?: unknown } }).start ?? {}
      return {
        repository: String(resource.repository?.name ?? opts.repository),
        path: String(resource.path ?? ''),
        line: Number(start.line ?? 0) + 1,
        character: Number(start.character ?? 0) + 1,
      }
    })
  }
}

export function createScipBridgeTools(opts: {
  getStore: () => CodeIntelStore
  getActiveWorkspaceRoot?: () => string | null
  defaultWorkspaceRoot?: string
  allowedWorkspaceRoots?: readonly string[]
  sourcegraphClient?: SourcegraphClient
}): readonly McpShapeTool[] {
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

  const checkGate = (toolName: string, root: string, input: Record<string, unknown>, ctx: unknown) => {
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

  type ToolMeta<I, O> = McpShapeTool<I, O> & Pick<
    CanonicalToolDescriptor<I, O>,
    'source' | 'category' | 'defaultPolicy' | 'sandboxRequirement' | 'replay' | 'groundingExtractor'
  >

  const scipIngestTool: ToolMeta<{ workspaceRoot?: string; indexPath: string }, ReturnType<typeof ingestScipIndex>> = {
    name: 'code_scip_index',
    description: 'Ingest a local .scip (binary protobuf or JSON) index into CodeIntelStore for cross-file symbol & reference resolution.',
    readOnly: true,
    source: 'pack:coding',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'seatbelt_ro',
    replay: 'safe',
    groundingExtractor: (args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: `code_scip_index:${args.indexPath}`, summary: `symbols=${res.symbolsIndexed};edges=${res.edgesIndexed}` },
    ],
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      indexPath: z.string().trim().min(1),
    }).strict(),
    execute(input, ctx) {
      const root = resolveRoot(input.workspaceRoot)
      checkGate('code_scip_index', root, input as unknown as Record<string, unknown>, ctx)
      const safeIndexPath = resolveSafeRepoPath(root, input.indexPath)
      const store = ((ctx && typeof ctx === 'object' ? (ctx as { codeIntelStore?: CodeIntelStore }).codeIntelStore : undefined)
        ?? opts.getStore())
      return ingestScipIndex(root, readFileSync(safeIndexPath), store)
    },
  }

  const sourcegraphQueryTool: ToolMeta<{
    action: 'search' | 'definition' | 'references'
    query?: string
    repository?: string
    rev?: string
    path?: string
    line?: number
    character?: number
    endpoint?: string
    limit?: number
  }, unknown> = {
    name: 'code_sourcegraph_query',
    description: 'Query an optional Sourcegraph endpoint (or injected SourcegraphClient) for remote code search, definitions, or references.',
    readOnly: true,
    source: 'pack:coding',
    category: 'read',
    defaultPolicy: 'require_approval',
    sandboxRequirement: 'seatbelt_ro',
    replay: 'safe',
    inputSchema: z.object({
      action: z.enum(['search', 'definition', 'references']),
      query: z.string().trim().min(1).optional(),
      repository: z.string().trim().min(1).optional(),
      rev: z.string().trim().min(1).optional(),
      path: z.string().trim().min(1).optional(),
      line: z.number().int().min(1).optional(),
      character: z.number().int().min(1).optional(),
      endpoint: z.string().url().optional(),
      limit: z.number().int().min(1).max(200).optional(),
    }).strict(),
    async execute(input, ctx) {
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as { sourcegraphClient?: SourcegraphClient }
      const client = rec.sourcegraphClient
        ?? opts.sourcegraphClient
        ?? (input.endpoint ? new SourcegraphClient({ endpoint: input.endpoint }) : undefined)
      if (!client) {
        return { ok: false, error: 'SourcegraphClient is not configured (provide endpoint or SourcegraphClient)' }
      }
      if (input.action === 'search') {
        if (!input.query) throw new Error('query is required for action=search')
        return { ok: true, ...(await client.search(input.query, { limit: input.limit })) }
      }
      if (!input.repository || !input.path || input.line === undefined || input.character === undefined) {
        throw new Error('repository, path, line, and character are required for definition/references')
      }
      const locs = input.action === 'definition'
        ? await client.getDefinition({ repository: input.repository, rev: input.rev, path: input.path, line: input.line, character: input.character })
        : await client.getReferences({ repository: input.repository, rev: input.rev, path: input.path, line: input.line, character: input.character })
      return { ok: true, locations: locs }
    },
  }

  return [
    scipIngestTool as McpShapeTool,
    sourcegraphQueryTool as McpShapeTool,
  ]
}
