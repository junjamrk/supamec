import { existsSync, readFileSync, watch as watchFs, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import type { Clock } from '../clock.ts'
import type { Ref } from '../domain.ts'
import type { createEngine } from '../main.ts'
import type { EngineOptions } from './types.ts'
import type { ChatModelPort } from '../ports.ts'
import type { OutboundConnector } from '../outbound/gate.ts'
import type { Capability, ModelPort } from '../ports.ts'
import type { FrontAppTracker, ProactiveDecisionDispatcher } from '../proactivity/live.ts'
import type { WorkspaceContextManager } from '../workspace/context-manager.ts'
import type {
  AssembledPersonalHost,
  BootCoreOptions,
  CoreMainConfig,
  SensitivityPolicy,
} from './main-config.ts'

export function buildPersonalWorkerConfig(params: {
  cfg: CoreMainConfig
  options: BootCoreOptions
  assembled: AssembledPersonalHost | undefined
  frontAppTracker: FrontAppTracker
  proactiveDispatcher: ProactiveDecisionDispatcher
  outboundConnector: OutboundConnector
  grantVersion: string
  triageModel: ModelPort
  chiefModel: ChatModelPort
  sensitivityPolicy: SensitivityPolicy
  syncCapabilities: Capability[]
  readSource: NonNullable<EngineOptions['personalWorker']>['policy']['readSource']
  clock: Clock
}): NonNullable<EngineOptions['personalWorker']> {
  const {
    cfg,
    options,
    assembled,
    frontAppTracker,
    proactiveDispatcher,
    outboundConnector,
    grantVersion,
    triageModel,
    chiefModel,
    sensitivityPolicy,
    syncCapabilities,
    readSource,
    clock,
  } = params

  const briefing = cfg.proactivity.briefingEnabled && cfg.proactivity.briefingTimes.length
    ? assembled?.personalWorker.briefing ?? { timeZone: cfg.timeZone, times: cfg.proactivity.briefingTimes }
    : { timeZone: cfg.timeZone, times: [] }

  const fullProfileChatIntake = {
    ...(options.triageModel ? { model: options.triageModel } : {}),
    ...(cfg.chatIntake?.digestMs !== undefined ? { digestMs: cfg.chatIntake.digestMs } : {}),
    ...(cfg.chatIntake?.idleFlushMs !== undefined ? { idleFlushMs: cfg.chatIntake.idleFlushMs } : {}),
    ...(cfg.chatIntake?.maxBatchSize !== undefined ? { maxBatchSize: cfg.chatIntake.maxBatchSize } : {}),
  }

  if (cfg.profile === 'minimal') {
    return {
      owner: cfg.owner,
      reading: cfg.reading,
      briefing,
      frontAppTracker,
      ...(options.triageModel && { triageModel }),
      policy: {
        knowledgeEnabled: true,
        settings: () => ({ version: 'super-agent-v4-minimal', privateEnabled: true }),
        canRead: sensitivityPolicy.canReadClaim,
        readSource: async () => null,
      },
      outbound: {
        connector: outboundConnector,
        observeOnly: cfg.observeOnly,
        observeByDefault: cfg.observeByDefault || !options.outboundConnector,
        grantVersion,
      },
      chief: {
        model: chiefModel,
        defaultProject: cfg.defaultProject,
        timeZone: cfg.timeZone,
        streamSensitivity: sensitivityPolicy.streamSensitivity,
      },
    }
  }

  const alertsEnabled = cfg.proactivity.macosNotifications ?? Boolean(options.liveCliMode)
  const alerts: Pick<NonNullable<EngineOptions['personalWorker']>, 'proactivity' | 'onProactiveDecision'> = {
    proactivity: {
      timeZone: cfg.timeZone,
      quietHours: cfg.proactivity.quietHours,
      ...(cfg.proactivity.burstCooldownMs !== undefined ? { burstCooldownMs: cfg.proactivity.burstCooldownMs } : {}),
      allowP0Breakthrough: cfg.proactivity.allowP0Breakthrough,
      getFrontApp: () => frontAppTracker.current(),
      ...assembled?.personalWorker.proactivity,
      alertDelivery: alertsEnabled ? (options.notifier ? 'host' : 'native') : undefined,
    },
    onProactiveDecision: (decision, ctx) => {
      assembled?.personalWorker.onProactiveDecision?.(decision, ctx)
      proactiveDispatcher.handle(decision, { kind: ctx.kind, ref: ctx.ref, title: ctx.title, alert: ctx.alert }, clock.now().getTime())
    },
  }

  const hostOutbound = assembled?.personalWorker.outbound
  const assembledOutbound = hostOutbound && {
    ...hostOutbound,
    ...(cfg.observeOnly ? { observeOnly: true } : {}),
    observeByDefault: hostOutbound.observeByDefault ?? cfg.observeByDefault,
  }

  if (cfg.profile === 'personal' && assembled) {
    return {
      ...assembled.personalWorker,
      outbound: assembledOutbound,
      reading: cfg.reading,
      ...alerts,
      briefing,
      frontAppTracker,
      triageModel: assembled.personalWorker.triageModel ?? triageModel,
      chatIntake: assembled.personalWorker.chatIntake ?? fullProfileChatIntake,
      ...(options.cardRouter && assembled.personalWorker.cardRouter ? {
        cardRouter: {
          ...assembled.personalWorker.cardRouter,
          ...options.cardRouter,
        },
      } : {}),
    }
  }

  return {
    owner: cfg.owner,
    reading: cfg.reading,
    frontAppTracker,
    briefing,
    capabilities: syncCapabilities,
    triageModel,
    chatIntake: assembled?.personalWorker.chatIntake ?? fullProfileChatIntake,
    ...((assembled?.personalWorker.documents ?? cfg.documents)
      ? { documents: assembled?.personalWorker.documents ?? cfg.documents }
      : {}),
    ...((assembled?.personalWorker.discoveryIntervalMs ?? cfg.discoveryIntervalMs) !== undefined
      ? { discoveryIntervalMs: assembled?.personalWorker.discoveryIntervalMs ?? cfg.discoveryIntervalMs }
      : {}),
    ...((assembled?.personalWorker.discoveryBindings ?? cfg.discoveryBindings)
      ? { discoveryBindings: assembled?.personalWorker.discoveryBindings ?? cfg.discoveryBindings }
      : {}),
    ...((assembled?.personalWorker.cardBindings ?? cfg.cardBindings)
      ? { cardBindings: assembled?.personalWorker.cardBindings ?? cfg.cardBindings }
      : {}),
    ...alerts,
    policy: assembled?.personalWorker.policy ?? {
      knowledgeEnabled: true,
      settings: () => ({ version: 'super-agent-v4', privateEnabled: true }),
      canRead: sensitivityPolicy.canReadClaim,
      readSource,
    },
    cardRouter: assembled?.personalWorker.cardRouter ?? {
      tenant: cfg.tenant,
      defaultProject: cfg.defaultProject,
      observeOnly: cfg.observeOnly,
      ...(options.cardRouter ?? {}),
    },
    outbound: assembledOutbound ?? {
      connector: outboundConnector,
      observeOnly: cfg.observeOnly,
      observeByDefault: cfg.observeByDefault,
      grantVersion,
    },
    chief: assembled?.personalWorker.chief ?? {
      model: chiefModel,
      defaultProject: cfg.defaultProject,
      timeZone: cfg.timeZone,
      streamSensitivity: sensitivityPolicy.streamSensitivity,
    },
    ...(assembled?.personalWorker.onError ? { onError: assembled.personalWorker.onError } : {}),
  }
}

export function createWorkspaceBranchWatcher(params: {
  cfg: CoreMainConfig
  workspaceRoot: string
  workspaceContextManager: WorkspaceContextManager
  clock: Clock
  engine: ReturnType<typeof createEngine>
}) {
  const { cfg, workspaceRoot, workspaceContextManager, clock, engine } = params
  let branchWatch: FSWatcher | undefined
  let refsWatch: FSWatcher | undefined
  let logsWatch: FSWatcher | undefined
  let lastBranchRef = ''
  let lastCommitRef = ''
  let active = false
  let unsubscribeWorkspaceChange: (() => void) | undefined
  const readHead = (r: string) => {
    try {
      const h = join(r, '.git', 'HEAD')
      return existsSync(h) ? readFileSync(h, 'utf8').trim() : ''
    } catch {
      return ''
    }
  }
  const readCommitRef = (r: string, headVal: string) => {
    try {
      if (headVal.startsWith('ref: ')) {
        const refPath = join(r, '.git', headVal.slice(5).trim())
        if (existsSync(refPath)) return readFileSync(refPath, 'utf8').trim()
      }
      const logsHead = join(r, '.git', 'logs', 'HEAD')
      if (existsSync(logsHead)) {
        const lines = readFileSync(logsHead, 'utf8').trim().split('\n')
        return lines[lines.length - 1]?.trim() || headVal
      }
      return headVal
    } catch {
      return headVal
    }
  }
  const stopWatchHandle = () => {
    try { branchWatch?.close() } catch {}
    try { refsWatch?.close() } catch {}
    try { logsWatch?.close() } catch {}
    branchWatch = undefined
    refsWatch = undefined
    logsWatch = undefined
  }
  const handleGitChange = (root: string) => {
    const nextHead = readHead(root)
    if (!nextHead) return
    const nextCommit = readCommitRef(root, nextHead)
    const branchChanged = nextHead !== lastBranchRef
    const commitChanged = Boolean(nextCommit) && nextCommit !== lastCommitRef
    if (!branchChanged && !commitChanged) return
    lastBranchRef = nextHead
    lastCommitRef = nextCommit
    workspaceContextManager.reloadActiveContext()
    const nowMs = clock.now().getTime()
    const stream = `ref:local/workspace/conversation/${cfg.owner}` as Ref
    const marker = branchChanged ? `branch_changed:${nextHead}` : `git_commit:${nextCommit}`
    engine.sensorBus()?.enqueueInbound(stream, {
      id: `ref:local/workspace/message/branch_${nowMs}` as Ref,
      stream, kind: 'message.created', author: `ref:local/workspace/person/${cfg.owner}` as Ref,
      isSelf: true, authorKind: 'human', occurredAt: new Date(nowMs).toISOString(),
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: marker }] }] },
    }, 'workspace_branch')
  }
  const attachToActiveRepo = () => {
    stopWatchHandle()
    const root = workspaceContextManager.getActiveWorkspaceRoot() ?? workspaceRoot
    const gitDir = join(root, '.git')
    if (!cfg.runtime.watchWorkspace || !existsSync(gitDir)) return
    lastBranchRef = readHead(root)
    lastCommitRef = readCommitRef(root, lastBranchRef)
    try {
      branchWatch = watchFs(gitDir, { persistent: false }, (_ev, file) => {
        if (file && String(file) !== 'HEAD') return
        handleGitChange(root)
      })
      branchWatch.unref?.()
    } catch {}
    const refsHeadsDir = join(gitDir, 'refs', 'heads')
    if (existsSync(refsHeadsDir)) {
      try {
        refsWatch = watchFs(refsHeadsDir, { persistent: false, recursive: true }, () => handleGitChange(root))
        refsWatch.unref?.()
      } catch {}
    }
    const logsHeadFile = join(gitDir, 'logs', 'HEAD')
    if (existsSync(logsHeadFile)) {
      try {
        logsWatch = watchFs(logsHeadFile, { persistent: false }, () => handleGitChange(root))
        logsWatch.unref?.()
      } catch {}
    }
  }
  const stop = () => {
    active = false
    unsubscribeWorkspaceChange?.()
    unsubscribeWorkspaceChange = undefined
    stopWatchHandle()
  }
  const start = () => {
    active = true
    if (!unsubscribeWorkspaceChange) {
      unsubscribeWorkspaceChange = workspaceContextManager.onWorkspaceChange(() => {
        if (active) attachToActiveRepo()
      })
    }
    attachToActiveRepo()
  }
  return { start, stop }
}
