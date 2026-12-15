import { inspectBoundaries } from './architecture-boundaries.ts'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, it } from 'node:test'
import ts from 'typescript'

const REPO_ROOT = process.cwd()

function walkFiles(relDir: string, exts: readonly string[]): string[] {
  const absDir = join(REPO_ROOT, relDir)
  if (!existsSync(absDir)) return []
  const out: string[] = []
  const stack = [absDir]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (
        entry.name === 'node_modules'
        || entry.name === '.git'
        || entry.name === '.build'
        || entry.name === 'archive'
      ) {
        continue
      }
      const absPath = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(absPath)
      } else if (exts.some(ext => entry.name.endsWith(ext))) {
        out.push(relative(REPO_ROOT, absPath).replace(/\\/gu, '/'))
      }
    }
  }
  return out.sort()
}

function countLines(relPath: string): number {
  const content = readFileSync(join(REPO_ROOT, relPath), 'utf8')
  if (!content) return 0
  return content.split('\n').length - (content.endsWith('\n') ? 1 : 0)
}

// Zero legacy LOC exemptions: every source file across core/, packs/, and Swift client must be < 800 LOC.
const MAX_LEGACY_LOC: Readonly<Record<string, number>> = {}

describe('Architectural Invariants', () => {
  it('0. loads core/main.ts and constructs an isolated engine instance cleanly without broken symbols', async () => {
    const { VirtualClock } = await import('../clock.ts')
    const mainMod = await import('../main.ts')
    assert.equal(typeof mainMod.createEngine, 'function')
    assert.equal(typeof mainMod.createSuperAgentDaemon, 'function')
    const engine = mainMod.createEngine({
      dbPath: ':memory:',
      clock: new VirtualClock(0),
      packs: [],
      capabilities: [],
      connectors: {},
      apiPort: 0,
    })
    assert.equal(typeof engine.start, 'function')
    assert.equal(typeof engine.stop, 'function')
    assert.equal(typeof engine.delegationCoordinator, 'function')
    assert.equal(typeof engine.proactiveArbitrator, 'function')
  })

  it('keeps schema changes, claim access and loop mutations in their owning modules', () => {
    const violations: string[] = []
    const files = [...walkFiles('core', ['.ts']), ...walkFiles('packs', ['.ts'])]
      .filter(path => !path.startsWith('core/test/') && !path.startsWith('core/storage/migrations/'))
    for (const path of files) {
      const isLedger = path === 'core/proactivity/unified-loops.ts' || path.startsWith('core/proactivity/loop-ledger/')
      const isClaims = path === 'core/knowledge/claims-store.ts' || path.startsWith('core/knowledge/claims-store/')
      const source = readFileSync(join(REPO_ROOT, path), 'utf8')
      const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
      function inspect(node: ts.Node): void {
        if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
          const value = ts.isTemplateExpression(node) ? node.getText(file) : node.text
          const ddl = /\b(?:CREATE\s+(?:(?:TEMP(?:ORARY)?|UNIQUE|VIRTUAL)\s+)*|(?:ALTER|DROP)\s+)(?:TABLE|INDEX|VIEW|TRIGGER)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?[\w"`$]/iu
          const loopWrite = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(?:main\.)?["`\[]?open_loops\b/iu
          if (ddl.test(value) || (!isClaims && /\bkb_claims\b/iu.test(value)) || (!isLedger && loopWrite.test(value))) {
            violations.push(path + ':' + (file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1))
          }
        }
        ts.forEachChild(node, inspect)
      }
      inspect(file)
    }
    assert.deepEqual(violations, [])
  })

  it('keeps page-index queries and knowledge directory searches behind MemoryRouter', () => {
    const configPath = join(REPO_ROOT, 'core/tsconfig.json')
    const config = ts.readConfigFile(configPath, ts.sys.readFile)
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, join(REPO_ROOT, 'core'))
    const roots = parsed.fileNames.filter(path => !path.includes('/core/test/'))
    const program = ts.createProgram(roots, parsed.options)
    const checker = program.getTypeChecker()
    const violations: string[] = []
    for (const source of program.getSourceFiles()) {
      const path = relative(REPO_ROOT, source.fileName)
      if (source.isDeclarationFile || path.startsWith('node_modules/') || path.startsWith('core/knowledge/memory/')) continue
      function inspect(node: ts.Node): void {
        if (ts.isClassDeclaration(node) && node.name?.text === 'DualBrainKB') {
          for (const member of node.members) {
            if (member.name && ['search','brief','assembleTaskBrief'].includes(member.name.getText(source))) violations.push(path)
          }
        }
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
            ['grep','navigate','brief','search'].includes(node.expression.name.text)) {
          const decl = checker.getResolvedSignature(node)?.declaration
          const parent = decl?.parent
          if (parent && ts.isClassDeclaration(parent) && ['PageIndex','DualBrainKB'].includes(parent.name?.text ?? '')) {
            violations.push(path + ':' + (source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1))
          }
        }
        ts.forEachChild(node, inspect)
      }
      inspect(source)
    }
    assert.deepEqual(violations, [])
  })

  it('keeps perception in the Core test, runtime and migration boundaries', () => {
    for (const path of ['perception-core/package.json', 'perception-core/tsconfig.json', 'core/perception/index.ts',
      'core/perception/cli.ts', 'core/perception/mcp/server.ts', 'core/perception/model/adapters.ts']) {
      assert.equal(existsSync(join(REPO_ROOT, path)), false, path)
    }
  })

  it('2. forbids DatabaseSync, core/storage/* imports, and .rawDb in packs/, and `as unknown as { db` bypasses outside core/storage/**', () => {
    const packFiles = walkFiles('packs', ['.ts'])
    const packViolations: string[] = []
    for (const relPath of packFiles) {
      const content = readFileSync(join(REPO_ROOT, relPath), 'utf8')
      if (/\bnode:sqlite\b|\bDatabaseSync\b|core\/storage\/|\.rawDb\b|as\s+unknown\s+as\s*\{\s*db\b/u.test(content)) {
        packViolations.push(relPath)
      }
    }
    assert.deepEqual(packViolations, [], `Forbidden SQLite/core-storage/.rawDb bypass in packs:\n${packViolations.join('\n')}`)

    const coreFiles = walkFiles('core', ['.ts']).filter(
      p => !p.startsWith('core/test/') && !p.startsWith('core/storage/'),
    )
    const castViolations: string[] = []
    for (const relPath of coreFiles) {
      const content = readFileSync(join(REPO_ROOT, relPath), 'utf8')
      if (/as\s+unknown\s+as\s*\{\s*db\b/u.test(content)) {
        castViolations.push(relPath)
      }
    }
    assert.deepEqual(castViolations, [], `Forbidden db cast bypass in core:\n${castViolations.join('\n')}`)
  })

  it('3. enforces < 800 LOC on all modular/new files and shrink-only caps on MAX_LEGACY_LOC', () => {
    const allSourceFiles = [
      ...walkFiles('core', ['.ts']).filter(p => !p.startsWith('core/test/')),
      ...walkFiles('packs', ['.ts']),
      ...walkFiles('clients/supamec-mac/Sources', ['.swift']),
      ...walkFiles('clients/supamec-mac/host', ['.swift']),
    ]
    const strictDirs = [
      'core/api/',
      'core/bootstrap/',
      'core/runtime/sandbox/',
      'core/knowledge/curator/',
      'core/harness/runner/',
      'core/harness/store/',
      'core/chief/',
      'core/knowledge/memory/',
      'packs/voice/',
      'core/perception/',
      'clients/supamec-mac/Sources/SupaMecClient/Stores/',
      'clients/supamec-mac/Sources/',
      'clients/supamec-mac/host/',
    ]
    const violations: string[] = []
    for (const relPath of allSourceFiles) {
      const lines = countLines(relPath)
      const cap = MAX_LEGACY_LOC[relPath]
      if (cap !== undefined) {
        if (lines > cap) {
          violations.push(`${relPath}: ${lines} LOC exceeds legacy cap ${cap}`)
        }
        continue
      }
      if (strictDirs.some(dir => relPath.startsWith(dir)) || lines >= 800) {
        if (lines >= 800) {
          violations.push(`${relPath}: ${lines} LOC must be < 800`)
        }
      }
    }
    assert.deepEqual(violations, [], `LOC budget violations:\n${violations.join('\n')}`)
  })

  it('4. uses the current product name in active sources outside compatibility and migrations', () => {
    const directories = ['core', 'packs', 'clients/supamec-mac', 'config', 'scripts', 'launchd', 'resources']
    const extensions = ['.ts', '.tsx', '.js', '.cjs', '.mjs', '.swift', '.sh', '.bash', '.py', '.sql', '.template', '.yaml', '.yml', '.plist', '.json', '.html', '.css']
    const compatibility = new Set([
      'core/bootstrap/legacy-compat.ts',
      'core/storage/legacy-state-migration.ts',
      'core/workspace/worktree-migration.ts',
      'core/legacy-ref-migration.ts',
      'clients/supamec-mac/Sources/SupaMecClient/DesktopMigration.swift',
    ])
    // The gateway owns these public environment names. Its credentials must also be
    // stripped at process boundaries, where the match covers the gateway family.
    const externalGateway = /\bAIU_GATEWAY_(?:API_KEY\b|BASE_URL\b)|(?:\^|\|)AIU_GATEWAY_(?=\)?\/i)/gu
    const retiredNames = /AIU_|x-aiu-|aiu[-_]spy|aiu-placeholder-|\.aiu-worktrees\b|AiuPaths|pachat|(?:^|['"\/`~])\.superagent\b|\.supamec\/v2\b|['"]\.supamec['"]\s*,\s*['"]v2['"]/iu
    const files = [...directories.flatMap(dir => walkFiles(dir, extensions)), 'package.json', 'package-lock.json']
    const violations: string[] = []
    for (const file of files) {
      if (/(?:^|\/)(?:test|tests)(?:\/|$)/iu.test(file)
        || file.startsWith('core/storage/migrations/') || compatibility.has(file)) continue
      if (retiredNames.test(file)) violations.push(file)
      const lines = readFileSync(join(REPO_ROOT, file), 'utf8').split('\n')
      for (const [index, line] of lines.entries()) {
        if (retiredNames.test(line.replace(externalGateway, ''))) violations.push(`${file}:${index + 1}: ${line.trim()}`)
      }
    }
    assert.deepEqual(violations, [], `Retired product names found:\n${violations.join('\n')}`)
  })

  it('5. enforces core de-businessification: zero Feishu/ByteDance literals or pack imports in non-test core/**/*.ts', () => {
    const coreFiles = walkFiles('core', ['.ts']).filter(p => !p.startsWith('core/test/'))
    const businessLiteralRe = /feishu|larkx|lark-cli|larksuite|larkoffice|bytedance|bytedcli|codebase|oncall|bpm|aiden|astra/iu
    const forbiddenPackImportRe = /packs\/(?:feishu|bytedance)\b/iu
    const violations: string[] = []
    for (const relPath of coreFiles) {
      const content = readFileSync(join(REPO_ROOT, relPath), 'utf8')
      const lines = content.split('\n')
      const isHistoricalMigration = relPath.startsWith('core/storage/migrations/')
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!
        if (forbiddenPackImportRe.test(line)) {
          violations.push(`${relPath}:${i + 1}: forbidden pack import: ${line.trim()}`)
        }
        if (!isHistoricalMigration && businessLiteralRe.test(line)) {
          violations.push(`${relPath}:${i + 1}: business literal: ${line.trim()}`)
        }
      }
    }
    assert.deepEqual(violations, [], `Core de-businessification violations found:\n${violations.join('\n')}`)
  })

  it('6. keeps runtime state per instance and crosses the Pack boundary only through the SDK and composition root', () => {
    const sources = ['core', 'packs', 'scripts'].flatMap(dir => walkFiles(dir, ['.ts', '.mjs', '.js']))
      .filter(file => !file.startsWith('core/test/'))
    const violations = sources.flatMap(file => inspectBoundaries(file, readFileSync(join(REPO_ROOT, file), 'utf8')))
    assert.deepEqual(violations, [])
  })

  it('recognizes indirect source paths, type imports, re-exports, and wrapped module state', () => {
    for (const sample of [
      "const key = '../pa' + 'cks'; import(key + '/example.ts')",
      "const url = pathToFileURL(resolve(root, '..', 'packs', name)); import(url.href)",
      "export * from '../packs/example.ts'",
      "type Example = import('../packs/example.ts').Example",
      "const state = (new globalThis.Map() as ReadonlyMap<string, string>)",
      "if (enabled) { const config = { state: new Map() } }",
      "const path = '../packs/private.ts'; function local(path) { return path }; import(path)",
    ]) assert.ok(inspectBoundaries('core/example.ts', sample).length, sample)
    assert.ok(inspectBoundaries('packs/example.ts', "export * from '../core/storage/store.ts'").length)
    assert.deepEqual(inspectBoundaries('packs/example.ts', "export * from '../core/sdk/index.ts'"), [])
    assert.deepEqual(inspectBoundaries('core/example.ts', "if (resource === 'packs') list()"), [])
  })

  it('7. excludes legacy web clients and unifies CJK FTS segmentation on perception-core', () => {
    assert.equal(
      existsSync(join(REPO_ROOT, 'clients/supamec-desk')),
      false,
      'The native client is the only shipped desktop client',
    )
    assert.equal(existsSync(join(REPO_ROOT, 'archive/supamec-desk')), false)
    const coreCjk = readFileSync(join(REPO_ROOT, 'core/knowledge/cjk-fts.ts'), 'utf8')
    assert.equal(
      /new\s+Intl\.Segmenter/u.test(coreCjk),
      false,
      'core/knowledge/cjk-fts.ts must reuse perception-core CJK segmenter instead of duplicating Intl.Segmenter',
    )
    assert.match(coreCjk, /perception\/indexing\/cjk-fts\.ts/u)
  })

  it('8. enforces Three-Tier Regex Constitution (zero Tier C cognitive regexes in Chief routing/stages), explicit DI (no WeakMap service locators), and single-source presence state machine', () => {
    const tierCZeroRegexChiefFiles = [
      'core/chief/agent.ts',
      'core/chief/host-facts.ts',
      'core/chief/intent-router.ts',
      'core/chief/lexicon-match.ts',
      'core/chief/stage-types.ts',
      'core/chief/tools.ts',
      'core/chief/tools/antigravity-delegation-tools.ts',
      'core/chief/tools/harness-tools.ts',
      ...walkFiles('core/chief/stages', ['.ts']),
    ]
    const regexViolations: string[] = []
    for (const relPath of tierCZeroRegexChiefFiles) {
      const lines = readFileSync(join(REPO_ROOT, relPath), 'utf8').split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        const trimmed = lines[i]!.trim()
        if (
          !trimmed
          || trimmed.startsWith('//')
          || trimmed.startsWith('*')
          || trimmed.startsWith('/*')
          || trimmed.startsWith('import ')
          || trimmed.startsWith('export ')
        ) {
          continue
        }
        const withoutStrings = trimmed.replace(/(['"`])(?:\\.|(?!\1).)*\1/gu, '')
        if (/\bnew\s+RegExp\b/u.test(withoutStrings) || /\/[^/*\s][^/\n]*\/[dgimsuvy]*/u.test(withoutStrings)) {
          regexViolations.push(`${relPath}:${i + 1}: ${trimmed}`)
        }
      }
    }
    assert.deepEqual(
      regexViolations,
      [],
      `Tier C cognitive/orchestration Chief modules must contain zero regexes:\n${regexViolations.join('\n')}`,
    )

    const noWeakMapLocatorFiles = [
      ...walkFiles('core/proactivity', ['.ts']),
      ...walkFiles('core/knowledge/evolution', ['.ts']),
      ...walkFiles('core/api', ['.ts']),
    ]
    const weakMapViolations: string[] = []
    for (const relPath of noWeakMapLocatorFiles) {
      const content = readFileSync(join(REPO_ROOT, relPath), 'utf8')
      if (/\bnew\s+WeakMap\b/u.test(content)) {
        weakMapViolations.push(relPath)
      }
    }
    assert.deepEqual(
      weakMapViolations,
      [],
      `Global WeakMap service locators are banned in proactivity/evolution/api (use explicit DI):\n${weakMapViolations.join('\n')}`,
    )

    for (const bridgeFile of ['core/proactivity/perception-bridge.ts', 'core/proactivity/perception-bridge-helpers.ts']) {
      const content = readFileSync(join(REPO_ROOT, bridgeFile), 'utf8')
      assert.equal(
        /\bmicWatchByOwner\b|\bfocusWatchByOwner\b/u.test(content),
        false,
        `${bridgeFile} must delegate presence & release boundaries to perception-core single source of truth`,
      )
    }
  })

  it('9. bans Symbol.for/Object.defineProperty DI locators, bans raw SQL .rawDb.prepare/.exec in api/bootstrap/chief, and bans upward REPO_ROOT_DIR packs resolution in bootstrap', () => {
    const coreNonTestFiles = walkFiles('core', ['.ts']).filter(p => !p.startsWith('core/test/'))
    const symbolLocatorViolations: string[] = []
    for (const relPath of coreNonTestFiles) {
      const content = readFileSync(join(REPO_ROOT, relPath), 'utf8')
      if (/Symbol\.for\s*\(\s*['"`]supamec\.di\./u.test(content)) {
        symbolLocatorViolations.push(relPath)
      }
    }
    assert.deepEqual(
      symbolLocatorViolations,
      [],
      `Hidden Symbol.for('supamec.di.*') service locators are banned (use typed Store fields & explicit DI):\n${symbolLocatorViolations.join('\n')}`,
    )

    const rawSqlProtectedFiles = [
      ...walkFiles('core/api', ['.ts']),
      ...walkFiles('core/bootstrap', ['.ts']),
      ...walkFiles('core/chief', ['.ts']),
    ]
    const rawSqlViolations: string[] = []
    for (const relPath of rawSqlProtectedFiles) {
      const lines = readFileSync(join(REPO_ROOT, relPath), 'utf8').split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        if (/\.rawDb\s*\.\s*(?:prepare|exec)\b/u.test(lines[i]!)) {
          rawSqlViolations.push(`${relPath}:${i + 1}: ${lines[i]!.trim()}`)
        }
      }
    }
    assert.deepEqual(
      rawSqlViolations,
      [],
      `Raw SQL (.rawDb.prepare / .rawDb.exec) is banned in core/api, core/bootstrap, and core/chief (use core/storage repositories):\n${rawSqlViolations.join('\n')}`,
    )

    const bootstrapFiles = walkFiles('core/bootstrap', ['.ts'])
    const upwardBootstrapViolations: string[] = []
    for (const relPath of bootstrapFiles) {
      const content = readFileSync(join(REPO_ROOT, relPath), 'utf8')
      if (/\bREPO_ROOT_DIR\b/u.test(content)) {
        upwardBootstrapViolations.push(relPath)
      }
    }
    assert.deepEqual(
      upwardBootstrapViolations,
      [],
      `core/bootstrap must consume pack ports instead of resolving REPO_ROOT_DIR:\n${upwardBootstrapViolations.join('\n')}`,
    )
  })

  it('forbids casting subscription and emission arguments to never', () => {
    const violations: string[] = []
    for (const path of [...walkFiles('core', ['.ts']), ...walkFiles('packs', ['.ts'])]) {
      const source = readFileSync(join(REPO_ROOT, path), 'utf8')
      if (!source.includes('never') || !/\b(?:subscribe|emit)\b/u.test(source)) continue
      const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
      function visit(node: ts.Node): void {
        if (ts.isAsExpression(node) && node.type.kind === ts.SyntaxKind.NeverKeyword) {
          let argument: ts.Node = node
          while (ts.isParenthesizedExpression(argument.parent)) argument = argument.parent
          const call = argument.parent
          if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression)
            && ['emit', 'subscribe'].includes(call.expression.name.text)
            && call.arguments.some(arg => arg === argument)) {
            violations.push(`${path}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`)
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(file)
    }
    assert.deepEqual(violations, [])
  })
})
