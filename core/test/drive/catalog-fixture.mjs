// Preloaded only for the isolated catalog demo. Keep one private launcher for the fixed arithmetic fixture.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

const launch = childProcess.spawn
const nativeSpawn = childProcess.ChildProcess.prototype.spawn
function restrictLaunch() {
  let approved
  function blocked() {
    throw new Error('Unexpected catalog subprocess')
  }
  for (const name of ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork']) {
    childProcess[name] = blocked
  }
  // A direct ChildProcess call must not bypass the exported spawn guard.
  childProcess.ChildProcess.prototype.spawn = function (request) {
    const permit = approved
    approved = undefined
    if (!permit) blocked()
    assert.equal(request.file, sandbox)
    assert.equal(request.cwd, permit.cwd)
    assert.deepEqual(request.args, [sandbox, ...permit.argv])
    return nativeSpawn.call(this, request)
  }
  return (argv, options) => {
    approved = { cwd: options.cwd, argv }
    try { return launch(sandbox, argv, options) }
    finally { approved = undefined }
  }
}
const launchChecked = restrictLaunch()
syncBuiltinESMExports()

const sandbox = '/usr/bin/sandbox-exec'
const program = "import target from './subject.mjs';const results=[];" +
  'for (const args of [[9,4],[-2,7]]) results.push(await target(...args));' +
  'console.log(JSON.stringify(results.map(x=>[typeof x,x])))'
const command = [process.execPath, '--input-type=module', '--eval', program]

function privateFile(root, dir, pattern, name) {
  assert.equal(dirname(dir), root)
  assert.equal(realpathSync(dir), dir)
  assert.match(basename(dir), pattern)
  const folder = lstatSync(dir)
  assert(folder.isDirectory() && folder.uid === process.getuid() && !(folder.mode & 0o077))
  assert.deepEqual(readdirSync(dir), [name])
  const fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const file = fstatSync(fd)
    assert(file.isFile() && file.nlink === 1 && file.uid === folder.uid && !(file.mode & 0o077) && file.size < 65536)
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

export async function arithmeticSandbox(root) {
  assert.equal(process.platform, 'darwin')
  assert.equal(tmpdir(), root)
  assert.equal(realpathSync(sandbox), sandbox)
  const binary = lstatSync(sandbox)
  assert(binary.isFile() && binary.uid === 0 && !(binary.mode & 0o022))
  const { buildSeatbeltProfile } = await import('../../../core/runtime/sandbox/seatbelt.ts')
  const operators = ['-', '*', '+']
  return (file, args, options) => {
    assert.equal(file, sandbox)
    const { cwd, env: { TMPDIR } } = options
    const env = {
      HOME: join(root, 'home'), PATH: join(root, 'bin'), TMPDIR,
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    }
    const stdio = ['ignore', 'pipe', 'pipe']
    assert.deepEqual(options, { cwd, env, stdio })
    assert.deepEqual(args, ['-f', join(TMPDIR, 'command.sb'), ...command])
    const profile = privateFile(root, TMPDIR, /^aiu-sb-cmd-[a-zA-Z0-9]{6}$/, 'command.sb')
    const source = privateFile(root, cwd, /^supamec-workflow-[a-zA-Z0-9]{6}$/, 'subject.mjs')
    const operator = operators.shift()
    assert(operator && source === 'export default (a, b) => a ' + operator + ' b\n')
    assert.equal(profile, buildSeatbeltProfile({
      cwd, readOnly: true, writableRoots: [], sessionTmpDir: TMPDIR, allowNetwork: false,
      extraAllowRead: [cwd, dirname(process.execPath), dirname(realpathSync(process.execPath))],
    }))
    assert(profile.includes('(deny default)') && profile.endsWith('(deny network*)\n'))
    // Pass the checked profile bytes inline. No shell, second profile read or unsandboxed fallback.
    const argv = ['-p', profile, ...command]
    const child = launchChecked(argv, { cwd, env, stdio })
    let stdout = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.on('close', code => process.send?.({ operator, code, stdout: stdout.trim() }))
    return child
  }
}

export { model } from './catalog-model.mjs'
