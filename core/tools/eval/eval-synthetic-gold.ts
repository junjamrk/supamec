import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import type { ChatLine, ChatVerdict } from '../../derive/chat-intake.ts'
import { formatRef, type Change, type Observation, type Participant, type Ref } from '../../domain.ts'
import type { ModelPort } from '../../ports.ts'
import { runFunnelEval, type EvalBundle, type EvalReport } from './funnel-eval.ts'

const TENANT = 'synth'
const OWNER = 'owner'

const me = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'participant', nativeId: 'owner_01' })
const peerA = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'participant', nativeId: 'peer_a' })
const peerB = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'participant', nativeId: 'peer_b' })
const botBpm = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'participant', nativeId: 'bot_bpm' })

const dmA = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'conversation', nativeId: 'oc_dm_peer_a' })
const dmB = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'conversation', nativeId: 'oc_dm_peer_b' })
const groupOps = formatRef({ platform: 'feishu', tenant: TENANT, kind: 'conversation', nativeId: 'oc_group_ops' })

const msg = (id: string) => formatRef({ platform: 'feishu', tenant: TENANT, kind: 'message', nativeId: id })
const bpmEntity = (id: string) => formatRef({ platform: 'bytedance', tenant: 'bpm', kind: 'entity', nativeId: id })

export const SYNTHETIC_REFS = {
  owner: OWNER,
  tenant: TENANT,
  me,
  peerA,
  peerB,
  botBpm,
  dmA,
  dmB,
  groupOps,
  bpmEntity,
  msg,
} as const

