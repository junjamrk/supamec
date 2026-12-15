import { ScopedBindings } from '../scoped-bindings.ts'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { sanitizeChildEnv } from '../runtime/sandbox.ts'
import { ReadSlots } from './read-slot.ts'

export type Result = { exitCode: number; stdout: string; stderr: string }
export type Runner = (command: string, args: readonly string[]) => Promise<Result>
export type ExecReadValidator = (command: string, args: readonly string[]) => void

export class ExecCommands {
  readonly slots: ReadSlots

  constructor(slots = new ReadSlots()) { this.slots = slots }

  private readonly validators = new ScopedBindings<ExecReadValidator>()
  private readonly env = new ScopedBindings<string>()

  registerExecReadValidator(command: string, validator: ExecReadValidator): () => void {
    return this.validators.register(command, validator)
  }

  registerCommandEnvAllowlist(env: Readonly<Record<string, string>>): () => void {
    const releases = Object.entries(env).map(([key, value]) => this.env.register(key, value))
    return () => { for (const release of releases) release() }
  }

  assertExecCommandAllowed(command: string, args: readonly string[]): void {
    const validator = this.validators.get(command)
    if (!validator) throw Error('Unsupported CLI command: ' + command)
    validator(command, args)
  }

  execCommandDigest(command: string, args: readonly string[]): string {
    this.assertExecCommandAllowed(command, args)
    return createHash('sha256').update(JSON.stringify([command, ...args])).digest('hex')
  }

  buildExecChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
    return buildExecChildEnv(baseEnv, { envAllowlist: this.env.current() })
  }

  readCommand(command: string, args: readonly string[], limits: { timeoutMs: number; maxBytes: number }) {
    this.assertExecCommandAllowed(command, args)
    return this.slots.withReadSlot(() => {
      this.assertExecCommandAllowed(command, args)
      return execute(command, args, limits.timeoutMs, limits.maxBytes, this.buildExecChildEnv())
    })
  }

  readonly runCommand: Runner = (command, args) =>
    this.readCommand(command, args, { timeoutMs: 120_000, maxBytes: 64 * 1024 * 1024 })
}

export function buildExecChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: { envAllowlist?: Readonly<Record<string, string>> },
): Record<string, string> {
  return sanitizeChildEnv({
    baseEnv,
    envAllowlist: {
      ...(options?.envAllowlist ?? {}),
    },
    runtimeId: 'adapters-exec',
  })
}

/** Keep the recorder's process-group cleanup for companion CLIs that inherit the output pipes. */
async function execute(command: string, args: readonly string[], timeoutMs: number, limit: number, env: Record<string, string>): Promise<Result> {
  const child = spawn(command, args, {
    shell: false,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  })
  const stop = () => {
    if (!child.pid) return
    try { process.kill(-child.pid, 'SIGKILL') } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL') }
  }
  let size = 0, overflow = false, timedOut = false, launchError = ''
  const stdout: Buffer[] = [], stderr: Buffer[] = []
  const collect = (target: Buffer[], data: Buffer) => {
    if (overflow) return
    size += data.length
    if (size > limit) { overflow = true; stdout.length = 0; stderr.length = 0; stop(); return }
    target.push(data)
  }
  child.stdout.on('data', data => collect(stdout, data))
  child.stderr.on('data', data => collect(stderr, data))
  child.on('error', (e: NodeJS.ErrnoException) => { launchError = e.code ?? 'SPAWN_ERROR' })
  const timer = setTimeout(() => { timedOut = true; stop() }, timeoutMs)
  const code = await new Promise<number | null>(resolve => child.once('close', resolve))
  clearTimeout(timer)
  if (overflow) return { exitCode: 125, stdout: '', stderr: 'CLI response too large' }
  return {
    exitCode: timedOut ? 124 : launchError ? 127 : code ?? 1,
    stdout: Buffer.concat(stdout).toString(),
    stderr: Buffer.concat(stderr).toString() + (timedOut ? '\nCLI timeout' : launchError),
  }
}
