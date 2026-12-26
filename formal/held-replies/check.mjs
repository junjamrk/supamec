// node formal/held-replies/check.mjs [case ...] or --cfg case for /statechart.
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const here = import.meta.dirname
const base = readFileSync(join(here, 'HeldReplies.cfg'), 'utf8')
const checks = new Map()
for (const [scenario, guards] of Object.entries({
  hold: {
    snapshot: 'TicketRequiresClosure', claim: 'OnlyClaimReady', pointer: 'NoLostReply', withdraw: 'CanRehold',
    notice: 'HoldVisible', release: 'CanRelease', reopen: 'NoStaleProof',
  },
  race: {
    cleanup: 'ClosedStopsWork', closed: 'ClosedStopsWork', late: 'NoLateSend', newer: 'NoOldHead',
    lowered: 'NoOldLevel', restored: 'NoOldLevel', priority: 'AnswerFirst', serial: 'OneCopy',
  },
  receipt: {
    active: 'LiveWriterOwnsClaim', route: 'OriginalChannel', allRoutes: 'CanRecover', later: 'CanRecover', retry: 'OneCopy',
    chatNotice: 'UnknownVisible',
  },
  joined: {},
})) {
  const config = base.replace('Scenario = "hold"', 'Scenario = "' + scenario + '"')
  checks.set(scenario, { config })
  for (const [guard, fails] of Object.entries(guards)) {
    const broken = config.replace('Break = "none"', 'Break = "' + guard + '"')
    checks.set('broken-' + guard, { config: broken.split('INVARIANT')[0] + 'INVARIANT ' + fails + '\n', fails })
  }
}
checks.set('broken-progress', {
  config: base.replace('Break = "none"', 'Break = "release"').replace(/^INVARIANT .*$/gm, ''),
  fails: 'Progress',
})

const args = process.argv.slice(2)
const cfg = args[0] === '--cfg'
const names = cfg ? [args[1]] : args.length ? args : [...checks.keys()]
for (const name of names) {
  if (!checks.has(name)) throw new Error('Unknown check: ' + name)
}
if (cfg) {
  const folder = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'supamec-formal', 'cfg', 'held-replies')
  mkdirSync(folder, { recursive: true })
  const path = join(folder, names[0] + '.cfg')
  writeFileSync(path, checks.get(names[0]).config)
  console.log(path)
  process.exit(0)
}

const env = execFileSync('sh', [join(here, '..', 'tools.sh')], { encoding: 'utf8' })
const { JAVA, TLA2TOOLS } = Object.fromEntries([...env.matchAll(/^export (\w+)='(.*)'$/gm)].map(([, k, v]) => [k, v]))
const scratch = mkdtempSync(join(tmpdir(), 'held-replies-'))
try {
  copyFileSync(join(here, 'HeldReplies.tla'), join(scratch, 'HeldReplies.tla'))
  for (const name of names) {
    const { config, fails } = checks.get(name)
    writeFileSync(join(scratch, 'HeldReplies.cfg'), config)
    const run = spawnSync(JAVA, ['-XX:+UseParallelGC', '-cp', TLA2TOOLS, 'tlc2.TLC', '-workers', '3',
      '-metadir', join(scratch, name), '-config', 'HeldReplies.cfg', 'HeldReplies.tla'], { cwd: scratch, encoding: 'utf8' })
    if (run.error) throw run.error
    const output = run.stdout + run.stderr
    const rule = /Error: Invariant (\w+) is violated/.exec(output)?.[1]
      ?? (output.includes('Error: Temporal properties were violated.') ? 'Progress' : undefined)
    const states = [...output.matchAll(/([\d,]+) distinct states found/g)].at(-1)?.[1]
    const ok = fails ? rule === fails : run.status === 0 && output.includes('No error has been found.')
    console.log(ok ? 'as expected' : 'UNEXPECTED', name.padEnd(19), rule ? 'breaks ' + rule : ok ? 'holds' : 'unfinished', states, 'states')
    if (!ok) {
      process.exitCode = 1
      console.error(output.slice(-4500))
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