export function buildSyntheticGoldBundle(options: { includeTerminalSorInTimeline?: boolean } = {}): EvalBundle {
  const batchCard: Change = {
    id: msg('batch_digest_01'),
    kind: 'message.created',
    stream: groupOps,
    author: botBpm,
    authorKind: 'bot',
    isSelf: false,
    occurredAt: '2026-12-04T01:30:00.000Z',
    content: {
      blocks: [{
        type: 'card',
        title: 'BPM-Pending ticket reminder (CN)',
        fields: [
          { label: '待处理工单', value: '共 5 条待审批' },
        ],
        body: [
          { type: 'text', spans: [{ type: 'text', text: '1. 发布单 #700001 灰度变更审批 · 发起人: collab_01' }] },
          { type: 'text', spans: [{ type: 'text', text: '2. 发布单 #700002 配置回滚审批 · 发起人: collab_02' }] },
          { type: 'text', spans: [{ type: 'text', text: '3. 发布单 #700003 权限申请审批 · 发起人: peer_a' }] },
          { type: 'text', spans: [{ type: 'text', text: '4. 发布单 #700004 容量扩容审批 · 发起人: peer_b' }] },
          { type: 'text', spans: [{ type: 'text', text: '5. 发布单 #700005 值班交接审批 · 发起人: collab_01' }] },
        ],
        links: [
          { label: '发布单 #700001 灰度变更审批', url: 'https://bpm.bytedance.net/record/700001' },
          { label: '发布单 #700002 配置回滚审批', url: 'https://bpm.bytedance.net/record/700002' },
          { label: '发布单 #700003 权限申请审批', url: 'https://bpm.bytedance.net/record/700003' },
          { label: '发布单 #700004 容量扩容审批', url: 'https://bpm.bytedance.net/record/700004' },
          { label: '发布单 #700005 值班交接审批', url: 'https://bpm.bytedance.net/record/700005' },
        ],
      }],
    },
  }

  // G062 / G063 regression: two distinct DM streams share the exact same raw localMsgId ("local_msg_101")
  const dmAMessage: Change = {
    id: msg('local_msg_101'),
    kind: 'message.created',
    stream: dmA,
    author: peerA,
    authorKind: 'human',
    isSelf: false,
    occurredAt: '2026-12-04T02:00:00.000Z',
    cursor: JSON.stringify(['oc_dm_peer_a', '1', msg('local_msg_101')]),
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '请今天下班前帮我核对 peer_a 的发布配置' }] }] },
  }

  const dmBMessage: Change = {
    id: msg('local_msg_101'),
    kind: 'message.created',
    stream: dmB,
    author: peerB,
    authorKind: 'human',
    isSelf: false,
    occurredAt: '2026-12-04T02:05:00.000Z',
    cursor: JSON.stringify(['oc_dm_peer_b', '1', msg('local_msg_101')]),
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: '请明天上午前帮我评审 peer_b 的测试方案' }] }] },
  }

  // Dynamic SoR lifecycle card: open at 02:10Z, later resolved via SoR at 03:00Z
  const dynamicSorCard: Change = {
    id: msg('bpm_dynamic_01'),
    kind: 'message.created',
    stream: groupOps,
    author: botBpm,
    authorKind: 'bot',
    isSelf: false,
    occurredAt: '2026-12-04T02:10:00.000Z',
    content: {
      blocks: [{
        type: 'card',
        title: '待你审批 BPM 工单 #880001',
        fields: [{ label: '工单号', value: '880001' }],
        body: [],
        links: [{ label: '查看详情', url: 'https://bpm.bytedance.net/ticket/880001' }],
      }],
    },
  }

  const noiseCard: Change = {
    id: msg('noise_card_01'),
    kind: 'message.created',
    stream: groupOps,
    author: botBpm,
    authorKind: 'bot',
    isSelf: false,
    occurredAt: '2026-12-04T02:15:00.000Z',
    content: {
      blocks: [{
        type: 'card',
        title: 'Compilation Succeed',
        fields: [{ label: '流水线', value: 'synth-ci-88' }],
        body: [],
        links: [],
      }],
    },
  }

  const openSorObs: Observation = {
    status: 'ok',
    entityKey: bpmEntity('880001'),
    entityType: 'bpm.ticket',
    observedAt: '2026-12-04T02:00:00.000Z',
    fields: { ticketId: '880001', status: 'pending', lifecycle: 'open' },
    freshness: { maxAgeSec: 60, swrSec: 30, sieSec: 120 },
    source: { capability: 'bpm', command: 'get', args: ['880001'] },
  }

  const terminalSorObs: Observation = {
    status: 'ok',
    entityKey: bpmEntity('880001'),
    entityType: 'bpm.ticket',
    observedAt: '2026-12-04T03:00:00.000Z',
    fields: { ticketId: '880001', status: '已通过', lifecycle: 'terminal' },
    freshness: { maxAgeSec: 3600, swrSec: 600, sieSec: 86400 },
    source: { capability: 'bpm', command: 'get', args: ['880001'] },
  }

  const participants: Participant[] = [
    { ref: me, displayName: 'owner', kind: 'human' },
    { ref: peerA, displayName: 'peer_a', kind: 'human' },
    { ref: peerB, displayName: 'peer_b', kind: 'human' },
    { ref: botBpm, displayName: 'BPM 审批助手', kind: 'bot' },
  ]

  return {
    owner: OWNER,
    tenant: TENANT,
    sessionOwner: me,
    aliases: ['owner_01'],
    timeZone: 'Asia/Shanghai',
    now: '2026-12-04T04:00:00.000Z',
    wideIntake: true,
    streams: [
      { ref: dmA, kind: 'dm', project: 'synth-proj', sensitivity: 'normal' },
      { ref: dmB, kind: 'dm', project: 'synth-proj', sensitivity: 'normal' },
      { ref: groupOps, kind: 'group', project: 'synth-proj', sensitivity: 'normal' },
    ],
    participants,
    entities: options.includeTerminalSorInTimeline ? [openSorObs, terminalSorObs] : [openSorObs],
    events: [batchCard, dmAMessage, dmBMessage, dynamicSorCard, noiseCard],
    gold: [
      { id: 'SYNTH_G001', title: '发布单 #700001 灰度变更审批', expected: 'actionable', matchEntityKeys: [bpmEntity('700001')], matchQuotes: ['700001'] },
      { id: 'SYNTH_G002', title: '发布单 #700002 配置回滚审批', expected: 'actionable', matchEntityKeys: [bpmEntity('700002')], matchQuotes: ['700002'] },
      { id: 'SYNTH_G003', title: '发布单 #700003 权限申请审批', expected: 'actionable', matchEntityKeys: [bpmEntity('700003')], matchQuotes: ['700003'] },
      { id: 'SYNTH_G004', title: '发布单 #700004 容量扩容审批', expected: 'actionable', matchEntityKeys: [bpmEntity('700004')], matchQuotes: ['700004'] },
      { id: 'SYNTH_G005', title: '发布单 #700005 值班交接审批', expected: 'actionable', matchEntityKeys: [bpmEntity('700005')], matchQuotes: ['700005'] },
      { id: 'SYNTH_G062', title: '核对 peer_a 发布配置', expected: 'actionable', stream: dmA, localMsgIds: ['local_msg_101'] },
      { id: 'SYNTH_G063', title: '评审 peer_b 测试方案', expected: 'actionable', stream: dmB, localMsgIds: ['local_msg_101'] },
      { id: 'SYNTH_SOR_DONE', title: 'BPM #880001 已通过', expected: 'done', matchEntityKeys: [bpmEntity('880001')] },
      { id: 'SYNTH_NOISE_1', title: 'Compilation Succeed', expected: 'noise', matchAnchors: [msg('noise_card_01')], matchKeywords: ['Compilation Succeed'] },
    ],
  }
}

