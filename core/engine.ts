import type { ApiEvent } from './api-schemas.ts'
import { Capabilities } from './capabilities.ts'
import { createApi } from './http.ts'
import type { PersonalAccess } from './personal-api.ts'
import type { Capability, Clock, UserSessionConnector } from './ports.ts'
import { SourceRunner } from './sources.ts'
import { Store } from './storage/store.ts'

export { freshnessOf } from './capabilities.ts'
export interface EngineOptions {
  connectors: Record<string, UserSessionConnector>
  capabilities: Capability[]
  clock: Clock
  dbPath: string
  personalAccess?: PersonalAccess
  apiPort: number
}
export function createEngine(options: EngineOptions) {
  let starting: Promise<string> | undefined
  let stopping: Promise<void> | undefined
  let shutdown: (() => Promise<void>) | undefined

  async function boot() {
    const store = new Store(options.dbPath)
    let api: ReturnType<typeof createApi> | undefined
    const publish = (event: ApiEvent) => api?.publish(event)
    const sources = Object.entries(options.connectors)
      .map(([name, connector]) => new SourceRunner(name, connector, options.clock, store, publish))
    let caps: Capabilities | undefined
    shutdown = async () => {
      try {
        await api?.close()
        await Promise.all([...sources.map(source => source.stop()), caps?.stop()])
      } finally { store.close() }
    }
    try {
      caps = new Capabilities(options.capabilities, options.clock, store, publish)
      api = createApi(store, sources, caps, options.clock, options.personalAccess)
      await Promise.all([caps.start(), ...sources.map(source => source.start())])
      return await api.listen(options.apiPort)
    } catch (error) { await shutdown(); shutdown = undefined; throw error }
  }
  return {
    start(): Promise<string> {
      if (stopping) return stopping.then(() => this.start())
      starting ??= boot().catch(error => { starting = undefined; throw error })
      return starting
    },
    stop(): Promise<void> {
      if (!starting) return Promise.resolve()
      stopping ??= (async () => {
        try { await starting; await shutdown?.() }
        finally { shutdown = undefined; starting = undefined; stopping = undefined }
      })()
      return stopping
    },
  }
}
