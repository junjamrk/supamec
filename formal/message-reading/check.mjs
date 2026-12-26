// Checks formal/message-reading with TLC. Usage: node formal/message-reading/check.mjs [name ...]
//   (no name)      every check below; exit 0 only if each one ends as this file says it should
//   name ...       only those checks
//   --cfg name     print the path of the TLC config for one check, to read its result with /statechart and view.mjs
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const base = readFileSync(join(here, 'MessageReading.cfg'), 'utf8')
const every = [...base.matchAll(/^INVARIANT (\w+)$/gm)].map(([, rule]) => rule)

// Nothing goes wrong outside unless a check says so. This keeps each path to the steps that matter.
const calm = { DuringScan: false, Crashes: 0, Drops: 0, Slow: 0, Failures: 0, Changes: 0, Edits: 0 }
const one = { ...calm, Msgs: [1] }

// `fails` names the one rule TLC must report as broken. Without it, every rule listed must hold.
const checks = {
  code: {},
  'code-level': { ...one, Crashes: 1, LevelChanges: 3, Failures: 1, Changes: 1, Edits: 1 },
  'code-sign-in': { ...one, SignIns: 2, Crashes: 1, Slow: 1, Failures: 1, ArrivalFailures: 5 },
  'signed-in': { ...one, SignIns: 2, Crashes: 1, Slow: 1, ArrivalFailures: 5, SPECIFICATION: 'FairSpec', PROPERTY: 'FailureIsTriedAgain' },
  'code-arrival': { ...one, Crashes: 1, Drops: 1, ArrivalFailures: 6 },
  'arrival-retried': { ...one, Crashes: 1, Drops: 1, ArrivalFailures: 6, SPECIFICATION: 'FairSpec', PROPERTY: 'FailureIsTriedAgain' },
  'code-replay': { ...one, Crashes: 1, Drops: 1, Poll: true, Late: 1, ReplayWindows: 3 },
  replayed: { ...one, Crashes: 1, Drops: 1, Poll: true, Late: 1, ReplayWindows: 3, SPECIFICATION: 'FairSpec', PROPERTY: 'EveryMessageIsStored' },
  'code-poll': { Poll: true, Late: 1 },
  'code-resent': { Resent: true, Crashes: 0 },
  'code-changes': { Changes: 3, Edits: 0, Slow: 0 },
  'code-private': { Private: true, Slow: 0 },
  'code-private-resent': { Private: true, Resent: true, Changes: 0, Failures: 0, Slow: 0 },
  'code-failures': { ...calm, Failures: 6, rules: [...every, 'RetriesEnd'] },
  ends: { Slow: 0, Edits: 0, SPECIFICATION: 'FairSpec', PROPERTY: 'FailureIsTriedAgain' },
  'ends-private': { Private: true, Slow: 0, Edits: 0, SPECIFICATION: 'FairSpec', PROPERTY: 'EveryLiveMessageEnds' },
  stored: { Poll: true, Late: 1, Slow: 0, Edits: 0, Failures: 0, Changes: 0, SPECIFICATION: 'FairSpec', PROPERTY: 'EveryMessageIsStored' },

  // Small enough for /statechart to draw whole, with view.mjs.
  chart: { ...one, Failures: 1, Changes: 1 },

  'broken-position': { ...calm, DuringScan: true, Crashes: 1, Break: ['position'], fails: 'NothingSkipped' },
  'broken-once': { ...one, Crashes: 1, Break: ['once'], fails: 'ReadOnce' },
  'broken-current-judge': { ...one, Changes: 1, Break: ['current'], fails: 'JudgedOnCurrent' },
  'broken-handover': { ...one, Changes: 1, Break: ['handover'], fails: 'HandedOnCurrent' },
  'broken-previous': { ...one, Crashes: 1, Break: ['previous'], fails: 'OneReply' },
  'broken-bound': { ...one, Changes: 3, Break: ['bound'], fails: 'AskedAtMostThreeTimes' },
  'broken-said': { ...one, Failures: 1, Break: ['said'], fails: 'NotReadIsShown' },

  // One for each finding: the repair taken out again.
  'broken-first-scan': { ...one, DuringScan: true, Break: ['mount'], fails: 'LiveStaysLive' },
  'broken-restart': { ...one, Crashes: 1, Break: ['lane'], fails: 'LiveStaysLive' },
  'broken-reconnect': { ...one, Drops: 1, Slow: 1, Break: ['lane'], fails: 'LiveStaysLive' },
  'broken-late': { ...one, Poll: true, Late: 1, Break: ['late'], fails: 'ConnectedMeansLive' },
  'broken-replay-lane': { ...one, Poll: true, Crashes: 1, Late: 1, ReplayWindows: 3, Break: ['replay-lane'], fails: 'ConnectedMeansLive' },
  'broken-replay': { ...one, Poll: true, Late: 1, ReplayWindows: 3, Break: ['replay'], SPECIFICATION: 'FairSpec', PROPERTY: 'EveryMessageIsStored', fails: 'EveryMessageIsStored' },
  'broken-sign-in-inbox': { ...one, SignIns: 1, Break: ['grant-inbox'], fails: 'LiveStaysLive' },
  'broken-sign-in-work': { ...one, SignIns: 1, Break: ['grant-work'], fails: 'LiveStaysLive' },
  'broken-arrival': { ...one, ArrivalFailures: 5, Break: ['abandon'], fails: 'NotReadIsShown' },
  'broken-notice': { ...one, ArrivalFailures: 5, Break: ['notice'], fails: 'ArrivalWaitIsShown' },
  'broken-lost': { ...one, Poll: true, Late: 1, Break: ['overlap'], fails: 'NothingSkipped' },
  'broken-edited': { ...one, Resent: true, Edits: 1, Break: ['edit'], fails: 'EditKeepsLane' },
  'broken-level': { ...one, LevelChanges: 1, Break: ['level'], fails: 'NoReplyDropped' },
  'broken-reply-dropped': { ...one, Changes: 1, Break: ['dropped'], fails: 'NoReplyDropped' },
  'broken-not-counted': { ...calm, Private: true, Break: ['withheld'], fails: 'NotReadIsShown' },
  'broken-parked': { ...one, Failures: 1, Break: ['parked'], SPECIFICATION: 'FairSpec', PROPERTY: 'FailureIsTriedAgain', fails: 'FailureIsTriedAgain' },
  'broken-retries': { ...one, Failures: 6, Break: ['retries'], fails: 'RetriesEnd' },
}