export function createSyntheticGoldModel(): ModelPort {
  return {
    model: 'synthetic-eval-v1',
    async generate(req) {
      const ctx = JSON.parse(req.context) as { new: ChatLine[] }
      const items: ChatVerdict[] = ctx.new.map(l => ({
        kind: 'request',
        anchor: l.id,
        refersTo: null,
        summary: l.text.includes('peer_a')
          ? '核对 peer_a 发布配置'
          : l.text.includes('peer_b')
            ? '评审 peer_b 测试方案'
            : l.text.slice(0, 28),
        quote: l.text.slice(0, 32),
        counterparty: l.author,
        dueAt: null,
        confidence: 'high',
        urgency: 'today',
      }))
      return req.output.parse({ items })
    },
  }
}

export interface SyntheticGoldSuiteResult {
  passed: boolean
  report: EvalReport
  checks: {
    batchSplitAllFiveHit: boolean
    dmLocalMsgIdsIsolated: boolean
    dynamicSorResolved: boolean
    zeroNoiseInL1L2: boolean
  }
}

export async function runSyntheticGoldEval(options: { model?: ModelPort } = {}): Promise<SyntheticGoldSuiteResult> {
  const bundle = buildSyntheticGoldBundle({ includeTerminalSorInTimeline: false })
  const model = options.model ?? createSyntheticGoldModel()

  const report = await runFunnelEval(bundle, {
    model,
    sorProvider: async (entityKey, atIso) => {
      if (entityKey !== bpmEntity('880001')) return null
      return {
        status: 'ok',
        entityKey,
        entityType: 'bpm.ticket',
        observedAt: atIso,
        fields: { ticketId: '880001', status: '已通过', lifecycle: 'terminal' },
        freshness: { maxAgeSec: 3600, swrSec: 600, sieSec: 86400 },
        source: { capability: 'bpm', command: 'get', args: ['880001'] },
      }
    },
  })

  const checks = {
    batchSplitAllFiveHit: report.metrics.hitL1L2 === 7 && report.missedGold.length === 0,
    dmLocalMsgIdsIsolated: (report.diagnostics?.collidedLocalMsgIdsFixed ?? 0) >= 1 && report.missedGold.length === 0,
    dynamicSorResolved:
      (report.diagnostics?.dynamicSorRefreshes ?? 0) >= 1
      && (report.diagnostics?.reconciledTerminalEntities ?? 0) >= 1
      && report.metrics.terminalReopened === 0
      && report.metrics.falseDone === 0,
    zeroNoiseInL1L2: report.metrics.noiseInL1L2 === 0,
  }

  return {
    passed: Object.values(checks).every(Boolean),
    report,
    checks,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runSyntheticGoldEval()
    .then(result => {
      console.log(JSON.stringify(result, null, 2))
      if (!result.passed) process.exit(1)
    })
    .catch(error => {
      console.error('Synthetic gold eval failed:', error instanceof Error ? error.message : String(error))
      process.exit(1)
    })
}
