// Historical function completions. Only signatures and contracts go into prompts.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import ts from 'typescript'
import { runInSandbox } from '../../packs/coding/code-patch.ts'

const schema = { type: 'object', properties: { body: { type: 'string' } }, required: ['body'], additionalProperties: false }
const throws = Symbol('expected Error')
const labels = { record: 'respect_field_precedence', text: 'parse_structural_boundaries' }
const rule = { ruleId: 'a', scopeKey: 'owner', ruleText: '' }
const status = { predicate: 'status_note', cardinality: 'multi', decayTier: 'event_1w' }
const codeBlock = (block, text) => [[block], { stripped: text !== undefined, text: text ?? block }]

// Each assertion pairs arguments with a hand-written expectation. No reference
// implementation, expected output or other task is available in a candidate's directory.
const cases = [
  {
    rev: 'c062265', file: 'engine/src/notify.ts', name: 'headerTemplateFor', input: 'record',
    note: 'A completed notification could still report failure. Decide which fields take precedence before mapping a record to its output. Check conflicting signals as well as the ordinary default.',
    tests: [
      [[{ state: 'done', detail: { last_outcome: 'failed' } }], 'red'],
      [[{ state: 'done', detail: { last_outcome: 'unknown' } }], 'orange'],
      [[{ state: 'done', detail: { last_outcome: 'partial_undone' } }], 'orange'],
      [[{ state: 'done', channel: 'interrupt', detail: { last_outcome: 'undone' } }], 'grey'],
      [[{ state: 'done', detail: {} }], 'green'],
      [[{ state: 'collapsed', channel: 'interrupt' }], 'grey'],
      [[{ type: 'ready' }], 'blue'],
    ],
  },
  {
    rev: '608088b', file: 'engine/src/sensors/feishu.ts', name: 'isAtOrBeforeCursor', input: 'record',
    note: 'A cursor dropped unseen messages tied on time. Distinguish an explicit collection from a missing collection before falling back to legacy fields. Test ties, duplicate keys, empty collections and order changes.',
    tests: [
      [[{ message_id: 'a', create_time: 3 }, { ts: 3, msg_id: 'b', last_ts_ids: ['b'] }], false],
      [[{ message_id: 'z', create_time: 3 }, { ts: 3, msg_id: 'b', last_ts_ids: ['b', 'z'] }], true],
      [[{ message_id: 'b', create_time: 3 }, { ts: 3, msg_id: 'b', last_ts_ids: [] }], false],
      [[{ message_id: 'b', create_time: 3 }, { ts: 3, msg_id: 'b' }], true],
      [[{ message_id: 'c', create_time: 2 }, { ts: 3 }], true],
      [[{ message_id: 'c', create_time: 4 }, { ts: 3 }], false],
    ],
  },
  {
    rev: '608088b', file: 'engine/src/jobs/meeting.ts', name: 'isSubstantiveMinutesText', input: 'text',
    note: 'The minutes importer confused diagnostic output with prose. Recognize whole structured fragments and anchored prefixes. Include near-matches where punctuation or plain words resemble a marker.',
    tests: [
      [['   [{"title":"Agenda"}] '], false], [['{"text":"some data"}'], false],
      [['WARNING：no minutes loaded'], false], [['Too short'], false],
      [['[Review meeting] We chose option B.'], true], [['Our status report is ready.'], true],
    ],
  },
  {
    rev: '2c6d3c3', file: 'engine/src/jobs/fix.ts', name: 'hasJunitXmlFailure', input: 'text',
    helpers: ['stripTapCommentLines'],
    note: 'The test reporter misread quoted XML in a diagnostic comment. Identify the enclosing structure and eligible lines before interpreting markers. Check how leading whitespace and line breaks affect recognition.',
    tests: [
      [['# <testsuite failures="1">'], false], [['log <testcase name="foo">\n<error>'], false],
      [['<testsuite>\n# <failure>'], false], [['<testsuite failures="0">'], false],
      [['<testsuite>\r\n  <error message="oops">'], true], [[' <testcase name="one">\n<failure>'], true],
    ],
  },
  {
    rev: '7f58a95', file: 'engine/src/jobs/fix.ts', name: 'stripTrailingTiming', input: 'text',
    note: 'Timing annotations appeared in several spellings. Match only the expected suffix, account for optional separators and preserve the rest. Include an unmarked input and a marker embedded in ordinary content.',
    tests: [
      [['case A 2ms'], 'case A'], [['case B < 1ms'], 'case B'], [['case C (< 0.2 s)'], 'case C'],
      [[' case D (3 us) '], 'case D'], [['part2ms'], 'part2ms'], [['case 2ms retry'], 'case 2ms retry'],
    ],
  },
  {
    rev: '827f416', file: 'core/connectors/feishu/card.ts', name: 'readCard', input: 'record', helpers: ['object'],
    note: 'A visual card sometimes arrived inside an SDK envelope. Validate each allowed shape, prefer the direct representation and limit fallback to the documented field. Ignore unrelated metadata, including lookalike objects.',
    tests: [
      [[{ jsonCard: '{"header":{"title":"A"}}' }], { header: { title: 'A' } }],
      [['{"jsonCard":{"elements":[1]}}'], { elements: [1] }],
      [[{ body: {}, jsonCard: { elements: [2] } }], { body: {}, jsonCard: { elements: [2] } }],
      [[{ action: { elements: [3] } }], undefined], [[{ jsonCard: '{' }], undefined], [[null], undefined],
    ],
  },

  // Holdouts. Supply the contract, argument names and available helpers only.
  {
    rev: '35fbfcb', file: 'core/knowledge/claims-store.ts', name: 'resolveClaimPredicateSpec', input: 'record',
    helpers: ['CLAIM_PREDICATE_SPECS', 'CUSTOM_PREDICATE_RE'],
    issue: 'The claims store loses optional overrides and treats custom predicates as status notes. Resolve raw (a string) after trimming and lowercasing. For a built-in name return the entire matching record from the supplied CLAIM_PREDICATE_SPECS object (own properties only). For a name matching the provided CUSTOM_PREDICATE_RE return {predicate: normalizedName, cardinality: "single", decayTier: "durable_1y"}. Throw an Error for any other name beginning with "custom:". Other unknown names use the status_note record. In every successful case apply any supplied cardinality or decayTier from the optional overrides object. Keep other fields intact and leave the registry unchanged.',
    tests: [
      [[' Owner_OF ', { decayTier: 'evergreen' }], { predicate: 'owner_of', cardinality: 'single', decayTier: 'evergreen', cascadesOnRoleEnd: true }],
      [['custom:Demo.abc_1 '], { predicate: 'custom:demo.abc_1', cardinality: 'single', decayTier: 'durable_1y' }],
      [['custom:team.stage', { cardinality: 'multi', decayTier: 'event_1w' }], { predicate: 'custom:team.stage', cardinality: 'multi', decayTier: 'event_1w' }],
      [[' Custom:bad '], throws], [['custom:a.b.c'], throws],
      [['unknown', { cardinality: 'single' }], { ...status, cardinality: 'single' }],
      [['constructor'], status], [['risk'], { ...status, predicate: 'risk' }],
    ],
  },
  {
    rev: '35fbfcb', file: 'core/knowledge/page-index.ts', name: 'extractWikilinksFromText', input: 'text',
    issue: 'The Markdown page index counts duplicate wiki links and includes hidden pages. Return an array of unique target names in first appearance order. Scan [[target]] and [[target|label]] on a single line. Take the part before the first pipe, trim it, treat backslashes as forward slashes and remove a final .md suffix case-insensitively. Omit empty slash-separated components. Skip an empty target, any target containing two consecutive dots, or a target where a component begins with a dot. Join components using /, preserve case and deduplicate after normalization.',
    tests: [
      [['[[ /Notes\\\\Q.MD | label ]] [[Notes/Q]] [[notes/Q]]'], ['Notes/Q', 'notes/Q']],
      [['[[A///B/]] and [[C/D.md|x|y]] [[A/B]]'], ['A/B', 'C/D']],
      [['[[.draft]] [[notes/.old]] [[part..two]] [[visible]]'], ['visible']],
      [['[[///]] [[|alias]] [[   ]]'], []],
      [['[[line\nbreak]] [[项目/笔记.Md]]'], ['项目/笔记']],
      [['[[item.md.v2]] [[A]] [[item.md.v2]]'], ['item.md.v2', 'A']],
      [['plain [text]'], []],
    ],
  },
  {
    rev: '35fbfcb', file: 'core/knowledge/sqlite-vec-store.ts', name: 'cosineSimilarity', input: 'numeric',
    helpers: ['vectorNorm'], helperFile: 'core/knowledge/apple-nl-embedder.ts',
    issue: 'The vector search store still has a zero-returning stub. Implement cosine similarity for two numeric array-like vectors a and b. Return zero on empty input or different lengths. Use each supplied normA or normB independently when finite and positive. Otherwise recompute that side using the supplied vectorNorm(vec) Euclidean norm helper. Return zero for unusable norms or a nonfinite similarity. Divide the dot product by the product of the selected norms. Missing entries count as zero. Clamp the final value to [-1,1] to handle imprecise norms.',
    tests: [
      [[[3, 4], 0, [1, 0], 1], 0.6], [[[0, 1], 2, [0, 2], -1], 0.5],
      [[[1, 2], 0, [-1, -2], 0], -1], [[[2], 1, [2], 1], 1],
      [[[4], 1, [-5], 1], -1], [[[0, 0], 0, [1, 1], 2], 0],
      [[[2, 3], 4, [2], 2], 0], [[[], 0, [], 0], 0],
      [[[1e200], 1, [1e200], 1], 0], [[[2, 0], 2, [0, 1], 1], 0],
    ],
  },
  {
    rev: '418c323', file: 'core/knowledge/memory/attribution.ts', name: 'computeReliabilityMultiplier', input: 'numeric',
    helpers: ['MIN_SAMPLES_FOR_ADJUSTMENT', 'MIN_MULTIPLIER', 'MAX_MULTIPLIER', 'CAUSAL_QUARANTINE_MEAN_THRESHOLD', 'CAUSAL_QUARANTINE_MULTIPLIER'],
    issue: 'Memory ranking overweights patterns with repeated poor feedback. Compute a numeric reliability multiplier from the feedback mean and sampleCount. Fewer than two samples always give a neutral 1. With sufficient evidence, means strictly below 0.30 get the special multiplier 0.15. For all other means the scale is linear from 0.7 at mean zero to 1.3 at mean one. Clamp that linear result to [0.7, 1.3] and round it to six decimal places. Return a number.',
    tests: [
      [[0.05, 1], 1], [[1, 0], 1], [[0, 2], 0.15], [[0.2999999, 20], 0.15],
      [[0.3, 2], 0.88], [[0.5185176, 4], 1.011111], [[1, 8], 1.3], [[1.6, 3], 1.3],
    ],
  },
  {
    rev: 'ac49439', file: 'packs/coding/code-ops.ts', name: 'stripSequentialLineNumberPrefixes', input: 'text',
    issue: String.raw`The coding pack receives numbered snippets including single lines. Return {text, stripped} with a string and a boolean. If block contains no actual LF, expand literal \n sequences to line breaks. Normalize CRLF to LF. Ignore blank lines when validating and preserve them in the result. Require at least one nonblank line. Each nonblank line must start with optional whitespace, decimal digits and a colon followed by whitespace or line end. Numbers must be positive safe integers and consecutive, starting at any positive value. On success strip each prefix through the colon and at most one following whitespace character, keep remaining indentation and line breaks, and set stripped to true. On any failure return the original block exactly with stripped false.`,
    tests: [
      codeBlock('  42:   x', '  x'), codeBlock('7:', ''), codeBlock('0: a\n1: b'),
      codeBlock('1: x\\n2: y', 'x\ny'), codeBlock('4: a\r\n \r\n 5:  b\r\n', 'a\n \n b\n'),
      codeBlock('1: a\r\n3: b'), codeBlock('9: a\\n10:bad'), codeBlock('  \r\n'),
      codeBlock('9007199254740992: x'), codeBlock('1: a\\nb\n2: c', 'a\\nb\nc'),
    ],
  },
  {
    rev: 'ac49439', file: 'core/outbound/intent-store-channels.ts', name: 'normalizeAppliedRules', input: 'record',
    issue: 'The intent store drops revision information from applied rule snapshots. Return undefined if items is undefined. Otherwise produce an array in input order. Skip invalid rows and those without a nonblank string ruleId. Trim ruleId and keep only its first occurrence. Include ruleText (trim a string, otherwise empty string) and scopeKey (trim a nonblank string, otherwise "owner"). Include sourceKind and statusAtGeneration only for nonblank strings, trimmed. Include ruleRevision only for finite numbers and truncate toward zero. Include provenance only if exactly "explicit_generation" or "scope_at_creation". Discard other fields. Do not mutate input records.',
    tests: [
      [[], undefined], [[[]], []], [[[null, { ruleId: 8 }, { ruleId: ' ' }]], []],
      [[[{ ruleId: ' a ', ruleRevision: -3.9, sourceKind: '  ', other: 1 }, { ruleId: 'a', ruleRevision: 9 }]], [{ ...rule, ruleRevision: -3 }]],
      [[[{ ruleId: 'a', ruleRevision: 0, ruleText: 1, provenance: 'scope_at_creation' }]], [{ ...rule, ruleRevision: 0, provenance: 'scope_at_creation' }]],
      [[[{ ruleId: 'a', ruleRevision: '4', scopeKey: ' ', provenance: 'invalid' }]], [rule]],
      [[[{ ruleId: 'b', scopeKey: ' team ', ruleText: ' Do X ', statusAtGeneration: ' active ', sourceKind: ' doc ', provenance: 'explicit_generation', ruleRevision: 2.3 }, rule]],
        [{ ruleId: 'b', scopeKey: 'team', ruleText: 'Do X', statusAtGeneration: 'active', sourceKind: 'doc', provenance: 'explicit_generation', ruleRevision: 2 }, rule]],
    ],
  },
]

