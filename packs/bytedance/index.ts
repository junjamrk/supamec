import { z } from 'zod'
import { BpmAdapter, bpmCapabilityName } from '../../core/adapters/bpm.ts'
import { CodebaseMR, mrName, mrType } from '../../core/adapters/codebase-mr.ts'
import { commandFor, describe, type Operation } from '../../core/adapters/commands.ts'
import { installedSources } from '../../core/adapters/installed.ts'
import { OncallAdapter, oncallCapabilityName } from '../../core/adapters/oncall.ts'
import { ScmAdapter, scmCapabilityName } from '../../core/adapters/scm.ts'
import { SecurityFdeAdapter, securityFdeCapabilityName } from '../../core/adapters/security-fde.ts'
import {
  allInstalledSources,
  bpmSource,
  createWave1Capabilities,
  oncallSource,
  scmSource,
  securityFdeSource,
} from '../../core/adapters/sources-bundle.ts'
import type { McpShapeTool } from '../../core/chief/tools.ts'
import { builtinRecognizers } from '../../core/derive/recognizers/builtin.ts'
import { createDefaultCodebaseCliTransport, createGitForgeChannelWriters, type GitForgeTransport } from '../coding/git-forge.ts'
import type { ScenarioPack } from '../types.ts'

export {
  allInstalledSources,
  BpmAdapter,
  bpmSource,
  builtinRecognizers,
  CodebaseMR,
  createWave1Capabilities,
  installedSources,
  OncallAdapter,
  oncallSource,
  ScmAdapter,
  scmSource,
  SecurityFdeAdapter,
  securityFdeSource,
}

export const INTERNAL_DOMAIN_EXCLUSIONS: readonly string[] = [
  '*.feishu-boe.cn',
  '*.feishu-pre.cn',
  '*.larkoffice-boe.com',
  '*.lark-internal.net',
  '*.bytedance.net',
  '*.byted.org',
]

export const BYTEDANCE_MODEL_PRESETS = {
  defaultModel: 'Aiden/pro-gpt-6-astra',
  triageModel: 'Aiden/ark-deepseek-v4.1-flash-1017',
  catalog: [
    'Aiden/pro-gpt-6.1-sol',
    'Aiden/pro-gpt-6-astra',
    'Aiden/PRO-GPT-6-Astra',
    'Aiden/PRO-GPT-5.6-SOL',
    'Aiden/gpt-6-astra',
    'Aiden/ark-deepseek-v4.1-flash-1017',
    'Aiden/Doubao-Seed-2.1-turbo',
    'Aiden/deepseek-v3',
  ],
} as const

const BYTEDANCE_READ_OPS: readonly Operation[] = [
  'bpmList',
  'bpmGet',
  'myRisks',
  'risk',
  'flows',
  'flow',
  'versions',
  'review',
  'authored',
  'mr',
  'codebaseIdentity',
  'codebaseReview',
  'codebaseAuthored',
  'codebaseMR',
  'codebaseReviewers',
]

export function createBytedancePackTools(): readonly McpShapeTool[] {
  const describeReadOp: McpShapeTool<{ operation: string; values?: Record<string, string> }> = {
    name: 'bytedance_describe_read_command',
    description: 'Render an allowlisted read-only bytedcli command grammar (BPM / Security FDE / Oncall / SCM / Codebase) without executing network calls.',
    readOnly: true,
    replay: 'safe',
    inputSchema: z.object({
      operation: z.enum([
        'bpmList',
        'bpmGet',
        'myRisks',
        'risk',
        'flows',
        'flow',
        'versions',
        'review',
        'authored',
        'mr',
        'codebaseIdentity',
        'codebaseReview',
        'codebaseAuthored',
        'codebaseMR',
        'codebaseReviewers',
      ]),
      values: z.record(z.string(), z.string()).optional(),
    }).strict(),
    execute(input) {
      const op = input.operation as Operation
      if (input.values) {
        const cmd = commandFor(op, input.values)
        return { ok: true, readOnly: true, command: cmd.command, args: cmd.args }
      }
      return { ok: true, readOnly: true, grammar: describe(op) }
    },
  }

  return [describeReadOp as McpShapeTool]
}

