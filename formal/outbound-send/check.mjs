// Checks formal/outbound-send with TLC. Usage: node formal/outbound-send/check.mjs [name ...]
//   (no name)      every check below; exit 0 only if each one ends as this file says it should
//   name ...       only those checks
//   --cfg name     print the path of the TLC config for one check, to read its result with /statechart
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

const base = readFileSync(join(here, 'OutboundSend.cfg'), 'utf8')
const kept = [...base.matchAll(/^INVARIANT (\w+)$/gm)].map(([, rule]) => rule)
const found = ['NotExpiredUnseen', 'SourceAskedBeforeUnknown',
  'SecondCopyOnlyAfterAsking', 'AskedDraftCanBeSent']
const Repair = ['handback', 'reconcile', 'resend']
const small = { Drafts: '{1}', Messages: 1, Kinds: ['undo'] }

// `fails` names the one rule TLC must report as broken. Without it, every rule listed must hold.
const checks = {
  code: { CheckErrors: 1 },
  posts: { Kinds: ['undo', 'post'], CheckErrors: 1 },
  breaker: { Limit: 1 },
  'no-crash': { Limit: 1, Crashes: 0, rules: [...kept, 'SourceAskedBeforeUnknown', 'SecondCopyOnlyAfterAsking'] },
  repaired: { Kinds: ['undo', 'silent', 'post'], CheckErrors: 1, Repair, rules: [...kept, ...found] },
  'repaired-breaker': { Kinds: ['undo', 'silent'], Limit: 1, Repair, rules: [...kept, ...found] },

  'finding-handback': { ...small, OwnerActs: 0, Crashes: 0, fails: 'NotExpiredUnseen' },
  'finding-never-asked': { ...small, OwnerActs: 0, fails: 'SourceAskedBeforeUnknown' },
  'finding-second-copy': { ...small, Kinds: ['post'], OwnerActs: 3, fails: 'SecondCopyOnlyAfterAsking' },
  'finding-resend': { ...small, OwnerActs: 1, Crashes: 0, fails: 'AskedDraftCanBeSent' },

  'broken-silent-restart': { ...small, Kinds: ['silent'], OwnerActs: 0, Break: ['orphans'], fails: 'DraftHasAKeeper' },
  'broken-silent-error': { ...small, Kinds: ['silent'], OwnerActs: 0, Crashes: 0, CheckErrors: 1, Break: ['orphans', 'catch'], fails: 'DraftHasAKeeper' },
  'broken-one-run': { ...small, OwnerActs: 0, Crashes: 0, Break: ['oneRun'], fails: 'OneReviewAtATime' },
  'broken-state': { OwnerActs: 1, Crashes: 0, Kinds: ['undo'], Break: ['state'], fails: 'SentAtMostOnce' },
  'broken-cancel': { ...small, Break: ['state', 'level', 'autonomyAt'], fails: 'NotAfterCancel' },
  'broken-edit': { ...small, Break: ['snapshot', 'revision'], fails: 'NotAfterEdit' },
  'broken-stop': { ...small, Break: ['stopHolds'], fails: 'NotAfterStop' },
  'broken-stop-snapshot': { ...small, Break: ['snapshot'], fails: 'NotAfterStop' },
  'broken-level': { ...small, Break: ['claimPermit'], fails: 'NotAfterLevelChange' },
  'broken-level-restored': { ...small, Break: ['autonomyAt'], fails: 'NotAfterLevelChange' },
  'broken-observe': { ...small, Break: ['claimPolicy'], fails: 'NotWhileObserving' },
  'broken-newer': { Kinds: ['undo'], Break: ['claimPermit'], fails: 'NotAfterNewerMessage' },
  'broken-window': { ...small, Break: ['window'], fails: 'NotInsideUndoWindow' },
  'broken-late': { ...small, OwnerActs: 0, Crashes: 0, Break: ['claimPolicy'], fails: 'NotAfterThirtyMinutes' },
  'broken-late-silent': { ...small, Kinds: ['silent'], OwnerActs: 0, Crashes: 0, Break: ['overdue'], fails: 'NotAfterThirtyMinutes' },
  'broken-review': { ...small, Break: ['review'], fails: 'OnlyWithReview' },
  'broken-refusal': { ...small, Break: ['refusal'], fails: 'OnlyWithReview' },
  'broken-breaker': { Kinds: ['undo'], Limit: 1, OwnerActs: 0, Break: ['breaker'], fails: 'SendsInARowLimited' },
  'broken-count': { Kinds: ['undo'], Limit: 1, OwnerActs: 0, Break: ['count'], fails: 'SendsInARowLimited' },
  'broken-recovery': { ...small, Break: ['recovery'], fails: 'NoSendLeftOpen' },
}