const root = process.env.SUPAMEC_HISTORY_REPO || fileURLToPath(new URL('../../', import.meta.url))
function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' })
}

// Resolve executable declarations from the exact revision. Helpers added in
// the same commit are absent from the old version and unused there.
function snapshot(c, sha) {
  const parse = path => ts.createSourceFile(path, git('show', sha + ':' + path), ts.ScriptTarget.Latest, true)
  const file = parse(c.file)
  const fn = file.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === c.name)
  assert(fn?.body, sha + ' missing ' + c.name)
  const deps = c.helperFile ? parse(c.helperFile) : file
  const helpers = deps.statements.filter(s => {
    const name = ts.isVariableStatement(s) ? s.declarationList.declarations[0].name.getText() : s.name?.text
    return name && c.helpers?.includes(name)
  })
  const js = code => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return {
    helpers: js(helpers.map(s => s.getText().replace(/^export /, '')).join('\n')),
    params: fn.parameters.map(p => p.name.getText()),
    body: js(fn.body.getText()).trim().slice(1, -1),
  }
}

// OS isolation is mandatory. The VM inside the sandbox gives each assertion
// fresh globals and a deadline. Only JSON values cross the process boundary.
const runner = String.raw`
import { readFileSync } from 'node:fs'
import { createContext, compileFunction, runInContext } from 'node:vm'
const { helpers, params, body, args, name } = JSON.parse(readFileSync('input.json', 'utf8'))
const results = args.map(input => {
  const script = '(() => {' +
    'const params = ' + JSON.stringify(input) + '; const before = JSON.stringify(params);' +
    'const registry = typeof CLAIM_PREDICATE_SPECS === "undefined" ? null : CLAIM_PREDICATE_SPECS;' +
    'const previous = JSON.stringify(registry);' +
    'let out; try { const v = ' + name + '(...params); out = [typeof v, v] }' +
    'catch (err) { out = ["throw", err?.name] }' +
    'return JSON.stringify(before === JSON.stringify(params) && previous === JSON.stringify(registry) ? out : ["mutation"]);})()'
  try {
    const ctx = createContext(Object.create(null), {
      microtaskMode: 'afterEvaluate', codeGeneration: { strings: false, wasm: false },
    })
    runInContext(helpers, ctx, { timeout: 150 })
    ctx[name] = compileFunction('"use strict";\n' + body, params, { parsingContext: ctx })
    return JSON.parse(runInContext(script, ctx, { timeout: 150 }))
  } catch { return ['invalid'] }
})
process.stdout.write(JSON.stringify(results))
`

