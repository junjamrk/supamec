import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { AccountChats } from '../adapters/account-chats.ts'
import { approvalCLI, approvalCode, chatCLI, instanceScope, taskScope, type ApprovalTransport, type ChatTransport } from '../adapters/approval-cli.ts'
import { installedSources } from '../adapters/installed.ts'
import { LarkApproval } from '../adapters/lark-approval.ts'
import { agreementSchema, installSources, signedAgreement, sourceEntry, type SourceRegistration } from '../adapters/personal-source.ts'
import { FeishuReadConnector, feedConfig, type FeedClient, type FeedLease } from '../connectors/feishu/connector.ts'
import { acquireAccountFeed, readTransport } from '../connectors/feishu/transport.ts'
import { SystemClock, type Clock } from '../clock.ts'
import { chatAgreement } from '../derive/chat-worker.ts'
import { formatRef } from '../domain.ts'
import type { EngineOptions } from '../engine.ts'
import {
  createSuperAgentDaemon,
  type AssembledPersonalHost,
} from '../main.ts'
import { approvedModel, HttpModel } from '../model/structured.ts'
import { briefingConfig } from '../notifications/briefing-time.ts'
import type { PersonalAccess } from '../personal-api.ts'
import type { ModelPort, UserSessionConnector } from '../ports.ts'
import type { CardWatchBinding, DiscoveryWatchBinding } from '../watch/card-source.ts'

const personalText = z.string().trim().min(1)
const personalPath = personalText.refine(isAbsolute)

export const personalHostConfigSchema = z.object({
  profile: personalText.optional(),
  tenant: personalText.optional(),
  owner: personalText,
  appId: personalText.optional(),
  openId: personalText.optional(),
  stateDirectory: personalPath,
  port: z.number().int().min(0).max(65535).default(7477),
  discoveryIntervalMs: z.number().int().positive().max(2_147_483_647).optional(),
  briefing: briefingConfig,
  capabilities: z.array(sourceEntry).default([]),
  chatIntake: z.object({
    model: approvedModel,
    agreements: z.array(z.object({ project: personalText, agreement: agreementSchema }).strict()).default([]),
    rooms: z.array(z.object({
      roomId: z.string().regex(/^[1-9]\d*$/u),
      project: personalText,
      aliases: z.array(personalText.min(2)).default([]),
      sensitivity: z.enum(['normal', 'l4', 'unknown']).default('unknown'),
    }).strict()).min(1),
  }).strict().optional(),
  accountChats: z.boolean().default(false),
  larkx: feedConfig.extend({ home: personalPath, python: personalPath }).strict().optional(),
  accountChatPageSize: z.number().int().min(1).max(50).default(50),
  projects: z.array(z.object({
    project: personalText,
    definitions: z.array(approvalCode).min(1),
    card: z.object({
      roomId: z.string().regex(/^[1-9]\d*$/u),
      authorId: z.string().regex(/^[1-9]\d*$/u),
      origin: personalText,
      pathname: personalText,
      parameter: personalText,
    }).strict().optional(),
    agreement: agreementSchema,
  }).strict()).default([]),
}).strict()
  .refine(c => c.accountChats || c.larkx || c.projects.length > 0 || c.capabilities.length > 0, 'Configure a personal source')
  .refine(c => !c.chatIntake || !!c.larkx && c.chatIntake.rooms.every(r => c.larkx!.roomIds === 'all' || c.larkx!.roomIds.includes(r.roomId)), 'Chat intake room must be in the configured account feed')
  .refine(c => !(c.accountChats || c.larkx || c.projects.length) || !!(c.profile && c.tenant && c.appId && c.openId), 'A Feishu source requires its pinned account')

export interface PersonalHostOptions {
  token: string
  clock?: Clock
  transport?: ApprovalTransport
  chatTransport?: ChatTransport
  feedClient?: FeedClient
  lease?: FeedLease
  evaluation?: { knowledgeReads: 'off' }
  classifier?: ModelPort
  registry?: readonly SourceRegistration[]
  cardRouter?: NonNullable<EngineOptions['personalWorker']>['cardRouter']
  outbound?: NonNullable<EngineOptions['personalWorker']>['outbound']
  chief?: NonNullable<EngineOptions['personalWorker']>['chief']
  chatWideIntake?: boolean
  chatObserveOnly?: boolean
  timeZone?: string
}

