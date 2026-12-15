import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import {
  codingPack,
  createCodingPack,
  encodeScipProtobuf,
  ingestScipIndex,
  parseFileAst,
  resolveDefaultTreeSitterWasmPath,
  SCIP_ROLE_DEFINITION,
  SCIP_ROLE_READ_ACCESS,
  SourcegraphClient,
  SymbolGraphEngine,
  CodeTrigramIndex,
  type SourcegraphHttpTransport,
} from '../../packs/coding/index.ts'
import { researchPack } from '../../packs/research/index.ts'
import { SystemClock } from '../clock.ts'
import { wireCoreSubsystems } from '../bootstrap/wiring.ts'
import { CodeIntelStore } from '../storage/code-intel-store.ts'
import { migrate } from '../storage/migrate.ts'
import { applyUnifiedSchemaModules, MIGRATIONS } from '../storage/migrations/index.ts'
import { Store } from '../storage/store.ts'
import { UnifiedToolPlane } from '../tools/registry.ts'

function isolatedGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'M7 Tester',
      GIT_AUTHOR_EMAIL: 'm7@example.com',
      GIT_COMMITTER_NAME: 'M7 Tester',
      GIT_COMMITTER_EMAIL: 'm7@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

describe('M7: Physical Vector Deletion, Migration 041 & Vectorless Code Intelligence', () => {
  it('1. physically removes vector/embedder files and drops kb_vectors in migration 041 while creating code-intel & M8 KB tables', (t) => {
    assert.equal(existsSync(join(process.cwd(), 'core/knowledge/sqlite-vec-store.ts')), false)
    assert.equal(existsSync(join(process.cwd(), 'core/knowledge/apple-nl-embedder.ts')), false)
    assert.equal(existsSync(join(process.cwd(), 'core/knowledge/nl-embed.swift')), false)

    const dir = mkdtempSync(join(tmpdir(), 'm7-mig-041-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const db = new DatabaseSync(join(dir, 'upgrade.sqlite'))
    t.after(() => db.close())

    const pre041 = MIGRATIONS.filter(m => Number(m.id.slice(0, 3)) < 41)
    migrate(db, pre041)
    db.exec('CREATE TABLE kb_vectors (doc_id TEXT PRIMARY KEY, dim INTEGER NOT NULL);')
    assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='kb_vectors'").get())

    migrate(db, MIGRATIONS)
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='kb_vectors'").get(), undefined)

    for (const table of [
      'code_files',
      'code_files_fts',
      'code_symbols',
      'code_edges',
      'code_index_meta',
      'kb_brain_notes',
      'kb_claim_sources',
      'kb_query_rewrites',
      'kb_doc2query',
    ]) {
      assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table), `Missing table ${table}`)
    }

    // applyUnifiedSchemaModules is idempotent on migrated DB
    applyUnifiedSchemaModules(db)
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='kb_vectors'").get(), undefined)
  })

  it('2. CodeTrigramIndex performs incremental dirty-file checks (mtime/size/sha256), FTS5 trigram search, exact verification & deletion pruning', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm7-trigram-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    mkdirSync(join(dir, 'src'), { recursive: true })

    const limiterPath = join(dir, 'src', 'rate-limiter.ts')
    const helperPath = join(dir, 'src', 'helper.ts')
    writeFileSync(limiterPath, 'export function enforceRateLimit(tenant: string) {\n  return tenant.length > 0 ? 120 : 0\n}\n', 'utf8')
    writeFileSync(helperPath, 'export const DEFAULT_BURST = 60\n', 'utf8')

    const store = new CodeIntelStore(':memory:')
    t.after(() => store.close())
    const trigram = new CodeTrigramIndex({ store })

    // First index: indexes both files
    const r1 = trigram.indexWorkspace(dir)
    assert.equal(r1.indexed, 2)
    assert.equal(r1.totalFiles, 2)

    // Second index with untouched mtime/size: skips at stat check
    const r2 = trigram.indexWorkspace(dir)
    assert.equal(r2.indexed, 0)
    assert.equal(r2.skippedStatUnchanged, 2)

    // Touch mtime without changing content: skips FTS rewrite via sha256 match
    const future = new Date(Date.now() + 5_000)
    utimesSync(limiterPath, future, future)
    const r3 = trigram.indexWorkspace(dir)
    assert.equal(r3.indexed, 0)
    assert.equal(r3.skippedHashUnchanged, 1)

    // FTS5 trigram search + exact line/col verification
    const hitRes = trigram.search(dir, { query: 'enforceRateLimit', caseSensitive: true })
    assert.equal(hitRes.engine, 'fts5_trigram')
    assert.equal(hitRes.count, 1)
    assert.equal(hitRes.matches[0]?.path, 'src/rate-limiter.ts')
    assert.equal(hitRes.matches[0]?.line, 1)
    assert.equal(hitRes.matches[0]?.col, 17)

    // < 3-char fallback
    const shortRes = trigram.search(dir, { query: '60' })
    assert.equal(shortRes.engine, 'sql_instr')
    assert.equal(shortRes.count, 1)
    assert.equal(shortRes.matches[0]?.path, 'src/helper.ts')

    // Modify & delete incrementally
    writeFileSync(limiterPath, 'export function enforceRateLimitV2(tenant: string) {\n  return 240\n}\n', 'utf8')
    unlinkSync(helperPath)
    const r4 = trigram.indexWorkspace(dir)
    assert.equal(r4.indexed, 1)
    assert.equal(r4.removed, 1)
    assert.equal(trigram.search(dir, { query: 'DEFAULT_BURST', autoIndex: false }).count, 0)
    assert.equal(trigram.search(dir, { query: 'enforceRateLimitV2', autoIndex: false }).count, 1)
  })

  it('3. SymbolGraphEngine enforces explicit WASM failure when requireWasm=true, extracts cross-file AST/Git co-change edges, and ranks repo_map with PPR', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm7-symgraph-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    mkdirSync(join(dir, 'src'), { recursive: true })

    // Verify web-tree-sitter.wasm runtime exists and requireWasm fails clearly without grammar/valid binary
    assert.ok(existsSync(resolveDefaultTreeSitterWasmPath()))
    await assert.rejects(
      () => parseFileAst('src/a.ts', 'export function foo() {}', { requireWasm: true }),
      /WASM tree-sitter grammar required/i,
    )
    const bogusGrammar = join(dir, 'bogus.wasm')
    writeFileSync(bogusGrammar, 'not-wasm', 'utf8')
    await assert.rejects(
      () => parseFileAst('src/a.ts', 'export function foo() {}', {
        requireWasm: true,
        wasmBinaryPath: join(dir, 'missing-runtime.wasm'),
        wasmGrammars: { typescript: bogusGrammar },
      }),
      /WASM runtime binary not found/i,
    )

    isolatedGit(dir, ['init', '-b', 'main'])
    writeFileSync(join(dir, 'src', 'tokens.ts'), 'export function verifyToken(raw: string): boolean {\n  return raw.startsWith("tok_")\n}\n', 'utf8')
    writeFileSync(join(dir, 'src', 'auth.ts'), "import { verifyToken } from './tokens.ts'\nexport function authenticate(hdr: string) {\n  return verifyToken(hdr)\n}\n", 'utf8')
    writeFileSync(join(dir, 'src', 'docs-note.py'), 'def check_health():\n    return True\n', 'utf8')
    isolatedGit(dir, ['add', '.'])
    isolatedGit(dir, ['commit', '-m', 'init core auth'])

    // Co-change commit touching tokens.ts and ops-config.ts together
    writeFileSync(join(dir, 'src', 'ops-config.ts'), 'export const TOKEN_TTL_MS = 60_000\n', 'utf8')
    writeFileSync(join(dir, 'src', 'tokens.ts'), 'export function verifyToken(raw: string): boolean {\n  return raw.length > 4 && raw.startsWith("tok_")\n}\n', 'utf8')
    isolatedGit(dir, ['add', 'src/ops-config.ts', 'src/tokens.ts'])
    isolatedGit(dir, ['commit', '-m', 'chore: update token policy & config together'])

    const store = new CodeIntelStore(':memory:')
    t.after(() => store.close())
    const graph = new SymbolGraphEngine({ store })
    const idxStats = await graph.indexWorkspace(dir)
    assert.ok(idxStats.filesIndexed >= 4)
    assert.ok(idxStats.symbolsCount >= 4)
    assert.ok(idxStats.coChangeEdges >= 2)

    const defs = await graph.goToDefinition(dir, { symbol: 'verifyToken', autoIndex: false })
    assert.equal(defs.definitions[0]?.relPath, 'src/tokens.ts')
    assert.equal(defs.definitions[0]?.kind, 'function')

    const refs = await graph.findReferences(dir, { symbol: 'verifyToken', autoIndex: false })
    assert.ok(refs.references.some(r => r.path === 'src/auth.ts' && r.relation === 'CALLS'))

    const impact = await graph.impactAnalysis(dir, { target: 'src/tokens.ts', autoIndex: false })
    assert.ok(impact.impacted.some(i => i.path === 'src/auth.ts' && i.reasons.some(r => r.startsWith('IMPORTS') || r.startsWith('CALLS'))))
    assert.ok(impact.impacted.some(i => i.path === 'src/ops-config.ts' && i.reasons.includes('FILE_CHANGES_WITH(git_cochange)')))

    const map = await graph.repoMapPpr(dir, { focusFiles: ['src/tokens.ts'], autoIndex: false })
    assert.equal(map.rankedByPpr, true)
    assert.equal(map.files[0]?.path, 'src/tokens.ts')
    assert.ok(map.files[0]!.coChangedWith.some(c => c.path === 'src/ops-config.ts'))
  })

  it('4. scip-bridge ingests binary .scip protobuf & JSON indexes and queries SourcegraphClient offline via mock HTTP transport', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm7-scip-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src', 'billing.ts'), 'export interface BillingPort { charge(): void }\n', 'utf8')
    writeFileSync(join(dir, 'src', 'stripe.ts'), 'export class StripeBilling { charge() {} }\n', 'utf8')

    const scipBytes = encodeScipProtobuf({
      metadata: {
        projectRoot: `file://${dir}`,
        toolInfo: { name: 'scip-typescript', version: '0.3.0' },
      },
      documents: [
        {
          relativePath: 'src/billing.ts',
          language: 'typescript',
          occurrences: [
            { range: [0, 17, 0, 28], symbol: 'scip-ts npm pkg 1.0 src/`billing.ts`/BillingPort#', symbolRoles: SCIP_ROLE_DEFINITION },
          ],
          symbols: [
            { symbol: 'scip-ts npm pkg 1.0 src/`billing.ts`/BillingPort#', displayName: 'BillingPort', documentation: ['Port for billing'] },
          ],
        },
        {
          relativePath: 'src/stripe.ts',
          language: 'typescript',
          occurrences: [
            { range: [0, 13, 0, 26], symbol: 'scip-ts npm pkg 1.0 src/`stripe.ts`/StripeBilling#', symbolRoles: SCIP_ROLE_DEFINITION },
            { range: [0, 27, 0, 38], symbol: 'scip-ts npm pkg 1.0 src/`billing.ts`/BillingPort#', symbolRoles: SCIP_ROLE_READ_ACCESS },
          ],
          symbols: [
            {
              symbol: 'scip-ts npm pkg 1.0 src/`stripe.ts`/StripeBilling#',
              displayName: 'StripeBilling',
              relationships: [{ symbol: 'scip-ts npm pkg 1.0 src/`billing.ts`/BillingPort#', isImplementation: true }],
            },
          ],
        },
      ],
    })
    writeFileSync(join(dir, 'index.scip'), scipBytes)

    const store = new CodeIntelStore(':memory:')
    t.after(() => store.close())
    const ingestRes = ingestScipIndex(dir, scipBytes, store)
    assert.equal(ingestRes.documents, 2)
    assert.equal(ingestRes.symbolsIndexed, 2)
    assert.ok(ingestRes.edgesIndexed >= 4)

    const pack = createCodingPack({ defaultWorkspaceRoot: dir, allowedWorkspaceRoots: [dir], codeIntelStore: store })
    const plane = new UnifiedToolPlane()
    plane.registerMany(pack.tools as never)

    const defOut = await plane.invoke('code_go_to_definition', { symbol: 'BillingPort' }, { runId: 'm7-test-run', owner: 'owner', sandboxed: true, sandboxRequirement: 'seatbelt_ro' }) as { definitions: Array<{ relPath: string; source: string }> }
    assert.equal(defOut.definitions[0]?.relPath, 'src/billing.ts')
    assert.equal(defOut.definitions[0]?.source, 'scip')

    const scipToolOut = await plane.invoke('code_scip_index', { indexPath: 'index.scip' }, { runId: 'm7-test-run', owner: 'owner', sandboxed: true, sandboxRequirement: 'seatbelt_ro' }) as { symbolsIndexed: number }
    assert.equal(scipToolOut.symbolsIndexed, 2)

    // Offline SourcegraphClient via mock HTTP transport
    const seenAuth: string[] = []
    const mockTransport: SourcegraphHttpTransport = {
      async postJson(_url, body, headers) {
        if (headers.authorization) seenAuth.push(headers.authorization)
        const gql = String((body as { query?: string }).query ?? '')
        if (gql.includes('SearchCode')) {
          return {
            status: 200,
            json: {
              data: {
                search: {
                  results: {
                    results: [{
                      repository: { name: 'github.com/acme/repo' },
                      file: { path: 'src/billing.ts' },
                      lineMatches: [{ lineNumber: 0, preview: 'export interface BillingPort' }],
                    }],
                  },
                },
              },
            },
          }
        }
        return {
          status: 200,
          json: {
            data: {
              repository: {
                commit: {
                  blob: {
                    lsif: {
                      definitions: {
                        nodes: [{
                          resource: { path: 'src/billing.ts', repository: { name: 'github.com/acme/repo' } },
                          range: { start: { line: 0, character: 17 } },
                        }],
                      },
                    },
                  },
                },
              },
            },
          },
        }
      },
    }

    const sg = new SourcegraphClient({ endpoint: 'https://sourcegraph.local', accessToken: 'sgp_test', transport: mockTransport })
    const sgRes = await plane.invoke(
      'code_sourcegraph_query',
      { action: 'search', query: 'BillingPort' },
      { owner: 'owner', sandboxed: true, sandboxRequirement: 'seatbelt_ro', sourcegraphClient: sg } as never,
    ) as { ok: boolean; matches: Array<{ path: string; line: number }> }
    assert.equal(sgRes.ok, true)
    assert.equal(sgRes.matches[0]?.path, 'src/billing.ts')
    assert.equal(sgRes.matches[0]?.line, 1)
    assert.equal(seenAuth[0], 'token sgp_test')

    const sgDef = await sg.getDefinition({ repository: 'github.com/acme/repo', path: 'src/stripe.ts', line: 1, character: 30 })
    assert.equal(sgDef[0]?.path, 'src/billing.ts')
    assert.equal(sgDef[0]?.line, 1)
  })

  it('5. wireCoreSubsystems binds CodeIntelStore and refreshes code-intel automatically on WorkspaceContextManager switch', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'm7-wiring-ws-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const repoA = join(dir, 'repo-a')
    mkdirSync(join(repoA, 'src'), { recursive: true })
    writeFileSync(join(repoA, 'src', 'service.ts'), 'export function handleWorkspaceRefresh() { return 42 }\n', 'utf8')

    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())

    const wired = await wireCoreSubsystems({
      options: {
        connectors: {},
        capabilities: [],
        clock: new SystemClock(),
        dbPath: join(dir, 'state.sqlite'),
        apiPort: 0,
        packs: [codingPack, researchPack],
        knowledge: { baseDir: join(dir, 'brains') },
      },
      config: undefined,
      store,
      ownerForKnowledge: 'owner',
    })
    t.after(async () => {
      await wired.disposePackBindings()
      wired.dualBrain.close()
    })

    // All new code-intel tools are present on codingPack without duplicate names
    const toolNames = codingPack.tools.map(tl => tl.name)
    for (const expected of ['code_search_trigram', 'code_go_to_definition', 'code_find_references', 'code_impact_analysis', 'repo_map', 'code_scip_index', 'code_sourcegraph_query']) {
      assert.equal(toolNames.filter(n => n === expected).length, 1, `Expected exactly 1 '${expected}' tool`)
    }

    await wired.workspaceContextManager.setActiveWorkspace(repoA)
    const stats = wired.codeIntelStore.getStats(repoA)
    assert.equal(stats.fileCount, 1)
    assert.ok(stats.symbolCount >= 1)

    const defs = wired.codeIntelStore.findDefinitions(repoA, 'handleWorkspaceRefresh')
    assert.equal(defs[0]?.relPath, 'src/service.ts')
  })
})
