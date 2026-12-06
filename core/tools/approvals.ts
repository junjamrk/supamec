import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import type { FeedClient, FeedLease } from '../connectors/feishu/connector.ts'
import { acquireAccountFeed } from '../connectors/feishu/transport.ts'
import { approvalCLI, instanceScope, taskScope, type ApprovalTransport, type ChatTransport } from '../adapters/approval-cli.ts'
import { SystemClock, type Clock } from '../clock.ts'
import {
  createSuperAgentDaemon,
  type PersonalHostOptions,
} from '../main.ts'

export type { PersonalHostOptions }

export async function approvalAccess(profile: string, transport = approvalCLI(profile)) {
  const status = z.object({ identities: z.object({ user: z.object({ available: z.boolean(), scope: z.string().optional() }) }) })
    .safeParse(await transport({ kind: 'status' }))
  if (!status.success) return { userAvailable: false, taskRead: false, instanceRead: false }
  const user = status.data.identities.user
  const scopes = new Set(user.scope?.split(/[\s,]+/u))
  return { userAvailable: user.available, taskRead: scopes.has(taskScope), instanceRead: scopes.has(instanceScope) }
}

export function approvalEngine(
  input: unknown,
  token: string,
  clock: Clock = new SystemClock(),
  transport?: ApprovalTransport,
  chatTransport?: ChatTransport,
  feedClient?: FeedClient,
  lease: FeedLease = acquireAccountFeed,
  evaluation?: { knowledgeReads: 'off' },
) {
  return createPersonalHost(input, { token, clock, transport, chatTransport, feedClient, lease, evaluation })
}

export function createPersonalHost(input: unknown, options: PersonalHostOptions) {
  return createSuperAgentDaemon({
    profile: 'personal',
    token: options.token,
    ...(options.clock ? { clock: options.clock } : {}),
    personalHost: { input, options },
  })
}

async function main(args: string[]) {
  if (args.length === 2 && args[0] === '--check-profile') {
    console.log(JSON.stringify(await approvalAccess(args[1]!)))
    return
  }
  if (args.length !== 2 || args[0] !== '--config') {
    throw Error('Usage: core:approvals -- --config FILE | --check-profile PROFILE')
  }
  const engine = createPersonalHost(JSON.parse(readFileSync(args[1]!, 'utf8')), { token: process.env.AIU_CORE_TOKEN ?? '' })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void engine.stop() })
  console.log(await engine.start())
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)
  main(process.argv.slice(2)).catch(() => {
    console.error('Personal Core failed. Check profile, configuration, read permissions and loopback port.')
    process.exitCode = 1
  })
}
