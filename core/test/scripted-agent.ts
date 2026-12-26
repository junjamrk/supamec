import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AsyncEventQueue, RuntimeRegistry, type RuntimeAdapter, type RuntimeEvent, type RuntimeStartInput } from '../runtime/adapter.ts'

/** A coding agent the test finishes by hand. */
export class ScriptedAgent {
  readonly started: RuntimeStartInput[] = []
  readonly id: string
  readonly adapter: RuntimeAdapter
  private calls = 0
  private readonly queues = new Map<string, AsyncEventQueue<RuntimeEvent>>()

  constructor(id = 'acp:worker') {
    this.id = id
    this.adapter = {
      id,
      probe: async () => ({ available: true, canaryPassed: true, supportedTiers: ['seatbelt_ro', 'seatbelt_rw'] }),
      start: async input => {
        this.started.push(input)
        const queue = new AsyncEventQueue<RuntimeEvent>()
        this.queues.set(input.sessionId, queue)
        queue.push({ type: 'started', ...this.base(input.sessionId, input.runId) })
        return { sessionId: input.sessionId, runId: input.runId, runtimeId: id, sandboxTier: input.sandboxTier, nativeSessionId: `native-${input.sessionId}` }
      },
      steer: async () => {},
      abort: async (handle, reason) => {
        this.queues.get(handle.sessionId)?.push({ type: 'aborted', ...this.base(handle.sessionId, handle.runId), reason: reason ?? 'aborted' })
        this.queues.get(handle.sessionId)?.close()
      },
      dispose: async handle => { this.queues.get(handle.sessionId)?.close() },
      events: handle => this.queues.get(handle.sessionId)!,
    }
  }

  /** Reports one tool call, as an ACP agent does while it works. */
  step(sessionId: string, kind: string, toolName: string): void {
    const input = this.started.findLast(s => s.sessionId === sessionId)!
    const callId = `call-${this.calls += 1}`
    this.queues.get(sessionId)!.push({ type: 'tool_call', ...this.base(sessionId, input.runId), toolName, kind, callId } as RuntimeEvent)
    this.queues.get(sessionId)!.push({ type: 'tool_result', ...this.base(sessionId, input.runId), toolName, kind, callId } as RuntimeEvent)
  }

  finish(sessionId: string, text: string, costUsd?: number, tokens?: number): void {
    const input = this.started.findLast(s => s.sessionId === sessionId)!
    this.queues.get(sessionId)!.push({
      type: 'completed', ...this.base(sessionId, input.runId), text, stopReason: 'end_turn',
      ...(costUsd !== undefined || tokens !== undefined ? { usage: { inputTokens: tokens ?? 0, outputTokens: 0, ...(costUsd !== undefined ? { costUsd } : {}) } } : {}),
    } as RuntimeEvent)
    this.queues.get(sessionId)!.close()
  }

  private base(sessionId: string, runId: string) {
    return { sessionId, runId, runtimeId: this.id, ts: new Date().toISOString() }
  }
}

export function answeringAgent(reply: () => { text: string; tokens?: number }, registry = new RuntimeRegistry()) {
  const agent = new ScriptedAgent()
  const { start } = agent.adapter
  agent.adapter.start = async input => {
    const handle = await start(input)
    const { text, tokens } = reply()
    agent.finish(input.sessionId, text, undefined, tokens)
    return handle
  }
  registry.register(agent.adapter)
  return { runtimeRegistry: registry, agentFor: () => ({ runtimeId: agent.id, model: '' }) }
}

/** A repository on a feature branch, so a diff against `main` alone would show changes nobody made in this run. */
export function repository(dir: string, files: Record<string, string>): string {
  const repo = join(dir, 'repo')
  mkdirSync(repo, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' })
  const write = (name: string, body: string) => { writeFileSync(join(repo, name), body) }
  git('init', '-b', 'main')
  write('README.md', '# repo\n')
  git('add', '.'); git('commit', '-m', 'base')
  git('checkout', '-b', 'feature')
  for (const [name, body] of Object.entries(files)) write(name, body)
  git('add', '.'); git('commit', '--allow-empty', '-m', 'feature')
  return repo
}