export function createBytedancePack(opts?: { codebaseTransport?: GitForgeTransport }): ScenarioPack {
  const codebaseWriters = createGitForgeChannelWriters({
    codebaseTransport: opts?.codebaseTransport ?? createDefaultCodebaseCliTransport(),
  }).filter(w => w.channelId === 'codebase_mr')

  return {
    id: 'bytedance',
    displayName: 'ByteDance Enterprise Suite Pack',
    version: '4.0.0',
    description: 'Wraps ByteDance BPM, Security FDE, Oncall, SCM, Codebase MR adapters, internal domain exclusions, Aiden model presets, and built-in enterprise card recognizers.',
    channels: [
      {
        channelId: 'codebase_mr',
        kind: 'git_forge',
        displayName: 'Codebase MR',
        requiresRedlineCheck: true,
      },
    ],
    channelWriters: codebaseWriters,
    categories: [
      { id: 'approval', label: 'BPM Approval', description: 'BPM and UAMS approval tickets' },
      { id: 'security', label: 'Security FDE / ByteSOC', description: 'Delivery and security risk items' },
      { id: 'oncall', label: 'Oncall', description: 'ByteOncall flows and alerts' },
      { id: 'build', label: 'SCM Build / Release', description: 'SCM builds and version releases' },
      { id: 'mr', label: 'Codebase MR', description: 'Codebase merge requests and Argus autofix cards' },
    ],
    commands: BYTEDANCE_READ_OPS.map(op => ({
      id: op,
      description: describe(op),
      readOnly: true,
      operation: op,
    })),
    recognizers: builtinRecognizers,
    capabilities: [
      {
        id: bpmCapabilityName,
        entityTypes: ['bpm.ticket'],
        source: installedSources.find(s => s.name === bpmCapabilityName),
        create: (clock, capOpts) => new BpmAdapter({ selfIds: (capOpts?.selfIds as string[]) ?? [] }, clock),
      },
      {
        id: securityFdeCapabilityName,
        entityTypes: ['security.fde.risk'],
        source: installedSources.find(s => s.name === securityFdeCapabilityName),
        create: (clock, capOpts) => new SecurityFdeAdapter({ clock, ...(capOpts ?? {}) }),
      },
      {
        id: oncallCapabilityName,
        entityTypes: ['oncall.flow'],
        source: installedSources.find(s => s.name === oncallCapabilityName),
        create: (clock, capOpts) => new OncallAdapter({ clock, ...(capOpts ?? {}) }),
      },
      {
        id: scmCapabilityName,
        entityTypes: ['scm.version'],
        source: installedSources.find(s => s.name === scmCapabilityName),
        create: (clock, capOpts) => new ScmAdapter({
          repositories: (capOpts?.repositories as string[]) ?? [],
          selfIds: (capOpts?.selfIds as string[]) ?? [],
        }, clock),
      },
      {
        id: mrName,
        entityTypes: [mrType],
        source: installedSources.find(s => s.name === mrName),
      },
    ],
    connectors: [],
    tools: createBytedancePackTools(),
    agentPresets: [
      {
        specId: 'bytedance-mr-reviewer',
        name: 'Codebase MR & Oncall Reviewer',
        role: 'reviewer',
        runtimeId: 'internal',
        model: BYTEDANCE_MODEL_PRESETS.defaultModel,
        sandboxTier: 'seatbelt_ro',
        maxSensitivity: 'normal',
        workspaceMode: 'inherit',
        workspacePermission: 'read_only',
        memoryScope: 'work',
        sendMode: 'strict',
        effort: 'medium',
        systemPrompt: 'Inspect ByteDance BPM, Oncall, Security FDE, and Codebase MR items using read-only bytedcli grammars and route writes behind R3 approval.',
        tools: ['bytedance_describe_read_command', 'get_entity_status', 'list_obligations'],
      },
    ],
    routines: [
      {
        routineId: 'bytedance.sla_due',
        kind: 'sla_due',
        title: 'Track BPM, Security FDE, and Codebase MR review SLAs',
        scheduleExpr: '*/20 * * * *',
        match: { source: 'bytedance', category: 'mr' },
        agentSpecId: 'bytedance-mr-reviewer',
        enabled: true,
      },
    ],
    policyDefaults: {
      isolatedDomainExclusions: INTERNAL_DOMAIN_EXCLUSIONS,
      modelPresets: BYTEDANCE_MODEL_PRESETS,
    },
    uiPanels: [
      { id: 'bytedance.enterprise', title: 'ByteDance Enterprise', route: '/bytedance/ops', order: 15 },
    ],
    uiLabels: {
      'pack.bytedance.name': 'ByteDance Enterprise',
      'category.approval': 'BPM 审批',
      'category.security': '安全风险',
      'category.oncall': 'Oncall 工单',
      'category.build': 'SCM 构建',
      'category.mr': 'Codebase MR',
      'channel.codebase_mr': 'Codebase MR',
    },
  }
}

export const bytedancePack: ScenarioPack = createBytedancePack()