const text = value => Array.isArray(value) ? `{${value.map(item => JSON.stringify(item)).join(', ')}}`
  : typeof value === 'string' ? JSON.stringify(value) : String(value).toUpperCase()

function config({ fails, SPECIFICATION, PROPERTY, rules = PROPERTY ? [] : fails ? [fails] : every, ...constants }) {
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
  const file = join(folder, `message-reading-${names[0]}.cfg`)
  writeFileSync(file, config(checks[names[0]]))
  console.log(file)
  process.exit(0)
}

const printed = spawnSync('sh', [join(here, '..', 'tools.sh')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
if (printed.status !== 0) process.exit(2)
const tool = name => new RegExp(`^export ${name}='(.*)'$`, 'm').exec(printed.stdout)[1]

const folder = mkdtempSync(join(tmpdir(), 'message-reading-'))
copyFileSync(join(here, 'MessageReading.tla'), join(folder, 'MessageReading.tla'))
let wrong = 0
for (const name of names) {
  const check = checks[name]
  const started = Date.now()
  writeFileSync(join(folder, name + '.cfg'), config(check))
  // One worker for a rule that must break: the path TLC prints is then a shortest one.
  const { stdout, stderr } = spawnSync(tool('JAVA'), ['-XX:+UseParallelGC', '-cp', tool('TLA2TOOLS'), 'tlc2.TLC',
    '-workers', check.fails ? '1' : 'auto', '-metadir', join(folder, name), '-config', name + '.cfg', 'MessageReading.tla'],
  { cwd: folder, encoding: 'utf8', maxBuffer: 1 << 28 })
  const output = stdout + stderr
  const rule = /Error: Invariant (\w+) is violated/.exec(output)?.[1]
    ?? (output.includes('Error: Temporal properties were violated.') ? check.PROPERTY : undefined)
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
