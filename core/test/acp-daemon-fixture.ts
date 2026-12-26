import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chiefSpecId } from '../harness/chief-spec.ts'
import { createSuperAgentDaemon } from '../main.ts'
import type { BootCoreOptions } from '../bootstrap/main-config.ts'

export type StubStep =
  | { op: 'tools' } | { op: 'exit' } | { op: 'token' } | { op: 'env' } | { op: 'read'; path: string }
  | { op: 'usage'; usage: { inputTokens: number; outputTokens: number; cachedReadTokens: number; cachedWriteTokens: number; totalTokens: number } }
  | { op: 'fail'; message?: string } | { op: 'reply'; text: string }
  | { op: 'say'; chunks: string[]; ms?: number } | { op: 'sleep'; ms: number }
  | { op: 'native'; kind: string; title?: string; input?: Record<string, unknown>; paths?: string[] }
  | { op: 'write'; path: string; text?: string }
  | { op: 'call'; name: string; args?: Record<string, unknown>; argsFile?: string; title?: string; ask?: boolean; as?: 'codex' | 'claude' }

export interface StubLogEntry {
  pid: number; token?: string; env?: Record<string, string>; read?: string; text?: string; method?: string; tools?: string[]; reach?: string[]; definitions?: { name: string; description: string; inputSchema: unknown; _meta?: Record<string, unknown> }[]; prompt?: string; on?: string; session?: string; mcp?: string[]; meta?: Record<string, any>; mode?: string
  call?: string; result?: Record<string, unknown>; isError?: boolean; asked?: string; answer?: string; write?: string; error?: string | null; failed?: string
}

export const script = (...steps: StubStep[]) => `@@${JSON.stringify(steps)}@@`
export const OWNER = 'finish-owner'

/** Boots the shipped Core assembly with the scripted ACP agent as the owner's chief, and drives it over HTTP. */
export async function bootAcpDaemon(t: TestContext, options: BootCoreOptions = {}, stateDir?: string) {
  const root = stateDir ? join(stateDir, '..') : realpathSync(mkdtempSync(join(tmpdir(), 'acp-daemon-')))
  const state = stateDir ?? join(root, '.mec')
  const log = join(root, 'stub.log')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const daemon = createSuperAgentDaemon({
    ...options,
    token: 'finish-token',
    config: {
      stateDir: state, owner: OWNER, apiPort: 0,
      ...options.config,
      runtime: {
        watchAgentSpecs: false, watchWorkspace: false, workspaceDir: workspace,
        acpAgents: ([
          { name: 'stub', env: {} },
          { name: 'stub-forgets', env: { STUB_FORGETS: '1' } },
          { name: 'stub-silent', env: { STUB_NO_VERDICT: '1' } },
          { name: 'stub-keeps-calls', env: { STUB_KEEPS_CALLS: '1' } },
          // Shares its id with a program in the product's table, so Core treats it as a subscription.
          { name: 'gemini', env: {} },
          { name: 'stub-claude', env: { STUB_NAME: '@agentclientprotocol/claude-agent-acp', STUB_MODES: 'auto,default,plan' } },
        ] satisfies { name: string; env: Record<string, string> }[]).map(({ name, env }) => ({
          name, command: process.execPath, env: { STUB_LOG: log, ...env as Record<string, string> },
          args: [fileURLToPath(new URL('./acp-stub-agent.mjs', import.meta.url))],
        })),
        ...options.config?.runtime,
      },
    },
  })
  const url = await daemon.start()
  let stopped = false
  const stop = async () => { if (!stopped) { stopped = true; await daemon.stop() } }
  t.after(async () => { await stop(); rmSync(root, { recursive: true, force: true }) })

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(url + path, {
      method, headers: { authorization: 'Bearer finish-token', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, any> }
  }
  const specPath = `/api/harness/specs/${chiefSpecId(OWNER)}`
  const patchChief = async (patch: Record<string, unknown>) => {
    const res = await api('PATCH', specPath, patch)
    if (res.status !== 200) throw new Error(`chief patch ${res.status}: ${JSON.stringify(res.body)}`)
  }
  await patchChief({ runtime_id: 'acp:stub', model: '' })
  return {
    daemon, root, state, workspace, url, api, stop, patchChief,
    ask: (question: string, extra: Record<string, unknown> = {}) =>
      api('POST', '/api/chief/ask', { question, mainConversation: true, requestId: randomUUID(), ...extra }),
    /** What the owner reads in the chief's room. */
    conversation: async (): Promise<string[]> => {
      const { sessions } = (await api('GET', '/api/sessions')).body
      const room = sessions.find((s: { specId?: string }) => s.specId === chiefSpecId(OWNER))
      const { messages } = (await api('GET', `/api/sessions/${room.id}`)).body
      return messages.map((m: { text: string }) => m.text)
    },
    log: (): StubLogEntry[] => existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as StubLogEntry) : [],
  }
}