export type PersonalHostAssembly = AssembledPersonalHost

/** Assembles personal sources (ChatWorker, CardSource bindings, ProjectDocuments, LarkApproval, installed capabilities, AccountChats) into unified daemon options. */
export function assemblePersonalHost(
  input: unknown,
  {
    token,
    clock = new SystemClock(),
    transport,
    chatTransport,
    feedClient,
    lease = acquireAccountFeed,
    evaluation,
    classifier,
    registry = installedSources,
    cardRouter,
    outbound,
    chief,
    chatWideIntake,
    chatObserveOnly,
    timeZone,
  }: PersonalHostOptions,
): PersonalHostAssembly {
  const config = personalHostConfigSchema.parse(input)
  if (!token || /[^\x21-\x7e]/u.test(token)) throw Error('Provide SUPAMEC_CORE_TOKEN to Core and SupaMec')
  if (new Set(config.projects.map(p => p.project)).size !== config.projects.length) throw Error('Duplicate approval project')
  const rules = config.chatIntake?.agreements ?? []
  const roomProjects = new Set(config.chatIntake?.rooms.map(r => r.project))
  if (new Set(rules.map(r => r.project)).size !== rules.length || rules.some(r => !roomProjects.has(r.project))) {
    throw Error('Chat agreements must identify distinct configured room projects')
  }
  const { owner } = config
  const { profile = '', tenant = '', appId = '', openId = '' } = config
  const sources = installSources(config.capabilities, registry, owner, clock)
  const enabledSources = sources.filter(s => s.enabled)
  const capability = config.projects.length
    ? new LarkApproval({
        profile,
        tenant,
        owner,
        appId,
        openId,
        definitions: config.projects.flatMap(p => p.definitions.map(code => ({ code, project: p.project }))),
      }, clock, transport)
    : undefined
  const subject = 'approval-deadline'
  const documents = [
    ...config.projects.map(p => signedAgreement(p.project, subject, '审批提醒时限', p.agreement)),
    ...enabledSources.flatMap(s => s.documents),
    ...rules.map(r => signedAgreement(r.project, chatAgreement, '聊天请求提醒时限', r.agreement)),
  ]
  const projects = new Set([
    ...config.projects.map(p => p.project),
    ...enabledSources.flatMap(s => s.bindings.map(b => b.project)),
  ])
  const chatProjects = new Set(rules.map(r => r.project))
  const canRead = (claim: { subject: string, project: string }) =>
    (claim.subject === chatAgreement ? chatProjects : projects).has(claim.project)
  const account = (config.accountChats || config.larkx || config.projects.length || profile && tenant && appId && openId)
    ? [profile, tenant, owner, appId, openId]
    : [owner, ...sources.map(s => s.accountKey).sort()]
  const identity = createHash('sha256').update(JSON.stringify(account)).digest('hex')
  const directory = join(config.stateDirectory, identity)
  mkdirSync(directory, { mode: 0o700, recursive: true })
  const discoveryBindings: DiscoveryWatchBinding[] = config.projects.map(p => ({
    project: p.project,
    subject,
    query: 'approvals',
    capability: capability!.descriptor.name,
    platform: 'feishu',
    tenant,
    nativeIdPrefix: 'approval:',
    entityType: 'lark.approval_task',
    projectField: 'project',
    closedField: 'closedForSelf',
    measures: { start: 'startedAt', pending: 'actionRequired' },
    predicate: { kind: 'elapsed', anchor: 'start' },
    requires: { pending: true },
  }))
  const feed = config.larkx
  const cardAccount = (card: { roomId: string, authorId: string }) => {
    if (!feed || (feed.roomIds !== 'all' && !feed.roomIds.includes(card.roomId))) {
      throw Error('Card binding requires a configured Feishu room')
    }
    const ref = (kind: 'conversation' | 'participant', nativeId: string) =>
      formatRef({ platform: 'feishu', tenant, kind, nativeId })
    return {
      connector: 'larkx',
      sessionOwner: ref('participant', feed.userId),
      stream: ref('conversation', card.roomId),
      author: ref('participant', card.authorId),
    }
  }
  const routes = enabledSources.flatMap(s => s.cardRoutes ?? [])
  const cardBindings: CardWatchBinding[] = config.projects.flatMap(({ card }, i) => {
    if (!card) return []
    const { query: _query, ...binding } = discoveryBindings[i]!
    return [{
      ...binding,
      ...cardAccount(card),
      category: 'approval',
      origin: card.origin,
      pathname: card.pathname,
      parameter: card.parameter,
    }]
  })
  for (const route of routes) {
    const { query: _query, ...target } = route.binding
    cardBindings.push({
      ...target,
      ...cardAccount(route),
      category: 'mr',
      origin: route.origin,
      template: route.template,
    })
  }
  let connector: FeishuReadConnector | undefined
  if (feed) {
    const { home, python, ...scope } = feed
    const client = feedClient ?? readTransport({ account: feed.account, home, python })
    connector = new FeishuReadConnector(
      tenant,
      scope,
      client,
      lease,
      [...config.projects.flatMap(p => p.card ? [p.card.authorId] : []), ...routes.map(r => r.authorId)],
    )
  }
  const connectors: Record<string, UserSessionConnector> = connector ? { larkx: connector } : {}
  const personalAccess: PersonalAccess = {
    owner,
    token,
    messages: connector && {
      confirm: (grant, events) =>
        grant.connector === 'larkx' ? connector.confirmMessages(grant.sessionOwner, events) : Promise.resolve(new Set()),
    },
    accountChats: config.accountChats
      ? new AccountChats({ profile, tenant, owner, appId, openId }, chatTransport ?? chatCLI(profile, config.accountChatPageSize))
      : undefined,
    canView: d => d.owner === owner && (d.watchId.startsWith('chat/') ? chatProjects : projects).has(d.project),
    knowledge: {
      canRead,
      canCorrect: k => k.owner === owner && canRead(k),
    },
  }
  const personalWorker: NonNullable<EngineOptions['personalWorker']> = {
    owner,
    briefing: config.briefing,
    chatIntake: config.chatIntake && {
      model: classifier ?? new HttpModel(config.chatIntake.model),
      scopes: config.chatIntake.rooms.map(r => ({
        owner,
        project: r.project,
        aliases: r.aliases,
        sensitivity: r.sensitivity,
        reminders: rules.some(a => a.project === r.project),
        connector: 'larkx',
        stream: formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: r.roomId }),
        sessionOwner: formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: config.larkx!.userId }),
        ...(chatWideIntake !== undefined ? { wideIntake: chatWideIntake } : {}),
        ...(chatObserveOnly !== undefined ? { observeOnly: chatObserveOnly } : {}),
        ...(timeZone ? { timeZone } : {}),
      })),
    },
    capabilities: [...(capability ? [capability] : []), ...enabledSources.map(s => s.capability)],
    documents,
    discoveryIntervalMs: config.discoveryIntervalMs,
    discoveryBindings: [...discoveryBindings, ...enabledSources.flatMap(s => s.bindings)],
    cardBindings,
    ...(cardRouter ? { cardRouter } : {}),
    ...(outbound ? { outbound } : {}),
    ...(chief ? { chief } : {}),
    policy: {
      knowledgeEnabled: evaluation?.knowledgeReads !== 'off',
      settings: watch => {
        const digestOnly = config.briefing.watchProjects.includes(watch.project)
        const privateEnabled = !digestOnly || config.briefing.times.length > 0
        return {
          version: digestOnly ? (privateEnabled ? 'briefing-v1' : 'briefing-off-v1') : 'approval-watch-v1',
          privateEnabled,
          digestOnly,
        }
      },
      canRead,
      readSource: async () => null,
    },
    onError: () => console.error('Personal or project source unavailable. Check the personal inbox and configured project access.'),
  }
  return {
    owner,
    tenant: tenant || 'feishu',
    directory,
    dbPath: join(directory, 'approvals.sqlite'),
    port: config.port,
    token,
    clock,
    ...(timeZone !== undefined ? { timeZone } : {}),
    connectors,
    personalAccess,
    personalWorker,
  }
}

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
  const assembled = assemblePersonalHost(input, options)
  return createSuperAgentDaemon({
    profile: 'personal',
    token: options.token,
    ...(options.clock ? { clock: options.clock } : {}),
    assembledHost: assembled,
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
  const engine = createPersonalHost(JSON.parse(readFileSync(args[1]!, 'utf8')), { token: process.env.SUPAMEC_CORE_TOKEN ?? '' })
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
