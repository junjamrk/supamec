import type { EngineActiveRefs } from './types.ts'

export function createEmptyActiveRefs(): EngineActiveRefs {
  return {
    activePersonal: undefined,
    activeDocuments: undefined,
    activeDiscovery: undefined,
    activeOutboundGate: undefined,
    activeCardRouter: undefined,
    activeHarness: undefined,
    activeDualBrain: undefined,
    activeMemoryRouter: undefined,
    activeDreamEngine: undefined,
    activeRuntimeRegistry: undefined,
    activeSpecSync: undefined,
    activeDiffService: undefined,
    activePolicyGate: undefined,
    activeRoutineScheduler: undefined,
    activeAttentionEngine: undefined,
    activeAmbientEngagement: undefined,
    activeBriefingService: undefined,
    activeSkillLoader: undefined,
    activeMcpClientHub: undefined,
    activePackRegistry: undefined,
    activeHookBus: undefined,
    activeToolRegistry: undefined,
    activeOpenLoops: undefined,
    activeDeferredAgency: undefined,
    activeChannelRouter: undefined,
    activeSensorBus: undefined,
    activeCodeIntelStore: undefined,
    activeWorkspaceContextManager: undefined,
  }
}
