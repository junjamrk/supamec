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

export const bytedancePack: ScenarioPack = {
  id: 'bytedance',
  displayName: 'ByteDance Enterprise Suite Pack',
  version: '3.0.0',
  description: 'Wraps ByteDance BPM, Security FDE, Oncall, SCM, Codebase MR adapters and all built-in enterprise card recognizers.',
  channels: [
    {
      channelId: 'codebase_mr',
      kind: 'git_forge',
      displayName: 'Codebase MR',
      requiresRedlineCheck: true,
    },
  ],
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
      create: (clock, opts) => new BpmAdapter({ selfIds: (opts?.selfIds as string[]) ?? [] }, clock),
    },
    {
      id: securityFdeCapabilityName,
      entityTypes: ['security.fde.risk'],
      source: installedSources.find(s => s.name === securityFdeCapabilityName),
      create: (clock, opts) => new SecurityFdeAdapter({ clock, ...(opts ?? {}) }),
    },
    {
      id: oncallCapabilityName,
      entityTypes: ['oncall.flow'],
      source: installedSources.find(s => s.name === oncallCapabilityName),
      create: (clock, opts) => new OncallAdapter({ clock, ...(opts ?? {}) }),
    },
    {
      id: scmCapabilityName,
      entityTypes: ['scm.version'],
      source: installedSources.find(s => s.name === scmCapabilityName),
      create: (clock, opts) => new ScmAdapter({
        repositories: (opts?.repositories as string[]) ?? [],
        selfIds: (opts?.selfIds as string[]) ?? [],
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
