// The skills peer is simulated. Core, ACP, publication and rollback use the
// original session-model verification program, with an absolute fixture path.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readCli } from '../session-model/cli-fixture.mjs'
import { buildSkillCli } from './skill-cli.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'supamec-demo-')))
const binary = buildSkillCli(join(root, 'bin'))
assert.equal(realpathSync(binary), join(root, 'bin', 'codex'))
const home = join(root, 'home')
const workspace = join(root, 'workspace')
const stateDir = join(root, 'state')
const shared = join(home, '.agents', 'skills', 'paper')
const local = join(home, '.codex', 'skills')
for (const dir of [workspace, stateDir, local, shared]) mkdirSync(dir, { recursive: true, mode: 0o700 })
const host = { workspace, stateDir }
const initial = await readCli(host, binary, true)
assert.deepEqual(initial, [{ name: 'ledger-inspector', path: '~/.codex/skills/ledger-inspector/SKILL.md' }])
const path = join(shared, 'SKILL.md')
function update(name) {
  writeFileSync(path, ['---', 'name: ' + name, 'description: Local test', '---', '', 'Test only.', ''].join('\n'))
}
update('new-report')
symlinkSync(shared, join(local, 'mirror'))
const published = name => [...initial, { name, path: '~/.agents/skills/paper/SKILL.md' }]
assert.deepEqual(await readCli(host, binary), published('new-report'))
update('revised-report')
assert.deepEqual(await readCli(host, binary), published('revised-report'))
renameSync(path, join(shared, 'withdrawn.md'))
assert.deepEqual(await readCli(host, binary), initial)
const rejected = spawnSync(binary, ['app-server', '--stdio'], {
  env: { HOME: home, TMPDIR: root, PATH: '' }, cwd: workspace, input: '', timeout: 5000,
})
assert.equal(rejected.status, 65, 'The fixture must reject an unrecognized environment')
console.log('PASS offline skills fixture: config, listing, alias exclusion, edit, withdrawal, environment guard')
console.log('The following original checks use a fixture for CLI skills. No installed CLI is involved.')
execFileSync(process.execPath, [join(import.meta.dirname, '../session-model/verify-evolution.mjs'), binary], {
  env: { ...process.env, HOME: home, MEC_STATE_DIR: stateDir, PATH: join(root, 'bin') + ':/usr/bin:/bin' },
  stdio: 'inherit', timeout: 200000,
})
console.log('PASS verify-evolution.mjs exit 0 with the isolated test peer')
