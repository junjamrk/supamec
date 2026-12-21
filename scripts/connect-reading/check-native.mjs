// Run the shipping Mac views and a disposable Core. Only the check window receives events.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { nativeProgram } from '../session-model/native-program.mjs'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { leakCheck } from './scan.mjs'
import { addReader, demoReading } from './check-wait.mjs'
import { meteredDemo } from './check-limits.mjs'
import { checkReceiptBoundaries } from './receipt-boundaries.mjs'
import { checkLimits, meteredAccount } from './native-limits.mjs'
import { prepareBriefing, tokens } from './briefing.mjs'

async function checkNative() {
  const [executable, directory, scenario = 'connect-welcome', language = 'zh'] = process.argv.slice(2)
  assert.equal(process.platform, 'darwin')
  const program = realpathSync(executable)
  const resources = realpathSync(resolve(import.meta.dirname, '../../clients/supamec-mac/.build/debug'))
  const variants = [['zh','zh',1440], ['en','en',1440], ['dark','zh',1440], ['1100','en',1100]]
  const selected = process.env.CONNECT_VARIANT ?? language
  const screens = selected === 'all' ? variants : variants.filter(([name]) => name === selected)
  assert(screens.length)
  const scenarios = {
    'connect-limits': {args:[...meteredDemo,'--programs'], setup:meteredAccount, interact:checkLimits},
    'connect-briefing': {args:meteredDemo, setup:briefing, interact:briefActions},
    'connect-history': {args:[...demoReading,'--fresh','--archive'], interact:history},
    'connect-programs': {args:[...demoReading,'--fresh','--programs'], interact:programs},
    'connect-welcome': { args: [...demoReading, '--fresh'], interact: welcome },
  }
  const list = scenario === 'connect-all' ? Object.keys(scenarios)
    : scenario === 'connect-sources' ? ['connect-history', 'connect-programs'] : [scenario]
  for (const run of list) {
    const lab = scenarios[run]
    assert(lab, 'Unknown scenario')
    for (const [id, lang, width] of screens) {
      const sub = join(directory, run, id)
      mkdirSync(sub, { recursive: true })
      const output = realpathSync(sub)
      const estimates = id === 'dark' && ['connect-briefing','connect-limits'].includes(run)
      const args = estimates ? [...new Set([...lab.args, '--estimate-usage', '--programs'])] : lab.args
      await withDemo(args, async host => {
        const { root, stateDir, api, rows } = host
        const overrides = await lab.setup?.(host, estimates)
        const home = join(root, 'mac')
        mkdirSync(home)
        const options = ['-desktop.language', lang, '-desktop.notifications', 'NO']
        if (id === 'dark') options.push('-supamec.workbench.colorTheme', 'supamec-dakar-night')
        const secret = randomBytes(24).toString('hex')
        const scan = leakCheck([secret])
        const child = spawn(nativeProgram(program, home), options, {
          cwd: home, stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            HOME: home, TMPDIR: home, CFFIXED_USER_HOME: home, PATH: '/usr/bin:/bin',
            MEC_NETWORK_DISABLED: '1', MEC_STATE_DIR: stateDir, PACKAGE_RESOURCE_BUNDLE_PATH: resources,
            CHECK_CORE: host.core, CHECK_WORKSPACE: host.workspace, CHECK_OUTPUT: output, CHECK_RUN: run, CHECK_PROVIDER: host.provider,
            CHECK_SIZE: width + 'x960', CHECK_VARIANT: id, ...overrides,
          },
        })
        const done = once(child, 'close')
        let log = '', err = ''
        child.stdout.setEncoding('utf8').on('data', s => { log += s })
        child.stderr.setEncoding('utf8').on('data', s => { err += s })
        child.stdin.end(run === 'connect-welcome' ? secret : '')
        const timer = setTimeout(() => child.kill('SIGKILL'), 115_000)
        const exchange = async (name, verify) => {
          await until(() => child.exitCode !== null || existsSync(join(home,name)), name, 44000)
          assert(child.exitCode === null, 'Closed before ' + name)
          scan.ps(child.pid)
          await verify?.()
          writeFileSync(join(home, name + '.ok'), '', { flag:'wx' })
        }
        try {
          await lab.interact(host, exchange, overrides)
          const [code] = await done
          assert.equal(code, 0)
          assert(log.includes('PASS native window'))
          if (run === 'connect-limits') await checkReceiptBoundaries(host)
          else assert.equal(rows('SELECT COUNT(*) n FROM personal_outbound_intents')[0].n,0)
          scan.ps(host.pid)
          scan.clean(host.stderr())
          const count = scan.files(root)
          console.log('PASS', run, id, count, 'isolated files and ps clean, no sends',
            (await api('models/usage')).totals.calls, 'calls')
        } finally {
          clearTimeout(timer)
          if (child.exitCode === null) child.kill('SIGKILL')
          await done
          scan.clean(log + err)
          console.log(log.trim())
          if (child.exitCode !== 0) console.log(err.trim().slice(-800))
        }
      }, { stderr:true })
    }
  }

  async function welcome({ api }, exchange) {
    const connections = () => api('models/connections')
    await exchange('provider-added', async () => {
      const state = await connections()
      const [first] = state.providers
      assert.equal(first.name, 'Loopback')
      assert(first.keyStored && first.local)
      assert.equal(state.reading.id, first.id)
      assert.equal(state.thinking.id, first.id)
      assert.equal((await api('models/usage')).totals.calls, 0)
    })
    await exchange('chief-answer', async () => {
      assert.equal((await api('models/usage')).totals.calls, 1)
      const query = { use:'reading', offset:0 }
      for (let i = 0; i < 16; i++) {
        const result = await api('models/reading/measure','POST',query)
        assert.equal(result.completed, (i+1)*25)
        Object.assign(query,{run:result.run,offset:result.completed})
      }
      assert.equal((await api('learning/feed')).items.filter(row => row.title.endsWith('/measured')).length,7)
    })
    await exchange('shadow-selected', async () => {
      const {providers, thinking, reading, shadow} = await connections()
      assert.equal(providers.length, 1)
      assert(providers[0].keyStored)
      assert.equal(providers[0].name, 'Loopback 2')
      for (const choice of [thinking, reading, shadow]) assert.equal(choice.id, providers[0].id)
      assert.equal(thinking.model, 'fixture-a')
      assert.equal(reading.model, 'fixture-a')
      assert.equal(shadow.model, 'fixture-b')
      assert.equal((await api('models/usage')).totals.calls, 17)
    })
    await exchange('provider-removed', async () => {
      const state = await connections()
      assert.deepEqual(state.providers,[])
      assert(!state.thinking && !state.reading && !state.shadow)
      assert.equal((await api('models/usage')).totals.calls, 18)
    })
  }

  async function history(ctx, exchange) {
    const {api} = ctx
    const status = async () => (await api('models/reading/history')).items.find(row => row.source === 'slack')
    let room
    let before
    const matches = async () => (await api('models/reading/depth')).items.find(row => row.session === room.id)
    await exchange('archive-start', async () => {
      const view = await status()
      assert.equal(view.estimate.tokens, 22000)
      assert(!view.progress?.total)
      assert.equal((await api('models/usage')).totals.calls, 0)
    })
    await exchange('archive-imported', async () => {
      await until(async () => (await status()).progress?.total === 224, 'all history archived')
      assert.equal((await status()).progress.judged, 0)
      assert.equal((await api('models/usage')).totals.calls, 0)
      room = (await api('sessions')).sessions.find(s => s.kind==='group' && s.source?.id==='slack')
      assert(room)
      before = room.level
    })
    await exchange('archive-continue', async () => {
      await addReader(ctx)
      await until(async () => (await status()).progress?.complete === 224, 'read imported history')
    })
    await exchange('depth-pinned', async () => {
      await until(async () => (await matches())?.pinned, 'depth pin')
      assert.equal((await matches()).level,'judge')
      assert.equal((await api('sessions/'+room.id)).session.level, before)
    })
    await exchange('depth-auto', async () => {
      assert.equal((await matches()).pinned, false)
      assert.equal((await api('sessions/'+room.id)).session.level, before)
      assert.equal((await status()).progress.complete, 224)
    })
  }

  async function programs({api,command,rows}, exchange) {
    const codex = async () => (await api('runtimes/programs')).programs.find(p => p.id==='codex')
    await exchange('hidden', async () => {
      await until(async () => (await codex()).hidden, 'hidden')
    })
    await exchange('visible', async () => {
      await until(async () => !(await codex()).hidden,'visible')
      await command('programs missing')
    })
    await exchange('missing', async () => {
      assert.equal((await codex()).state,'adapter_missing')
      await command('programs logout')
    })
    await exchange('logout', async () => {
      assert.equal((await codex()).state,'signed_out')
      await command('programs ready')
      await command('programs new')
    })
    await exchange('unconfirmed', async () => {
      const c = await api('models/connections')
      assert(!c.reading && !c.subscriptions.length)
    })
    await exchange('program-chief', async () => {
      const c = await api('models/connections')
      assert.equal(c.thinking.id,'codex')
      assert(!c.reading && !c.subscriptions.length)
      const {items} = await api('models/usage')
      assert.equal(items.length,1)
      assert.equal(items[0].program,'codex')
      assert.equal(items[0].outcome,'ok')
    })
    await exchange('claude-chief', async () => {
      const c = await api('models/connections')
      assert.equal(c.thinking.id, 'claude-code')
      assert(!c.reading && !c.subscriptions.length)
      const {items} = await api('models/usage')
      assert.equal(items.length, 2)
      assert.deepEqual(items.map(item => item.program).sort(), ['claude-code', 'codex'])
      assert(items.every(item => item.outcome === 'ok'))
    })
    await exchange('dock-tasks', async () => {
      const {items} = await api('models/usage')
      assert.equal(items.length, 4)
      const tasks = items.filter(item => item.purpose === 'assistant')
      assert.deepEqual(tasks.map(item => item.program).sort(), ['claude-code', 'codex'])
      for (const task of tasks) {
        assert.equal(task.origin, 'owner')
        assert.equal(task.outcome, 'ok')
        const [session] = rows('SELECT state, summary FROM sessions WHERE session_id=?', task.session)
        assert.equal(session.state, 'waiting')
        assert(session.summary.includes('Fixture completed: Dock run ' + task.program))
      }
    })
  }

  async function briefing(ctx, estimates) {
    const {daily, session, usage} = await prepareBriefing(ctx, estimates)
    return {
      CHECK_READING_CHIEF: tokens(usage.owner), CHECK_READING_BACKGROUND: tokens(usage.reading),
      CHECK_READING_DAY: usage.day, CHECK_READING_ID: daily.routineId, CHECK_READING_SESSION: session,
      CHECK_READING_RUN: tokens(daily.averageUsage), CHECK_READING_CALLS: String(ctx.rows('SELECT 1 FROM model_usage').length),
    }
  }

  async function briefActions({api, rows}, exchange, expected) {
    await exchange('read-routine', async () => {
      const task = (await api('routines/'+expected.CHECK_READING_ID)).routine
      const {items} = await api('routines/'+task.routineId+'/runs')
      assert.equal(task.readingWait,'paused')
      assert.equal(task.averageUsage.runs,1)
      assert.equal(tokens(task.averageUsage),expected.CHECK_READING_RUN)
      assert.equal(items.length,3)
      assert.deepEqual(items.map(run=>run.state), ['waiting','waiting','idle'])
      assert.equal(rows('SELECT 1 FROM model_usage').length, Number(expected.CHECK_READING_CALLS))
    })
  }
}

if (import.meta.main) await checkNative()
