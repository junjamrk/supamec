// Simulate two batches within one commit. Answers select module specifiers only.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const commit = '160fcdadef9db2fd7b3201271386c696f14ffe0b'
const parent = '40a0bb87021bfd7f29f6c2fa1607a8ed3b398233'
const earlier = [
  'bytedance/adapters/oncall-types', 'bytedance/tools/recorder/recorded-response',
  'bytedance/recognizers/card-handlers', 'bytedance/tools/recorder/capture',
  'coding/code-intel/symbol-graph', 'bytedance/tools/eval/eval-synthetic-gold',
]
const later = [
  'personal-ops/index', 'bytedance/tools/recorder/record', 'feishu/connectors/feishu/history',
  'bytedance/tools/recorder/codebase', 'research/index', 'feishu/tools/eval/feishu-feed', 'dynamic-loader-types',
]
const cwd = process.env.SUPAMEC_HISTORY_REPO || fileURLToPath(new URL('../../', import.meta.url))
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trimEnd()
const sha = text => createHash('sha256').update(text).digest('hex')
const parse = (path, text) => ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)

// Read pinned source into a virtual filesystem. No checkout, imports or evaluation.
function snapshot(paths) {
  const objects = paths.map(path => commit + ':' + path)
  const bytes = execFileSync('git', ['cat-file', '--batch'], { cwd, input: objects.join('\n') + '\n', maxBuffer: 32 << 20 })
  const files = new Map()
  let offset = 0
  for (const path of paths) {
    const end = bytes.indexOf(10, offset)
    const length = Number(bytes.toString('utf8', offset, end).split(' ')[2])
    assert(Number.isInteger(length), path)
    files.set('/' + path, bytes.toString('utf8', end + 1, end + 1 + length))
    offset = end + 2 + length
  }
  return files
}

function groups(file) {
  assert.equal(file.parseDiagnostics.length, 0)
  return file.statements.filter(s => ts.isImportDeclaration(s) && s.moduleSpecifier.text.includes('/core/')).map(s => {
    const clause = s.importClause
    assert(!clause.name && ts.isNamedImports(clause.namedBindings))
    const names = clause.namedBindings.elements.map(e =>
      [clause.isTypeOnly || e.isTypeOnly ? 'type' : 'value', (e.propertyName ?? e.name).text, e.name.text].join(':'))
    const m = s.moduleSpecifier
    return { names, path: m.text, text: s.getText(), start: m.getStart() + 1, end: m.end - 1 }
  })
}

// Check each possible import declaration against the historical SDK once.
// No dependencies or declarations are read from today's working tree.
function typecheck(files, probes) {
  const options = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ESNext, noEmit: true, noLib: true, types: [], verbatimModuleSyntax: true, allowImportingTsExtensions: true }
  const program = ts.createProgram(probes, options, {
    ...ts.createCompilerHost(options), getCurrentDirectory: () => '/', realpath: p => p,
    fileExists: p => files.has(p), readFile: p => files.get(p), directoryExists: () => true,
    getSourceFile: p => files.has(p) ? parse(p, files.get(p)) : undefined,
  })
  return new Set(probes.filter(p => {
    const file = program.getSourceFile(p)
    return !program.getSyntacticDiagnostics(file).length && !program.getSemanticDiagnostics(file).length
  }))
}

// Same selector for every recall arm. Only verified examples populate the table.
function replay(learned, origins, strategy) {
  const rule = learned.get(strategy)
  if (!rule || rule.count < 3) return
  const entries = origins.map(o => rule.entries.size === 1 ? strategy + '.ts' : rule.routes.get(posix.dirname(o)))
  if (entries.every(Boolean) && entries.includes(strategy + '.ts')) return { entries }
}

// Keep the first seven holdouts separate. The replication includes every
// other modified pack with a nonempty, fully preserved named import set.
export const extendedSuite = () => migrationSuite(true)

