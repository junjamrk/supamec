import { readingBriefLines } from '../reading/brief.ts'
import { ReadingModels } from '../reading/models.ts'
import { AgentJudge } from '../reading/agent-judge.ts'
import { ProviderConnections } from '../model/provider-connections.ts'
import { UsageLedger } from '../model/usage.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { sessionId } from '../sessions/model.ts'
import { sessionStreams } from '../sessions/streams.ts'
import { ChatWorker } from '../derive/chat-worker.ts'
import { parseRef } from '../domain.ts'
import { mountedArtifacts } from '../reading/artifacts.ts'
import { SourceService } from '../connectors/source-service.ts'
import { SourceStore } from '../connectors/source-store.ts'
import { restartPeopleProjection } from './people.ts'
import { eraseSourceEvents } from '../storage/source-erasure.ts'
import type { OutboundChannelRouter } from '../outbound/router.ts'
import type { ModelPort, ModelRequest } from '../ports.ts'
import type { Store } from '../storage/store.ts'
import type { createSourcesAndWorkspaceWatcher } from './connectors.ts'
import type { EngineOptions, MutableBootRefs, PersonalWorkerOptions } from './types.ts'

interface SourceSetup {
  options: EngineOptions
  ownerForKnowledge: string
  store: Store
  refs: MutableBootRefs
}

/** The key-based model for typed questions, for hosts where no agent can run. */
export function triageModelPort(options: EngineOptions, config: PersonalWorkerOptions | undefined): ModelPort | undefined {
  if (config?.triageModel) return config.triageModel
  const router = options.modelRouters?.triage ?? options.modelRouter
  if (!router) return undefined
  return {
    get model() { return router.model },
    generate: <T>(req: ModelRequest<T>) => router.generateStructured(req),
  }
}

/** Recover reservations before creating any router. Attach programs and chat intake
 * only after their respective registries and host mounts are ready. */
export function prepareReading({ options, store, ownerForKnowledge, refs }: SourceSetup) {
  const { personalWorker: config, personalAccess: access } = options
  const usage = new UsageLedger({ db: store.rawDb, owner: ownerForKnowledge, reading: config?.reading,
    timeZone: config?.chief?.timeZone, now: () => options.clock.now().getTime() })
  usage.recover()
  store.context.services.usage = usage
  usage.limits.arm(options.clock, () => store.context.services.resumeReading('limits'))

  store.context.services.judge = new AgentJudge({
    models: () => store.context.services.readingModels, fallback: () => triageModelPort(options, config),
  })

  function connectModels() {
    if (options.providerAccess && options.paths) {
      const routers = new Set([...Object.values(options.modelRouters ?? {}), options.modelRouter])
      store.context.services.connections = new ProviderConnections({
        store, owner: ownerForKnowledge, stateDir: options.paths.stateDir, access: options.providerAccess,
        now: () => options.clock.now().getTime(),
        budget: (options.modelRouters?.chief ?? options.modelRouter)?.routedBudget,
        reload() { for (const router of routers) router?.reloadProviders() },
      })
      const { connections, programs } = store.context.services
      if (programs) store.context.services.readingModels = new ReadingModels({ connections, programs, ledger: usage })
      // 更新之前保存的连接可能还缺本机程序。后台补一次，不挡启动，也不反复重试。
      void connections?.ensurePrograms().catch(() => {})
    }
  }

  function bindChatReader(runtimeConnectors: MutableBootRefs['activeConnectors']) {
    // Chat triage reads private history, so it runs only in the owner's own personal workspace. Each source it
    // reads protects the archive when it mounts.
    if (config?.chatIntake && access?.owner === config.owner) {
      const owner = config.owner
      const sensitivity = config.chief?.streamSensitivity
      const preferences = new SessionPreferences(store.rawDb)
      const artifactMount = mountedArtifacts(runtimeConnectors)
      refs.chats = new ChatWorker(
        store,
        options.clock,
        {
          ...config.chatIntake,
          // Only the active market installation or the original host-mounted artifact reader.
          scopeFor: (connector, sessionOwner, stream) => {
            const client = runtimeConnectors[connector]
            if (!client || (!artifactMount(connector, client) && !refs.sourceService?.managesInbound(connector, sessionOwner, client))) return
            const account = parseRef(sessionOwner)
            const seed = sessionStreams(store, owner, refs.sourceService).find(s =>
              (s.kind === 'connection' ? s.key[2] === account.tenant && s.key[3] === account.nativeId.toLowerCase()
                : s.key[2] === sessionOwner) && s.streams.includes(stream) && (s.readers ?? [s.source.id]).includes(connector))
            const session = seed && sessionId(seed)
            const muted = session && preferences.list(owner).get(session)?.muted
            return { owner, project: connector, connector, sessionOwner, stream, aliases: [],
              timeZone: config.chief?.timeZone ?? config.briefing?.timeZone,
              sensitivity: sensitivity?.(stream) ?? 'unknown', session, muted: !!muted, direct: seed?.kind === 'person' }
          },
          onRefused: (connector, reason) =>
            (config.onError ?? (error => console.error(error)))(Error('Chat triage refused for ' + connector + ': ' + reason)),
        },
        runtimeConnectors,
        (l, version, from) => refs.sources.find(s => s.name === l.scope.connector)?.available(l.scope.stream, l.scope.sessionOwner, version, from) === true,
      )
      const worker = refs.chats
      store.context.services.briefGroup = async (who, title) => {
        const rooms = who === owner ? sessionStreams(store, owner, refs.sourceService)
          .filter(s => s.kind === 'group' && s.title === title && !preferences.list(owner).get(sessionId(s))?.muted) : []
        const room = rooms.length === 1 ? rooms[0] : undefined
        if (!room) return '找不到唯一可读的群，请核对会话名。'
        const session = sessionId(room)
        await worker.brief(who, session)
        const lines = readingBriefLines({ store, sourceService:refs.sourceService, streamSensitivity:sensitivity },
          owner, options.clock.now().getTime()).filter(line => line.sessionId === session && line.id.startsWith('reading-'))
        return lines.length ? lines.map(line => line.text).join('\n') : '这个群暂时没有可核实的新摘要。'
      }
      store.context.services.readingDepth = {
        state: (who, session) => worker.readingDepth(who, session),
        pin: (who, session, level) => worker.pinReadingDepth(who, session, level),
      }
      store.context.services.readingLane = (who, scope, version) => refs.chats?.readingLane(who, scope, version)
      store.context.services.onReadingResume.add(async trigger => refs.chats?.resume(owner, trigger))
    }
  }

  return { connectModels, bindChatReader }
}

