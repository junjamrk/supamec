import type { PersonCard, PersonHandle } from './people-ports.ts'
import type { DepthLevel, DepthState } from './reading/depth.ts'
import type { ReadingModels } from './reading/models.ts'
import type { AgentJudge } from './reading/agent-judge.ts'
import type { ReadingDraft, StagedReply } from './reading/draft.ts'
import type { ProviderConnections } from './model/provider-connections.ts'
import type { ProgramDirectory } from './runtime/programs.ts'
import type { ProgramAssistants } from './runtime/program-assistants.ts'
import type { UsageLedger } from './model/usage.ts'
import type { EvolutionService } from './knowledge/evolution/service.ts'
import type { UnifiedPolicyGate } from './policy/gate.ts'
import type { PresenceSnapshot } from './proactivity/attention.ts'
import type { PerceptionBridge } from './proactivity/perception-bridge.ts'
import type { ActiveWorkspaceSensor } from './proactivity/workspace-sensor.ts'
import type { WorkspaceContextManager } from './workspace/context-manager.ts'

export class RuntimeServices {
  perceptionBridge?: PerceptionBridge
  evolutionService?: EvolutionService
  workspaceSensor?: ActiveWorkspaceSensor
  readingModels?: ReadingModels
  /** Typed questions to the owner's agent. Always present in a running engine. */
  judge?: AgentJudge
  /** The owner's inbox, its worker, and what hangs off them. One per store. */
  inboxSourceRuntime?: import('./connectors/inbox-runtime.ts').InboxSourceRuntime
  /** The owner's installed apps and their processes. */
  appCodingAgentRunner?: import('./extensions/app-builds.ts').AppCodingAgentRunner
  directoryAppRuntime?: import('./extensions/directory-app-runtime.ts').DirectoryAppRuntime
  briefGroup?: (owner: string, title: string) => Promise<string>
  readingLane?: (owner: string, scope: string, version: string) => import('./derive/chat-cross-room.ts').ChatLane | undefined
  readingDepth?: {
    state(owner: string, session: string): DepthState
    pin(owner: string, session: string, level: DepthLevel | null): DepthState
  }
  resumeReadingRoutine?: (owner: string, routineId: string) => Promise<void>
  onDepthChange?: (owner: string, session: string) => Promise<void>
  twinDirectory?: {
    person(owner: string, handle: PersonHandle): PersonCard | null
    /** The page that collects what is known about this participant, once the directory has met them. */
    pageSlug(owner: string, handle: PersonHandle): string | undefined
    /** Adds everyone met since the last look, so their facts have a page to go to. */
    refresh(): Promise<void>
    /** Pages of everyone the name could mean. */
    findByName(owner: string, name: string): string[]
    style(owner: string, conversation: import('./knowledge/conversation-style.ts').StyleConversation): string
    /** Passages from the files attached to this conversation that bear on a message. */
    documents(owner: string, sessionId: string, message: string): import('./knowledge/conversation-documents.ts').ConversationDocument[]
    /** What the owner wrote about themselves for assistants to read. */
    identity(owner: string): string
  }
  taskLedger?: () => import('./personal/ledger.ts').PersonalLedger | undefined
  readingDraft?: (draft: ReadingDraft) => Promise<StagedReply>
  connections?: ProviderConnections
  programs?: ProgramDirectory
  programAssistants?: ProgramAssistants
  usage?: UsageLedger
  workspaceManager?: WorkspaceContextManager
  policyGate?: UnifiedPolicyGate
  readonly onReadingResume = new Set<(trigger: 'source'|'limits') => Promise<void>>()
  resumeReading(trigger: 'source'|'limits' = 'source') {
    for (const resume of this.onReadingResume) {
      void resume(trigger).catch(() => console.warn('Reading remains pending'))
    }
  }
  readonly presence = new Map<string, PresenceSnapshot>()

  clear(): void {
    this.onReadingResume.clear()
    this.presence.clear()
    this.evolutionService = undefined
    this.perceptionBridge = undefined
    this.workspaceSensor = undefined
    this.readingModels = undefined
    this.judge = undefined
    this.directoryAppRuntime = undefined
    this.appCodingAgentRunner = undefined
    this.inboxSourceRuntime = undefined
    this.briefGroup = undefined
    this.readingLane = undefined
    this.readingDepth = undefined
    this.resumeReadingRoutine = undefined
    this.onDepthChange = undefined
    this.twinDirectory = undefined
    this.readingDraft = undefined
    this.connections = undefined
    this.programs?.close()
    this.programs = undefined
    this.programAssistants = undefined
    this.usage = undefined
    this.workspaceManager = undefined
    this.policyGate = undefined
  }
}