export async function migrationSuite(extended = false) {
  assert.equal(git('rev-parse', commit + '^'), parent)
  const remaining = extended && git('diff', '--name-only', '--diff-filter=M', parent, commit, '--', 'packs/*.ts')
    .split('\n').map(path => path.slice(6, -3)).filter(n => !earlier.includes(n) && !later.includes(n))
  const names = [...earlier, ...(remaining || later)]
  assert.equal(new Set(names).size, names.length)
  const paths = git('ls-tree', '-r', '--name-only', commit, 'core').split('\n').filter(p => p.endsWith('.ts') && !p.startsWith('core/test/'))
  const entries = paths.filter(p => p.startsWith('core/sdk/')).map(p => posix.basename(p))
  const files = snapshot([...paths, ...names.map(n => 'packs/' + n + '.ts')])
  const probes = [], history = [], tasks = [], learned = new Map()
  const sources = { commit, parent, typescript: ts.version, entries, cases: [],
    split: 'Simulated batches of disjoint files from one commit. Symbols and paths can recur. No temporal extrapolation.',
    scope: 'Only preserved named imports. Excludes dropped readCommand/runCommand, newly added collection helpers and unrelated edits. Whole-file parsing plus semantic checks of import declarations only. No runtime execution.',
    replay: 'After three examples a uniform strategy rewrites all groups. Mixed strategies require known source directories and at least one matching specialist entry. No destination or file category lookup.' }
  const excluded = []
  const cases = names.map(name => {
    const file = 'packs/' + name + '.ts'
    const old = execFileSync('git', ['show', parent + ':' + file], { cwd, encoding: 'utf8' })
    const fixed = files.get('/' + file)
    const destinations = new Map(groups(parse(file, fixed)).flatMap(g => g.names.map(k => [k, g.path])))
    const prior = groups(parse(file, old))
    if (extended && !earlier.includes(name) && (!prior.length || prior.some(g => g.names.some(k => !destinations.has(k))))) {
      excluded.push({ file, reason: prior.length ? 'removed imports' : 'no inputs' })
      return
    }
    const rows = prior.filter(g => !g.names.some(k => /^value:(readCommand|runCommand):/.test(k)))
    for (const g of prior) if (!rows.includes(g)) assert(g.names.every(k => !destinations.has(k)))
    const prefix = posix.relative(posix.dirname(file), 'core/sdk') + '/'
    assert(rows.length && rows.every(g => !g.path.startsWith(prefix)))
    const truth = rows.map(g => {
      const targets = new Set(g.names.map(k => destinations.get(k)))
      const [target] = targets
      assert(targets.size === 1 && target.startsWith(prefix))
      return target.slice(prefix.length)
    })
    const tests = rows.map(g => entries.map(entry => {
      const path = '/' + posix.dirname(file) + '/probe-' + probes.length + '.ts'
      files.set(path, g.text.replace(g.path, prefix + entry))
      probes.push(path)
      return path
    }))
    return { name, file, old, fixed, prior, rows, prefix, truth, tests }
  }).filter(Boolean)
  if (extended) sources.excluded = excluded
  const valid = typecheck(files, probes)
  for (const { name, file, old, fixed, prior, rows, prefix, truth, tests } of cases) {
    const id = 'sdk-' + name.replaceAll('/', '-')
    const features = { pack: name.split('/')[0], area: name.includes('/tools/') ? 'tools' : name.includes('/') ? 'pack' : 'loader',
      depth: String(name.split('/').length), language: 'typescript' }
    const verify = async (answer, dir) => {
      const selected = answer?.entries
      if (!Array.isArray(selected) || Object.keys(answer).length !== 1 || selected.length !== rows.length ||
          !selected.every(e => entries.includes(e))) return { passed: false, details: { error: 'invalid entries' } }
      const rewritten = rows.reduceRight((text, g, i) => text.slice(0, g.start) + prefix + selected[i] + text.slice(g.end), old)
      const parsed = groups(parse(file, rewritten))
      const invalid = [], mismatched = []
      rows.forEach((g, i) => {
        const applied = parsed[prior.indexOf(g)]
        assert.deepEqual(applied.names, g.names)
        assert.equal(applied.path, prefix + selected[i])
        if (!valid.has(tests[i][entries.indexOf(selected[i])])) invalid.push(i + 1)
        if (applied.path !== prefix + truth[i]) mismatched.push(i + 1)
      })
      if (dir) {
        mkdirSync(join(dir, posix.dirname(file)), { recursive: true })
        writeFileSync(join(dir, file), rewritten)
      }
      return { passed: !invalid.length && !mismatched.length, details: { invalid, mismatched, sha256: sha(rewritten) } }
    }
    const ok = await verify({ entries: truth })
    assert(ok.passed, file + JSON.stringify(ok.details))
    const reference = 'git-' + commit.slice(0, 7) + '-' + id
    const version = 'sha256:' + sha(fixed)
    sources.cases.push({ id, file, reference, version, original: sha(old), split: earlier.includes(name) ? 'history' : 'holdout',
      groups: rows.length, symbols: rows.flatMap(r => r.names).length, skipped: prior.length - rows.length, replay: ok.details })
    const origins = rows.map(g => g.path.split('/core/')[1])
    if (earlier.includes(name)) {
      const strategy = posix.basename(truth.find(e => e !== 'index.ts') ?? truth[0], '.ts')
      const rule = learned.get(strategy) ?? { count: 0, entries: new Set(), routes: new Map() }
      rule.count++
      origins.forEach((o, i) => {
        const dir = posix.dirname(o)
        assert(!rule.routes.has(dir) || rule.routes.get(dir) === truth[i])
        rule.routes.set(dir, truth[i])
        rule.entries.add(truth[i])
      })
      learned.set(strategy, rule)
      const example = origins.map((o, i) => o + ' to ' + truth[i]).join(', ')
      history.push({ id, features, reference, version, strategy, note: 'Verified in ' + file + '. ' + example + '. Preserve order and type-only imports.' })
      continue
    }
    const prompt = ['Migrate named TypeScript imports in ' + file + ' from core internals to the public SDK.',
      'Choose one SDK entry filename for each listed declaration in source order. Repeats are allowed. The edit tool supplies the relative directory ' + prefix + ' and preserves names and type markers. Other changes are handled separately.',
      'Available files are ' + entries.join(', ') + '. Return JSON with an entries array containing only filenames.',
      ...rows.map((g, i) => (i + 1) + '. ' + g.text)].join('\n')
    const schema = { type: 'object', required: ['entries'], additionalProperties: false, properties: {
      entries: { type: 'array', minItems: rows.length, maxItems: rows.length, items: { type: 'string', enum: entries } },
    } }
    // Non-learning control. Pick the first type-correct entry in Git order,
    // without looking at the destination in the historical patch.
    const compiler = { entries: tests.map(paths => entries[paths.findIndex(p => valid.has(p))]) }
    tasks.push({ id, features, prompt, schema, verify, compiler, replay: strategy => replay(learned, origins, strategy) })
  }
  return { history, tasks, sources }
}

if (import.meta.main) {
  const { history, tasks, sources } = await migrationSuite()
  assert(history.every(h => h.note.length <= 320))
  for (const task of tasks) {
    const entries = Array(task.schema.properties.entries.minItems).fill('collections.ts')
    const wrong = await task.verify({ entries })
    assert(!wrong.passed && wrong.details.invalid.length === entries.length)
    assert(!(await task.verify({ entries: [] })).passed)
    assert.equal(task.replay('unknown'), undefined)
  }
  console.table(sources.cases.map(({ id, split, groups, symbols, skipped }) => ({ id, split, groups, symbols, skipped })))
}
