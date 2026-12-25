// Checks formal/app-actions with TLC. Usage: node formal/app-actions/check.mjs [name ...]
//   (no name)      every check below; exit 0 only if each one ends as this file says it should
//   name ...       only those checks
//   --cfg name     print the path of the TLC config for one check, to read its result with /statechart and view.mjs
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const base = readFileSync(join(here, 'AppActions.cfg'), 'utf8')
const kept = [...base.matchAll(/^INVARIANT (\w+)$/gm)].map(([, rule]) => rule)
const found = ['NothingSentOverUnknown', 'AnswerIsKept',
  'OutsideWithinLimit', 'OwnerIsTold', 'PendingCanBeApproved']
const Repair = ['unknown', 'settle', 'told', 'pid', 'expiry']

// Nothing goes wrong outside unless a check says so. This keeps each path to the steps that matter.
const calm = { Crashes: 0, Deaths: 0, Edits: 0, Polls: 0, Disables: 0, Expiries: 0 }
const one = { ...calm, Rows: [1] }
const two = { ...calm, Rows: [1, 2] }

// `fails` names the one rule TLC must report as broken. Without it, every rule listed must hold.
const checks = {
  code: {},
  limit: { Limit: 1, Days: 2, Edits: 0, Polls: 0, SameAction: false },
  paper: { Kind: 'paper', Limit: 1, Days: 2, Polls: 0 },
  ends: { ...one, Crashes: 1, Deaths: 1, Edits: 1, Polls: 1, Disables: 1, SPECIFICATION: 'FairSpec', PROPERTY: 'EveryExecutionEnds' },
  repaired: { Repair, PidReuse: true, Expiries: 1, rules: [...kept, ...found] },
  'repaired-limit': { Repair, PidReuse: true, Limit: 1, Days: 2, Edits: 0, Polls: 0, SameAction: false, rules: [...kept, ...found] },

  // Small enough for /statechart to draw whole, with view.mjs.
  chart: { ...one, Crashes: 1 },

  'finding-sent-over-unknown': { ...two, fails: 'NothingSentOverUnknown' },
  'finding-late-answer': { ...one, fails: 'AnswerIsKept' },
  'finding-late-answer-limit': { ...two, Limit: 1, fails: 'OutsideWithinLimit' },
  'finding-not-told': { ...one, Crashes: 1, fails: 'OwnerIsTold' },
  'finding-stuck': { ...one, Crashes: 1, PidReuse: true, fails: 'ExecutingWillEnd' },
  'finding-expired': { ...one, Expiries: 1, fails: 'PendingCanBeApproved' },

  'broken-grant': { ...one, Break: ['grant'], fails: 'RunsAtMostOnce' },
  'broken-claim': { ...one, Break: ['claim'], fails: 'RunsAtMostOnce' },
  'broken-ask': { ...one, Break: ['ask'], fails: 'OrdersRunOnlyApproved' },
  'broken-cancel': { ...one, Kind: 'paper', Break: ['cancel'], fails: 'NothingAfterNo' },
  'broken-enabled': { ...one, Disables: 1, Break: ['enabled'], fails: 'NothingRunsWhileOff' },
  'broken-drift': { ...one, Edits: 1, Break: ['drift'], fails: 'ApprovalIsForTheFilesOnDisk' },
  'broken-version-newer': { ...one, Edits: 1, Break: ['version'], fails: 'RunsNoNewerCode' },
  'broken-version-older': { ...one, Polls: 1, Edits: 1, Break: ['version'], fails: 'RunsNoOlderCode' },
  'broken-copy': { ...one, Edits: 1, Break: ['copy'], fails: 'RunsNoNewerCode' },
  'broken-observed': { ...one, Break: ['observed'], fails: 'DeniedMeansNothingHappened' },
  'broken-revoke': { ...one, Break: ['revoke'], fails: 'DeniedMeansNothingHappened' },
  'broken-note': { ...one, Crashes: 1, Break: ['note'], fails: 'DeniedMeansNothingHappened' },
  'broken-cap': { ...two, Limit: 1, Days: 2, Break: ['cap'], fails: 'LedgerWithinLimit' },
  'broken-cap-unknown': { ...two, Limit: 1, SameAction: false, Break: ['capUnknown'], fails: 'LedgerWithinLimit' },
  'broken-unresolved': { ...two, Break: ['unresolved'], fails: 'NoApprovalOverUnknown' },
  'broken-idle': { ...one, Polls: 1, Break: ['idle'], fails: 'OnlySwitchingOffStopsAnOrder' },
  'broken-hold': { ...one, Edits: 1, Break: ['hold'], fails: 'OnlySwitchingOffStopsAnOrder' },
  'broken-recovery': { ...one, Crashes: 1, Break: ['recovery'], fails: 'ExecutingWillEnd' },
}