const text = value => Array.isArray(value) ? `{${value.map(item => `"${item}"`).join(', ')}}` : String(value)
function config({ fails, rules = fails ? [fails] : kept, ...constants }) {
  const lines = base.split('\n').filter(line => !line.startsWith('INVARIANT ')).map(line => {
    const name = /^  (\w+) = /.exec(line)?.[1]
    return name && name in constants ? `  ${name} = ${text(constants[name])}` : line
  })
  return [...lines, ...rules.map(rule => 'INVARIANT ' + rule), ''].join('\n')
}

function tools() {
  const printed = spawnSync('sh', [join(here, '..', 'tools.sh')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  if (printed.status !== 0) process.exit(2)
  return Object.fromEntries([...printed.stdout.matchAll(/^export (\w+)='(.*)'$/gm)].map(([, name, value]) => [name, value]))
}

function tlc(java, jar, folder, name, check) {
  // TLC 1.7.4 looks for the config beside the spec, so both go into the scratch folder.
  writeFileSync(join(folder, name + '.cfg'), config(check))
  const child = spawn(java, ['-XX:+UseParallelGC', '-cp', jar, 'tlc2.TLC', '-workers', 'auto', '-metadir', join(folder, name),
    '-config', name + '.cfg', 'OutboundSend.tla'], { cwd: folder, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', part => { output += part })
  child.stderr.on('data', part => { output += part })
  return new Promise(resolve => child.on('close', () => resolve(output)))
}

const args = process.argv.slice(2)
if (args[0] === '--cfg') {
  if (!checks[args[1]]) { console.error('Unknown check: ' + args[1]); process.exit(2) }
  const folder = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'supamec-formal', 'cfg')
  mkdirSync(folder, { recursive: true })
  const file = join(folder, args[1] + '.cfg')
  writeFileSync(file, config(checks[args[1]]).replace('SYMMETRY Symmetric\n', ''))
  console.log(file)
  process.exit(0)
}
const names = args.length ? args : Object.keys(checks)
const unknown = names.find(name => !checks[name])
if (unknown) { console.error('Unknown check: ' + unknown); process.exit(2) }

const { TLA2TOOLS, JAVA } = tools()
const folder = mkdtempSync(join(tmpdir(), 'outbound-send-'))
copyFileSync(join(here, 'OutboundSend.tla'), join(folder, 'OutboundSend.tla'))
let wrong = 0
for (const name of names) {
  const check = checks[name]
  const started = Date.now()
  const output = await tlc(JAVA, TLA2TOOLS, folder, name, check)
  const rule = /Error: Invariant (\w+) is violated/.exec(output)?.[1]
  const clean = output.includes('Model checking completed. No error has been found.')
  const ok = check.fails ? rule === check.fails : clean
  const states = [...output.matchAll(/(\d[\d,]*) distinct states found/g)].at(-1)?.[1] ?? '?'
  const result = rule ? 'breaks ' + rule : clean ? 'holds' : 'did not finish'
  console.log(`${ok ? 'as expected' : 'UNEXPECTED '}  ${name.padEnd(24)} ${result.padEnd(34)} ${states} states, ${((Date.now() - started) / 1000).toFixed(1)} s`)
  if (!ok) {
    wrong += 1
    console.log(output.split('\n').filter(line => !/^(Semantic|Parsing|Progress|Loading)/.test(line)).slice(-120).join('\n'))
  }
}
rmSync(folder, { recursive: true, force: true })
console.log(wrong ? `${wrong} of ${names.length} checks did not end as expected.` : `All ${names.length} checks ended as expected.`)
process.exit(wrong ? 1 : 0)