const tag = v => v === throws ? ['throw', 'Error'] : [typeof v, v ?? null]
async function check(c, { helpers, params, body }, dir) {
  const args = c.tests.map(([input]) => input)
  const path = mkdtempSync(join(dir, 'transfer-code-'))
  try {
    writeFileSync(join(path, 'run.mjs'), runner)
    writeFileSync(join(path, 'input.json'), JSON.stringify({ helpers, params, body, args, name: c.name }))
    const result = await runInSandbox(path, {
      command: 'node', args: ['--max-old-space-size=64', 'run.mjs'], readOnly: true, timeoutMs: 5000,
    })
    const details = { sandbox: result.sandbox, assertions: args.length }
    let outputs
    try { if (result.passed) outputs = JSON.parse(result.stdout) } catch {}
    if (!Array.isArray(outputs) || outputs.length !== args.length) {
      return { passed: false, details: { ...details, error: 'runner', exitCode: result.exitCode } }
    }
    const failed = []
    const errors = []
    c.tests.forEach(([, expected], i) => {
      const actual = outputs[i]
      if (isDeepStrictEqual(actual, tag(expected))) return
      if (typeof expected === 'number' && actual?.[0] === 'number' &&
          Number.isFinite(actual[1]) && Math.abs(actual[1] - expected) < 1e-12) return
      failed.push(i + 1)
      if (['throw', 'invalid', 'mutation'].includes(actual?.[0])) errors.push(i + 1)
    })
    return { passed: !failed.length, details: { ...details, failed, errors } }
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
}

export async function codeSuite() {
  const history = []
  const tasks = []
  const sources = {
    method: 'Local Git first-parent and fixed function bodies with original dependencies, transpiled to JS and run in isolated copies. Manual fixtures, host comparison, numeric tolerance 1e-12.',
    limits: 'Function-level contracts reconstructed from repository changes including extensions and a vector stub. Synthetic inputs, no full application or original integration tests. Numeric tasks have no matching training family.',
    cases: [],
  }
  let lastTime = 0
  for (const c of cases) {
    const id = 'code-' + c.name
    const [commit, parent, time] = git('show', '-s', '--format=%H %P %cI', c.rev).trim().split(' ')
    assert(Number.isFinite(Date.parse(time)), id + ' requires a single parent')
    assert(Date.parse(time) >= lastTime && !(c.note && tasks.length), 'out of order ' + id)
    if (!c.note && !tasks.length) assert(Date.parse(time) > lastTime, 'overlapping history')
    lastTime = Date.parse(time)
    const before = snapshot(c, parent)
    const fixed = snapshot(c, commit)
    const red = await check(c, before, tmpdir())
    const green = await check(c, fixed, tmpdir())
    assert(red.details.failed?.length && !red.details.errors.length && green.passed, id + ' ' + JSON.stringify({ red, green }))
    const fixtures = JSON.stringify(c.tests.map(([args, expected]) => [args, tag(expected)]))
    const reference = 'git-' + c.rev + '-' + c.name
    const version = 'sha256:' + createHash('sha256').update(JSON.stringify([commit, c.name, fixed, fixtures])).digest('hex')
    sources.cases.push({
      id, reference, version, split: c.note ? 'history' : 'holdout', commit, parent, time, file: c.file, name: c.name,
      helpers: c.helpers, helperFile: c.helperFile, fixtureSha256: createHash('sha256').update(fixtures).digest('hex'),
      red: red.details, green: green.details,
    })
    const features = { language: 'javascript', input: c.input, module: c.file.split('/').at(-2) }
    if (c.note) {
      history.push({ id, reference, version, features, strategy: labels[c.input], note: c.note })
      continue
    }
    const prompt = [
      'Complete one JavaScript function from ' + c.file + '.',
      'function ' + c.name + '(' + fixed.params.join(', ') + ') { /* missing body */ }',
      c.issue,
      'Return JSON with one field "body" containing only the executable JavaScript inside the braces. Include the return statement. No function header, Markdown, imports or TypeScript. Do not mutate inputs.',
    ].join('\n')
    tasks.push({ id, features, prompt, schema, async verify(answer, dir) {
      const body = answer?.body
      if (typeof body !== 'string' || !body.trim() || body.length > 8192 || Object.keys(answer).length !== 1) {
        return { passed: false, details: { error: 'invalid answer' } }
      }
      return check(c, { ...fixed, body }, dir)
    } })
  }
  return { history, tasks, sources }
}

if (import.meta.main) {
  const { history, tasks, sources } = await codeSuite()
  for (const t of tasks) {
    const c = cases.find(row => 'code-' + row.name === t.id)
    const { body } = snapshot(c, c.rev)
    assert((await t.verify({ body }, tmpdir())).passed, t.id)
    assert(!(await t.verify({ body: 'return 0' }, tmpdir())).passed, t.id)
  }
  console.table(sources.cases.map(({ id, split, time, red, green }) => ({
    id, split, time, sandbox: green.sandbox, assertions: green.assertions,
    oldFailures: red.failed.length, newFailures: green.failed.length,
  })))
  console.log({ history: history.length, holdouts: tasks.length, acceptedRepairs: tasks.length, rejectedConstantBodies: tasks.length })
}
