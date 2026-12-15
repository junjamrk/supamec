import { ScopedBindings } from '../scoped-bindings.ts'
import type { PlatformDedupeHook } from './source-runner.ts'
import type { PlatformMessageContextHook } from '../storage/message-context.ts'

export class SourceHooks {
  readonly dedupe = new ScopedBindings<PlatformDedupeHook>()
  readonly messageContext = new ScopedBindings<PlatformMessageContextHook>()

  registerDedupe(platform: string, hook: PlatformDedupeHook): () => void {
    return this.dedupe.register(platform, hook)
  }

  registerMessageContext(platform: string, hook: PlatformMessageContextHook): () => void {
    return this.messageContext.register(platform, hook)
  }
}