/** Catalog installation still works without a reader. Only a live owner grant can
 * attach a market connector, and only its own runner can remove it on disconnect. */
export function bindSourceService(
  { options, store, ownerForKnowledge, refs }: SourceSetup,
  inbound: Pick<ReturnType<typeof createSourcesAndWorkspaceWatcher>, 'createRunner'>,
  router?: OutboundChannelRouter,
) {
  const { personalAccess: access } = options
  const runtimeConnectors = refs.activeConnectors
  if (options.sourceCatalog && options.security?.vault && access?.token && access.owner === ownerForKnowledge) {
    const desktop = refs.computer?.desktop()
    const build = options.desktopSourceAdapters
    const writeCapable = options.sourceCatalog.writeCapable ?? options.sourceCatalog.writeEnabled
    const effectiveWriteEnabled = Boolean(
      writeCapable && (refs.outboundGate ? refs.outboundGate.getRuntimeMode(ownerForKnowledge).liveWrites : options.sourceCatalog.writeEnabled),
    )
    refs.sourceService = new SourceService({
      ...options.sourceCatalog,
      writeEnabled: effectiveWriteEnabled,
      ...(desktop && build && { adapters: () => build(desktop, store.rawDb) }),
      owner: ownerForKnowledge, clock: options.clock, vault: options.security.vault,
      store: new SourceStore(store.rawDb, ownerForKnowledge),
      router,
      busy: name => Object.hasOwn(runtimeConnectors, name),
      triage: connectorId => {
        const reason = refs.chats?.refusal(connectorId)
        return reason && { state: 'refused', reason }
      },
      mount(name, connector, member, version, onConnectionChange) {
        if (Object.hasOwn(runtimeConnectors, name)) throw new Error('Source name already in use')
        if (connector.archiveAccess === 'private') store.protectArchive()
        const { runner, resumeProjections } = inbound.createRunner(name, connector, { owner: member, grantVersion: version })
        runner.onConnectionChange = onConnectionChange
        runtimeConnectors[name] = connector
        refs.sources.push(runner)
        return {
          start: () => runner.start(),
          ready: () => runner.connectionStatus().ready,
          link: () => runner.connectionStatus().link,
          refresh: () => runner.refresh(),
          resumeProjections,
          async stop() {
            await runner.stop()
            if (runtimeConnectors[name] === connector) delete runtimeConnectors[name]
            const index = refs.sources.indexOf(runner)
            if (index >= 0) refs.sources.splice(index, 1)
          },
        }
      },
      erase(name, member, sourceId) {
        eraseSourceEvents(store.rawDb, name, { owner: ownerForKnowledge, member, sourceId, loops: store.openLoops, facts: store.claims, outbound: store.outbound })
        store.preferences.rebuild(ownerForKnowledge)
        restartPeopleProjection(store, ownerForKnowledge)
      },
    })
  }
}