const text = value => Array.isArray(value) ? `{${value.map(item => JSON.stringify(item)).join(', ')}}`
  : typeof value === 'string' ? JSON.stringify(value) : String(value).toUpperCase()

function config({ fails, SPECIFICATION, PROPERTY, rules = fails ? [fails] : PROPERTY ? [] : kept, ...constants }) {
  for (const name of Object.keys(constants)) if (!base.includes(`\n  ${name} = `)) throw new Error('No constant ' + name)
  const lines = base.split('\n').filter(line => !line.startsWith('INVARIANT ')).map(line => {
    const name = /^  (\w+) = /.exec(line)?.[1]
    if (name && name in constants) return `  ${name} = ${text(constants[name])}`
    return SPECIFICATION && line.startsWith('SPECIFICATION') ? 'SPECIFICATION ' + SPECIFICATION : line
  })
  return [...lines, ...rules.map(rule => 'INVARIANT ' + rule), ...(PROPERTY ? ['PROPERTY ' + PROPERTY] : []), ''].join('\n')
}

const args = process.argv.slice(2)
const wantsConfig = args[0] === '--cfg'
const names = wantsConfig ? args.slice(1, 2) : args.length ? args : Object.keys(checks)
const unknown = names.find(name => !checks[name])
if (unknown || !names.length) { console.error('Unknown check: ' + unknown); process.exit(2) }

if (wantsConfig) {
  const folder = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'supamec-formal', 'cfg')
  mkdirSync(folder, { recursive: true })
  const file = join(folder, `app-actions-${names[0]}.cfg`)
  writeFileSync(file, config(checks[names[0]]))
  console.log(file)
  process.exit(0)
}

const printed = spawnSync('sh', [join(here, '..', 'tools.sh')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
if (printed.status !== 0) process.exit(2)
const tool = name => new RegExp(`^export ${name}='(.*)'$`, 'm').exec(printed.stdout)[1]

const folder = mkdtempSync(join(tmpdir(), 'app-actions-'))
copyFileSync(join(here, 'AppActions.tla'), join(folder, 'AppActions.tla'))
let wrong = 0
for (const name of names) {
  const check = checks[name]
  const started = Date.now()
  writeFileSync(join(folder, name + '.cfg'), config(check))
  // One worker for a rule that must break: the path TLC prints is then a shortest one.
  const { stdout, stderr } = spawnSync(tool('JAVA'), ['-XX:+UseParallelGC', '-cp', tool('TLA2TOOLS'), 'tlc2.TLC',
    '-workers', check.fails ? '1' : 'auto', '-metadir', join(folder, name), '-config', name + '.cfg', 'AppActions.tla'],
  { cwd: folder, encoding: 'utf8', maxBuffer: 1 << 28 })
  const output = stdout + stderr
  const rule = /Error: Invariant (\w+) is violated/.exec(output)?.[1]
  const clean = output.includes('Model checking completed. No error has been found.')
  const ok = check.fails ? rule === check.fails : clean
  const states = [...output.matchAll(/(\d[\d,]*) distinct states found/g)].at(-1)?.[1] ?? '?'
  const result = rule ? 'breaks ' + rule : clean ? 'holds' : 'did not finish'
  console.log(`${ok ? 'as expected' : 'UNEXPECTED '}  ${name.padEnd(26)} ${result.padEnd(38)} ${states} states, ${((Date.now() - started) / 1000).toFixed(1)} s`)
  if (!ok) {
    wrong += 1
    console.log(output.split('\n').filter(line => !/^(Semantic|Parsing|Progress|Loading)/.test(line)).slice(-120).join('\n'))
  }
}
rmSync(folder, { recursive: true, force: true })
console.log(wrong ? `${wrong} of ${names.length} checks did not end as expected.` : `All ${names.length} checks ended as expected.`)
process.exit(wrong ? 1 : 0)
