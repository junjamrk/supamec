import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { it } from 'node:test'
import { bootAcpDaemon } from './acp-daemon-fixture.ts'

const stamp = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name)).sort().map(path => `${path}:${statSync(path).mtimeMs}`)

it('lists the skills in the agents\' own folders and enabled plugins, shows their text, and leaves those folders alone', async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'inherited-home-')))
  const before = process.env.HOME
  process.env.HOME = home
  t.after(() => { process.env.HOME = before; rmSync(home, { recursive: true, force: true }) })
  const write = (path: string, text: string) => { mkdirSync(dirname(join(home, path)), { recursive: true }); writeFileSync(join(home, path), text) }
  const skill = (dir: string, name: string) => write(`${dir}/SKILL.md`, `---\nname: ${name}\ndescription: About ${name}\n---\nSteps of ${name}.\n`)
  skill('.codex/skills/.system/images', 'images')
  skill('elsewhere/linked', 'linked')
  mkdirSync(join(home, '.claude/skills'), { recursive: true })
  symlinkSync(join(home, 'elsewhere/linked'), join(home, '.claude/skills/linked'))
  const plugins = '.claude/plugins/cache/shop'
  write(`${plugins}/kit/1.0.0/.claude-plugin/plugin.json`, JSON.stringify({ name: 'kit', skills: ['./skills/deep/review'] }))
  skill(`${plugins}/kit/1.0.0/skills/deep/review`, 'review')
  skill(`${plugins}/kit/1.0.0/skills/draft`, 'draft')
  skill(`${plugins}/off/1.0.0/skills/hidden`, 'hidden')
  write('.claude/plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: {
    'kit@shop': [{ scope: 'user', installPath: join(home, plugins, 'kit/1.0.0') }],
    'off@shop': [{ scope: 'user', installPath: join(home, plugins, 'off/1.0.0') }],
  } }))
  write('.claude/settings.json', JSON.stringify({ enabledPlugins: { 'kit@shop': true, 'off@shop': false } }))
  skill('.codex/plugins/cache/market/plan/2.0.0/skills/plan', 'plan')
  write('.codex/config.toml', '[plugins."plan@market"]\nenabled = true\n\n[plugins."gone@market"]\nenabled = true\n')
  cpSync(join(home, 'elsewhere/linked'), join(home, '.gemini/config/plugins/mail/skills/mail'), { recursive: true })
  const untouched = () => ['.claude', '.codex', '.gemini'].flatMap(dir => stamp(join(home, dir)))
  const files = untouched()

  const core = await bootAcpDaemon(t)
  const { body } = await core.api('GET', '/api/skills')
  const found = body.inherited as Array<{ name: string, path: string, program: string, plugin?: string }>
  assert.deepEqual(found.map(({ name, program, plugin }) => [name, program, plugin]), [
    ['images', 'Codex', undefined], ['linked', 'Claude Code', undefined], ['linked', 'Antigravity', 'mail'],
    ['plan', 'Codex', 'plan'], ['review', 'Claude Code', 'kit'],
  ])
  const review = found.at(-1)!
  assert.match((await core.api('GET', `/api/skills/text?path=${encodeURIComponent(review.path)}`)).body.text, /Steps of review/u)
  assert.equal((await core.api('GET', `/api/skills/text?path=${encodeURIComponent(join(home, '.claude/settings.json'))}`)).status, 404)
  assert.deepEqual(untouched(), files)
})
