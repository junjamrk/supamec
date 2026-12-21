import { execFile, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { createEventQueue, sanitizeChildEnv, type NdjsonSpawnLike, type Runner } from '../../core/sdk/index.ts'

type Tool = 'dws' | 'lark-cli'
export interface OfficeCli {
  run: Runner
  subscribe(tool: Tool, args: readonly string[]): NdjsonSpawnLike & { stdin: { end(): void } }
}
export type CliFactory = (profile: string) => OfficeCli

function childEnv() {
  return sanitizeChildEnv({
    runtimeId: 'office-source',
    extraEnv: { LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' },
  })
}

export const localCli: CliFactory = () => ({
  async run(command, args) {
    if (command !== 'lark-cli' && command !== 'dws') throw new Error('Unsupported source tool')
    try {
      const { stdout } = await promisify(execFile)(command, args, {
        shell: false, timeout: 20_000, maxBuffer: 4 * 1024 * 1024, env: childEnv(),
      })
      return { exitCode: 0, stdout, stderr: '' }
    } catch { throw new Error('Source command failed') }
  },
  subscribe(tool, args) {
    const child = spawn(tool, args, { shell: false, stdio: 'pipe', env: childEnv() })
    child.stdin.on('error', () => {})
    return child
  },
})

export async function* consume(
  cli: OfficeCli, command: Tool, subscriptions: readonly string[][], signal: AbortSignal,
  onStartupFailure?: (args: readonly string[]) => void,
  holdMs?: (args: readonly string[]) => number,
): AsyncGenerator<{ event: unknown; subscription: readonly string[] }> {
  if (signal.aborted) return
  const events = createEventQueue<{ line: string; subscription: readonly string[] }>(signal)
  const held = new Set<NodeJS.Timeout>()
  const close: (() => void)[] = []
  let stopped = false
  const shutdown = () => {
    stopped = true
    for (const timer of held) clearTimeout(timer)
    held.clear()
    for (const finish of close.splice(0).reverse()) finish()
  }
  signal.addEventListener('abort', shutdown, { once: true })
  try {
    for (const args of subscriptions) {
      let ready = false
      const fail = () => {
        if (stopped || signal.aborted) return
        if (!ready) onStartupFailure?.(args)
        events.fail(new Error('Source event stream unavailable'))
      }
      let child: ReturnType<OfficeCli['subscribe']>
      try { child = cli.subscribe(command, args) } catch { fail(); break }
      child.on('error', fail)
      child.on('close', fail)
      const timer = setTimeout(fail, 20_000)
      close.push(() => {
        clearTimeout(timer)
        child.stdin.end()
        child.kill('SIGTERM')
      })
      if (!child.stdout || !child.stderr) throw new Error('Source stream missing')
      const errors = createInterface({ input: child.stderr, crlfDelay: Infinity })
      const output = createInterface({ input: child.stdout, crlfDelay: Infinity })
      output.pause()
      errors.on('line', line => {
        if (/^\[event\] ready event_key=\S+/u.test(line)) {
          clearTimeout(timer)
          ready = true
          output.resume()
        }
      })
      errors.on('error', fail)
      output.on('error', fail)
      const delay = holdMs?.(args) ?? 0
      output.on('line', line => {
        if (!line.trim() || stopped) return
        const packet = { line, subscription: args }
        if (!delay) return events.push(packet)
        if (held.size >= 1024) return fail()
        const timer = setTimeout(() => {
          held.delete(timer)
          events.push(packet)
        }, delay)
        held.add(timer)
      })
      close.push(() => { output.close(); errors.close() })
    }
    for await (const { line, subscription } of events) {
      let event: unknown
      try { event = JSON.parse(line) } catch { continue }
      yield { event, subscription }
    }
  } finally {
    signal.removeEventListener('abort', shutdown)
    shutdown()
  }
}
