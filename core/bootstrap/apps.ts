import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { InboxSourceRuntime } from '../connectors/inbox-runtime.ts'
import { createHostReadSourceBridge, createHostScopedAgentRunner } from '../extensions/app-host-adapters.ts'
import { DIRECTORY_APP_MANIFEST_FILE } from '../extensions/directory-app-manifest.ts'
import { getOrCreateDirectoryAppRuntime, type DirectoryAppRuntime } from '../extensions/directory-app-runtime.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import type { RuntimeRegistry } from '../runtime/adapter.ts'
import { appSessionId } from '../sessions/applications.ts'
import { SessionPreferences } from '../sessions/state.ts'
import type { Store } from '../storage/store.ts'
import type { UnifiedToolPlane } from '../tools/registry.ts'
import { createAppBuildAnnouncer } from './app-build-announcer.ts'
import { createAppAlertReader } from './app-alerts.ts'
import { createAppNoticeDelivery } from './app-notices.ts'
import { createHostCodingAgentRunner } from './app-coding-runner.ts'
import { retireOldApps } from './retired-apps.ts'
import type { EngineOptions, MutableBootRefs, PersonalWorkerOptions } from './types.ts'

/** Connect installed apps to the same inbox, outbound gate and owner as the chief. */
export function wireInstalledApps({
  options, config, store, ownerForKnowledge, toolPlane, outboundGate, runtimeRegistry, perceptionBridge, refs, inboxRuntime,
}: {
  options: EngineOptions
  config: PersonalWorkerOptions | undefined
  store: Store
  ownerForKnowledge: string
  toolPlane: UnifiedToolPlane
  outboundGate: OutboundGate | undefined
  runtimeRegistry: RuntimeRegistry
  perceptionBridge?: PerceptionBridge
  refs: MutableBootRefs
  inboxRuntime: InboxSourceRuntime
}) {
  const nowMs = () => options.clock.now().getTime()
  const codingAgentRunner = createHostCodingAgentRunner({
    store, owner: ownerForKnowledge, harness: () => refs.harness, runtimes: runtimeRegistry, nowMs,
  })
  store.context.services.appCodingAgentRunner = codingAgentRunner
  let directoryAppRuntime: DirectoryAppRuntime | undefined
  const stateDir = options.paths?.stateDir
    ?? (options.dbPath !== ':memory:' ? dirname(options.dbPath) : undefined)
  if (stateDir) {
    const modelPort = config?.triageModel
    directoryAppRuntime = getOrCreateDirectoryAppRuntime({
      storeKey: store,
      owner: ownerForKnowledge,
      stateDir,
      db: store.rawDb,
      outboundGate,
      toolPlane,
      inboxPort: inboxRuntime.inbox,
      perceptionBridge,
      usageLedger: store.context.services.usage,
      egressBroker: options.security?.egressBroker,
      agentRunner: createHostScopedAgentRunner({ modelPort, usageLedger: store.context.services.usage }),
      codingAgentRunner,
      onAppBuildFinished: createAppBuildAnnouncer({ store, owner: ownerForKnowledge, nowMs, refs }),
      onNotification: createAppNoticeDelivery({
        host: { store, clock: options.clock, ownerForKnowledge, config, refs }, runtime: () => directoryAppRuntime,
      }),
      ownerLevelFor: app => new SessionPreferences(store.rawDb).list(ownerForKnowledge).get(appSessionId(app))?.level,
      readSource: createHostReadSourceBridge({ db: store.rawDb }),
      nowMs,
      timeZone: config?.chief?.timeZone ?? config?.briefing?.timeZone,
    })
    store.context.services.directoryAppRuntime = directoryAppRuntime
    retireOldApps({ store, runtime: directoryAppRuntime, nowMs, onError: err => config?.onError?.(err) })
    inboxRuntime.configure({
      onAppEvent: createAppAlertReader({
        store, owner: ownerForKnowledge, clock: options.clock, runtime: () => directoryAppRuntime, refs, onError: err => config?.onError?.(err),
      }),
    })
    const pluginsDir = options.pluginsDir ?? (options.dbPath !== ':memory:' ? join(dirname(options.dbPath), 'plugins') : undefined)
    if (pluginsDir && existsSync(pluginsDir)) {
      for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        const appDir = join(pluginsDir, entry.name)
        if (!existsSync(join(appDir, DIRECTORY_APP_MANIFEST_FILE))) continue
        void directoryAppRuntime.mountProject(appDir).catch(err => config?.onError?.(err))
      }
    }
  }
  return directoryAppRuntime
}
