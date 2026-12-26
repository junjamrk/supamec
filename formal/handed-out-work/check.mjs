// Checks formal/handed-out-work with TLC. Usage: node formal/handed-out-work/check.mjs [name ...]
//   (no name)      every check below; exit 0 only if each one ends as this file says it should
//   name ...       only those checks
//   --cfg name     print the path of the TLC config for one check, to read its result with /statechart and view.mjs
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const base = readFileSync(join(here, 'HandedOutWork.cfg'), 'utf8')
const every = [...base.matchAll(/^INVARIANT (\w+)$/gm)].map(([, rule]) => rule)

// Nothing goes wrong outside unless a check says so. This keeps each path to the steps that matter.
const calm = { Crashes: 0, Failures: 0, Pauses: 0, Messages: 0, Spare: false }
const one = { ...calm, Tasks: [1], First: 0, Then: 0 }
const chain = { ...calm, Tasks: [1, 2], First: 1, Then: 2 }     // task 2 waits for task 1
const pair = { ...calm, Tasks: [1, 2], First: 0, Then: 0 }      // two tasks of their own

// `fails` names the one rule TLC must report as broken. Without it, every rule listed must hold.
const checks = {
  code: {},
  'code-two-slots': { Cap: 2, Pauses: 0 },
  'code-control': { Tasks: [1, 2], Then: 2, Crashes: 0, Stops: 1, Kills: 1, Writes: 1, Messages: 1, Failures: 0 },
  'code-owner': { Tasks: [1, 2], Then: 2, Kills: 1, Writes: 2 },
  'code-quit': { Cap: 2, Crashes: 0, Quits: 1 },
  // The chief's turn is stopped while its workflow runs, whatever the agent does with its tool call.
  'code-workflow': { ...pair, Flow: true, TurnEnds: 1, Pauses: 1, Failures: 1, Crashes: 1, Kills: 1 },
  'code-workflow-quit': { ...pair, Flow: true, TurnEnds: 1, Quits: 1, Stops: 1, Messages: 1 },
  ends: { ...calm, Failures: 2, SPECIFICATION: 'FairSpec', PROPERTY: 'EveryTaskEnds' },
  'ends-crash': { ...calm, Failures: 1, Crashes: 1, Messages: 1, SPECIFICATION: 'FairSpec', PROPERTY: 'EveryTaskEnds' },

  // Small enough for /statechart to draw whole, with view.mjs.
  chart: { ...one, Crashes: 1, Failures: 1 },

  'broken-busy': { ...one, Messages: 1, Break: ['busy'], fails: 'OneProgramPerHelper' },
  'broken-deps': { ...chain, Break: ['deps'], fails: 'WaitsForPredecessors' },
  'broken-slot': { ...calm, Failures: 1, Messages: 1, Break: ['slot'], fails: 'WithinCap' },
  'broken-late': { ...one, Stops: 1, Break: ['late'], fails: 'NothingStartsAfterStop' },
  'broken-paused': { ...pair, Pauses: 1, Break: ['paused'], fails: 'NoLaunchWhilePaused' },
  'broken-saved': { ...pair, Crashes: 1, Break: ['saved'], fails: 'QueueSurvivesRestart' },
  'broken-retry': { ...one, Failures: 2, Break: ['retry'], fails: 'TriedAgainOnce' },
  'broken-wake': { ...one, Break: ['wake'], fails: 'FinishedWakesParent' },
  'broken-requeue': { ...one, Pauses: 1, Break: ['requeue'], fails: 'ClaimedWorkMoves' },
  // One per finding that was fixed: with its fix taken out, the rule breaks as it did before.
  'broken-pause-starting': { ...one, Pauses: 1, Break: ['starting'], fails: 'PauseHolds' },
  'broken-pause-finished': { ...pair, Cap: 2, Pauses: 1, Break: ['recheck'], fails: 'NoWorkAfterDone' },
  'broken-pause-crash': { ...one, Pauses: 1, Crashes: 1, Break: ['durable'], fails: 'ClaimedWorkMoves' },
  'broken-revived': { ...one, Pauses: 1, Kills: 1, Break: ['revive'], fails: 'StoppedStaysStopped' },
  'broken-message-replaces': { ...pair, Messages: 1, Break: ['replace'], fails: 'AssignmentIsKept' },
  'broken-message-done': { ...pair, Messages: 1, Break: ['replace'], fails: 'DoneOnlyIfAssigned' },
  'broken-message-early': { ...pair, Messages: 1, Break: ['aside'], fails: 'NoWorkAfterDone' },
  'broken-message-lost': { ...pair, Messages: 2, Break: ['replace'], fails: 'MessageIsKept' },
  'broken-write-lost': { ...one, Writes: 1, Break: ['dropped'], fails: 'MessageIsKept' },
  'broken-failed-start': { ...pair, Failures: 1, Writes: 1, Break: ['early'], fails: 'RestartedWithAssignment' },
  'broken-dependent': { ...chain, Messages: 1, Cap: 2, Break: ['aside'], fails: 'DependentStarts' },
  'code-partial': { ...pair, Cap: 2, Failures: 1, Crashes: 1, Writes: 1 },
  'broken-rollback': { ...pair, Cap: 2, Failures: 1, Break: ['rollback'], fails: 'SiblingsSurvive' },
  'broken-idle': { ...pair, Flow: true, Crashes: 1, Break: ['idle'], fails: 'UnassignedIsVisible' },
  'broken-batch': { ...calm, Cap: 2, Spare: true, Break: ['batch'], fails: 'BatchFailsForCause' },
  'broken-half-batch': { ...pair, Cap: 2, Crashes: 1, Break: ['batch'], fails: 'BatchSurvivesRestart' },
  'broken-cut-work': { ...one, Crashes: 1, Break: ['goon'], fails: 'CutWorkGoesOn' },
  'broken-cut-settling': { ...one, Quits: 1, Break: ['settle'], fails: 'FinishedWorkIsSettled' },
  'broken-failure-hidden': { ...one, Crashes: 1, Failures: 1, Break: ['failed'], fails: 'FailureStaysVisible' },
  'broken-called-finished': { ...pair, Quits: 1, Break: ['stage'], fails: 'FinishedMeansDone' },
  'broken-workflow-turn': { ...pair, Flow: true, TurnEnds: 1, Break: ['turn'], fails: 'NoStepAfterItsTurn' },
  'broken-workflow-handing': { ...pair, Flow: true, TurnEnds: 1, Break: ['handing'], fails: 'NoStepAfterItsTurn' },
  'broken-workflow-step': { ...pair, Flow: true, TurnEnds: 1, Break: ['steps'], fails: 'StepsStopWithTheirTurn' },
  'broken-unlock': { ...chain, Break: ['unlock'], SPECIFICATION: 'FairSpec', PROPERTY: 'EveryTaskEnds', fails: 'EveryTaskEnds' },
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
  const file = join(folder, `handed-out-work-${names[0]}.cfg`)
  writeFileSync(file, config(checks[names[0]]))
  console.log(file)
  process.exit(0)
}

const printed = spawnSync('sh', [join(here, '..', 'tools.sh')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
if (printed.status !== 0) process.exit(2)
const tool = name => new RegExp(`^export ${name}='(.*)'$`, 'm').exec(printed.stdout)[1]

const folder = mkdtempSync(join(tmpdir(), 'handed-out-work-'))
copyFileSync(join(here, 'HandedOutWork.tla'), join(folder, 'HandedOutWork.tla'))
let wrong = 0
for (const name of names) {
  const check = checks[name]
  const started = Date.now()
  writeFileSync(join(folder, name + '.cfg'), config(check))
  // One worker for a rule that must break: the path TLC prints is then a shortest one.
  const { stdout, stderr } = spawnSync(tool('JAVA'), ['-XX:+UseParallelGC', '-cp', tool('TLA2TOOLS'), 'tlc2.TLC',
    '-workers', check.fails ? '1' : 'auto', '-metadir', join(folder, name), '-config', name + '.cfg', 'HandedOutWork.tla'],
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
