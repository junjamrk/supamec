import type { EvolutionService } from './knowledge/evolution/service.ts'
import type { ModelRouter } from './model/router.ts'
import type { UnifiedPolicyGate } from './policy/gate.ts'
import type { PresenceSnapshot } from './proactivity/attention.ts'
import type { PerceptionBridge } from './proactivity/perception-bridge.ts'
import type { ActiveWorkspaceSensor } from './proactivity/workspace-sensor.ts'
import type { WorkspaceContextManager } from './workspace/context-manager.ts'

export class RuntimeServices {
  perceptionBridge?: PerceptionBridge
  evolutionService?: EvolutionService
  workspaceSensor?: ActiveWorkspaceSensor
  modelRouter?: ModelRouter
  workspaceManager?: WorkspaceContextManager
  policyGate?: UnifiedPolicyGate
  readonly presence = new Map<string, PresenceSnapshot>()

  clear(): void {
    this.presence.clear()
    this.evolutionService = undefined
    this.perceptionBridge = undefined
    this.workspaceSensor = undefined
    this.modelRouter = undefined
    this.workspaceManager = undefined
    this.policyGate = undefined
  }
}
