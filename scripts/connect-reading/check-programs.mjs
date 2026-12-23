import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { openTab } from '../session-model/edge.mjs'

const out = resolve(process.argv[2] ?? '.audit/connect-reading/programs')
const all = process.argv.includes('--all')
const variants = [['zh', 'zh', 'light', 1440], ['en', 'en', 'light', 1440],
  ['dark', 'zh', 'dark', 1440], ['1100', 'en', 'light', 1100]]
for (const [variant, lang, theme, width] of all ? variants : variants.slice(0, 1)) {
  const directory = all ? join(out, variant) : out
  mkdirSync(directory, { recursive: true })
  console.log('Dock tasks', variant)
  await withDemo(['--reading-lab', '--programs', '--fresh', '--verify-sources'], async ctx => {
    const { api, command, rows, stderr, workspace, stateDir } = ctx
    const list = async (method, body) => {
      const { programs } = await api('runtimes/programs', method, body)
      // 方向第 5 节新增 Pi。原有 24 项仍须齐全，Pi 单列。
      assert.equal(programs.filter(p => p.id !== 'pi').length, 24)
      assert.equal(programs.length, 25)
      assert.equal(new Set(programs.map(p => p.id)).size, 25)
      assert.equal(programs.find(p => p.id === 'pi')?.label, 'Pi')
      for (const p of programs) {
        assert(!Object.hasOwn(p, 'path'))
        assert(!JSON.stringify(p).includes(ctx.root))
      }
      return Object.fromEntries(programs.map(p => [p.id, p]))
    }
    const visible = async specId => (await api('sessions')).sessions.some(s => s.kind === 'assistant' && s.specId === specId)
    const initial = await list()
    const codex = initial.codex.specId, claude = initial['claude-code'].specId
    console.log('Discovery', Object.values(initial).filter(p => ['codex', 'claude-code'].includes(p.id)).map(p => [p.id, p.state, p.version, p.canRead]))
    assert(codex && claude)
    const probe = await api('runtimes/probe')
    for (const id of ['codex', 'claude-code']) {
      assert.equal(initial[id].state, 'ready')
      assert.equal(initial[id].canRead, true)
      assert.equal(probe.runtimes['acp:' + id].available, true)
      assert(!JSON.stringify(probe.runtimes['acp:' + id]).includes(ctx.root))
      assert(await visible(initial[id].specId))
    }
    const { browser, page, errors } = await openTab({ url: ctx.web, lang, theme, width })
    try {
      page.setDefaultTimeout(12000)
      await page.locator('#mec-boot-splash').waitFor({ state: 'detached', timeout: 20000 })
      for (const id of [codex, claude]) {
        const slot = page.locator('#dock-groups [data-rt="' + id + '"]')
        await slot.waitFor()
        await slot.click()
        await page.locator('#rt-draft-cwd').fill(workspace)
        const prompt = 'Dock run ' + id
        await page.locator('#rt-draft-prompt').fill(prompt)
        await page.locator('#rt-draft-send').click()
        await until(() => rows("SELECT session_id FROM sessions WHERE state='waiting' AND summary LIKE ?", '%Fixture completed:%' + prompt + '%')[0], 'ACP reply from the Dock', 15000)
        await page.locator('#stage-body').getByText('Fixture completed: ' + prompt, { exact: false }).first().waitFor()
        await page.screenshot({ path: join(directory, id.split('-')[1] + '-task.png') })
      }
      const tasks = (await api('models/usage')).items
      assert.deepEqual(tasks.map(item => item.program).sort(), ['claude-code', 'codex'])
      assert(tasks.every(row => row.purpose === 'assistant' && row.origin === 'owner' && row.outcome === 'ok'))
      assert.equal(rows('SELECT COUNT(*) n FROM personal_outbound_intents')[0].n, 0)
      assert.deepEqual(errors.map(e => [e.kind, e.status]), [])
      console.log('PASS fresh state, two automatic assistants visible in the Dock, both completed tasks from the browser')
    } finally { await browser.close() }
    await api('harness/specs/' + codex, 'PATCH', { name: 'Edited local assistant' })
    assert.equal((await list()).codex.edited, true)
    await command('programs missing')
    assert.equal((await list()).codex.state, 'ready', 'reading the list should not launch a probe')
    const missing = await list('POST')
    for (const id of ['codex', 'claude-code']) {
      const p = missing[id]
      assert.equal(p.state, 'adapter_missing')
      assert.equal(p.canRead, true)
      assert.equal(p.action?.command, 'npm install -g @agentclientprotocol/' + (id === 'codex' ? 'codex-acp' : 'claude-agent-acp'))
    }
    assert(await visible(codex))
    assert(!await visible(claude))
    console.log('PASS missing adapters, exact install commands, edited assistant kept, untouched assistant hidden')
    await command('programs logout')
    const logout = await list('POST')
    assert.equal(logout.codex.state, 'signed_out')
    assert.equal(logout.codex.action.command, 'codex login')
    assert.equal(logout['claude-code'].action.command, 'claude auth login')
    assert.equal(logout['claude-code'].canRead, false)
    await command('programs ready')
    await command('programs new')
    assert.equal((await list()).opencode.state, 'not_installed')
    const added = await list('POST')
    assert.equal(added.opencode.state, 'ready')
    assert(await visible(added.opencode.specId))
    assert.equal(added['claude-code'].specId, claude)
    assert(await visible(claude))
    console.log('PASS status-only login checks, explicit rescan discovers a new native ACP program, same assistant restored')
    await list('PATCH', { id: 'claude-code', hidden: true })
    assert(!await visible(claude))
    await command('restart')
    assert((await list())['claude-code'].hidden)
    assert(!await visible(claude))
    assert.equal((await api('harness/specs/' + codex)).spec.name, 'Edited local assistant')
    await list('PATCH', { id: 'claude-code', hidden: false })
    assert(await visible(claude))
    assert(!stderr().includes('Logged in') && !stderr().includes('loggedIn'))
    assert.equal(rows('SELECT count(*) AS n FROM program_assistants')[0].n, 3)
    assert(!existsSync(join(stateDir, 'agents')) || !readdirSync(join(stateDir, 'agents'), { recursive: true }).some(path => path.includes('program-')))
    console.log('PASS no config edits, hidden preference and name survived restart, one link per program, no status output in log')
  }, { stderr: true })
}
