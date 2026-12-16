import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import {
  bpmTicketKey,
  bytesocRiskKey,
  codebaseMrKey,
  larkApprovalKey,
  oncallFlowKey,
  scmVersionKey,
  securityFdeRiskKey,
} from '../adapters/keys.ts'
import { formatRef, type Block, type Change, type Participant, type Ref } from '../domain.ts'
import {
  builtinRecognizers,
  createRecognizerRegistry,
  recognizeBatch,
  recognizeBotEvent,
  signalId,
  UnrecognizedTemplateTracker,
  type CardBlock,
  type RecognizerContext,
} from '../derive/recognizers/index.ts'
import { argusCardTitle } from '../watch/card-input.ts'

const tenant = 'bytedance-cn'
const occurredAt = '2026-12-04T07:00:00.000Z'

function makeRef(kind: 'conversation' | 'message' | 'participant', nativeId: string): Ref {
  return formatRef({ platform: 'feishu', tenant, kind, nativeId })
}

const defaultStream = makeRef('conversation', 'oc_default')
const defaultContext: RecognizerContext = { tenant }

function makeParticipant(id: string, displayName: string, kind: Participant['kind'] = 'bot'): Participant {
  return { ref: makeRef('participant', id), displayName, kind }
}

function textBlock(text: string): Block {
  return { type: 'text', spans: [{ type: 'text', text }] }
}

function makeCard(
  title: string,
  options: {
    body?: string[]
    fields?: { label: string, value: string }[]
    links?: { label: string, url: string }[]
    bodyBlocks?: Block[]
  } = {},
): CardBlock {
  return {
    type: 'card',
    title,
    body: options.bodyBlocks ?? (options.body ?? []).map(textBlock),
    fields: options.fields ?? [],
    links: options.links ?? [],
  }
}

function makeChange(
  id: string,
  author: Participant,
  blocks: Block[],
  overrides: Partial<Change> = {},
): Change {
  return {
    id: makeRef('message', id),
    kind: 'message.created',
    stream: defaultStream,
    author: author.ref,
    occurredAt,
    isSelf: false,
    authorKind: author.kind,
    content: { blocks },
    ...overrides,
  }
}

const registry = createRecognizerRegistry()

function getRecognizer(id: string) {
  const recognizer = registry.get(id)
  assert.ok(recognizer, `Missing recognizer ${id}`)
  return recognizer
}

describe('recognizer registry', () => {
  it('registers all 12 builtin recognizers with unique ids', () => {
    assert.equal(builtinRecognizers.length, 12)
    assert.equal(registry.recognizers.length, 12)
    const ids = new Set(builtinRecognizers.map(r => r.id))
    assert.deepEqual(ids, new Set([
      'bpm.todo-card@1',
      'bpm.result-card@1',
      'lark-approval.card@1',
      'bytesoc.risk-card@1',
      'security-fde.risk-card@1',
      'oncall.flow-card@1',
      'argus.autofix-mr-card@1',
      'codebase.mr-card@1',
      'scm.build-card@1',
      'alert.recovered-card@1',
      'express.pickup@1',
      'invite.relay@1',
    ]))
  })

  it('rejects duplicate recognizer ids', () => {
    const first = builtinRecognizers[0]
    assert.ok(first)
    assert.throws(() => createRecognizerRegistry([first, first]), /Duplicate recognizer id/)
  })
})

describe('bpm.todo-card@1', () => {
  const bot = makeParticipant('bpm_bot', 'BPM 流程中心')
  const otherBot = makeParticipant('other_bot', '日程助手')
  const recognizer = getRecognizer('bpm.todo-card@1')

  it('recognizes BPM todo and reminder cards with canonical bpmTicketKey', () => {
    const change = makeChange('bpm-todo-1', bot, [
      makeCard('BPM 审批待办提醒', {
        fields: [
          { label: 'BPM 单号', value: '987654321' },
          { label: '申请人', value: '张三' },
        ],
        links: [{ label: '查看详情', url: 'https://bpm.bytedance.net/record/987654321' }],
      }),
    ])
    const result = recognizeBotEvent(change, bot, defaultContext)
    assert.equal(result.matched, true)
    assert.equal(result.signals.length, 1)
    const signal = result.signals[0]
    assert.ok(signal)
    assert.equal(signal.kind, 'notification')
    assert.equal(signal.category, 'approval')
    assert.equal(signal.entityKey, bpmTicketKey('987654321'))
    assert.equal(signal.lifecycleHint, 'active')
    assert.equal(signal.counterparty, '张三')
    assert.equal(signal.via.recognizer, 'bpm.todo-card@1')
  })

  it('rejects wrong sender, result cards, plain text, malformed and conflicting ids', () => {
    const unrelated = makeChange('bpm-neg-1', otherBot, [
      makeCard('会议待办提醒', { links: [{ label: '查看', url: 'https://example.test/record/987654321' }] }),
    ])
    assert.equal(recognizer.match(unrelated, otherBot, defaultContext), false)

    const resultCard = makeChange('bpm-neg-2', bot, [
      makeCard('BPM 审批结果：已通过', {
        links: [{ label: '查看', url: 'https://bpm.bytedance.net/record/987654321' }],
      }),
    ])
    assert.equal(recognizer.match(resultCard, bot, defaultContext), false)

    const plain = makeChange('bpm-neg-3', bot, [textBlock('BPM 单号 987654321 待审批')])
    assert.equal(recognizer.match(plain, bot, defaultContext), false)

    const malformed = makeChange('bpm-neg-4', bot, [
      makeCard('BPM 审批待办', {
        links: [{ label: '查看', url: 'https://bpm.bytedance.net/record/00123' }],
      }),
    ])
    assert.deepEqual(recognizer.extract(malformed, defaultContext), [])

    const conflicting = makeChange('bpm-neg-5', bot, [
      makeCard('BPM 催办提醒', {
        fields: [{ label: '单号', value: '111111' }],
        links: [{ label: '查看', url: 'https://bpm.bytedance.net/record/222222' }],
      }),
    ])
    assert.deepEqual(recognizer.extract(conflicting, defaultContext), [])
  })
})

describe('bpm.result-card@1', () => {
  const bot = makeParticipant('bpm_bot', 'BPM')
  const recognizer = getRecognizer('bpm.result-card@1')

  it('classifies BPM result cards as terminal before todo recognizer', () => {
    for (const [suffix, title] of [
      ['approved', 'BPM 审批已通过'],
      ['rejected', 'BPM 审批已拒绝'],
      ['withdrawn', 'BPM 单据已撤回'],
      ['done', 'BPM 流程已完成'],
      ['summary', 'BPM 审批结果通知'],
    ] as const) {
      const change = makeChange(`bpm-res-${suffix}`, bot, [
        makeCard(title, {
          links: [{ label: '打开', url: 'https://bits.bytedance.net/permission_ticket/556677' }],
        }),
      ])
      const result = recognizeBotEvent(change, bot, defaultContext)
      assert.equal(result.matched, true)
      assert.equal(result.signals.length, 1)
      const signal = result.signals[0]
      assert.ok(signal)
      assert.equal(signal.kind, 'notification')
      assert.equal(signal.category, 'approval')
      assert.equal(signal.entityKey, bpmTicketKey('556677'))
      assert.equal(signal.lifecycleHint, 'terminal')
      assert.equal(signal.via.recognizer, 'bpm.result-card@1')
    }
  })

  it('rejects pending todo card and missing or invalid ticket id', () => {
    const todo = makeChange('bpm-res-neg-1', bot, [
      makeCard('BPM 待您审批', {
        body: ['参考历史申请已通过'],
        links: [{ label: '审批', url: 'https://bpm.bytedance.net/record/556677' }],
      }),
    ])
    assert.equal(recognizer.match(todo, bot, defaultContext), false)

    const missingId = makeChange('bpm-res-neg-2', bot, [makeCard('BPM 审批已通过')])
    assert.deepEqual(recognizer.extract(missingId, defaultContext), [])

    const httpLink = makeChange('bpm-res-neg-3', bot, [
      makeCard('BPM 审批已拒绝', {
        links: [{ label: '打开', url: 'http://bpm.bytedance.net/record/556677' }],
      }),
    ])
    assert.deepEqual(recognizer.extract(httpLink, defaultContext), [])
  })
})

describe('lark-approval.card@1', () => {
  const bot = makeParticipant('lark_apr', '飞书审批')
  const bpmBot = makeParticipant('bpm_bot', 'BPM')
  const recognizer = getRecognizer('lark-approval.card@1')

  it('recognizes Feishu approval todo card with tenant-scoped larkApprovalKey', () => {
    const code = '81D31358-93AF-92D6-7425-01A5D67C4E71'
    const change = makeChange('lark-apr-1', bot, [
      makeCard('李四提交的请假审批', {
        fields: [{ label: '发起人', value: '李四' }],
        links: [{ label: '去审批', url: `https://www.feishu.cn/approval/detail?instance_code=${code}` }],
      }),
    ])
    const result = recognizeBotEvent(change, bot, defaultContext)
    assert.equal(result.matched, true)
    const signal = result.signals[0]
    assert.ok(signal)
    assert.equal(signal.kind, 'notification')
    assert.equal(signal.category, 'approval')
    assert.equal(signal.entityKey, larkApprovalKey(tenant, code))
    assert.equal(signal.lifecycleHint, 'active')
    assert.equal(signal.via.recognizer, 'lark-approval.card@1')
  })

  it('rejects terminal approval card, BPM card, duplicate query params and bad escapes', () => {
    const passed = makeChange('lark-apr-neg-1', bot, [
      makeCard('请假审批已通过', {
        fields: [{ label: '审批编号', value: 'APR_2026_1' }],
      }),
    ])
    assert.equal(recognizer.match(passed, bot, defaultContext), false)

    const bpm = makeChange('lark-apr-neg-2', bpmBot, [
      makeCard('BPM 待审批', {
        fields: [{ label: '审批编号', value: '123456' }],
      }),
    ])
    assert.equal(recognizer.match(bpm, bpmBot, defaultContext), false)

    const dup = makeChange('lark-apr-neg-3', bot, [
      makeCard('飞书审批待办', {
        links: [{ label: '去审批', url: 'https://www.feishu.cn/approval/detail?instance_code=APR_1&instance_code=APR_2' }],
      }),
    ])
    assert.deepEqual(recognizer.extract(dup, defaultContext), [])

    const escaped = makeChange('lark-apr-neg-4', bot, [
      makeCard('飞书审批待办', {
        links: [{ label: '去审批', url: 'https://www.feishu.cn/approval/detail?instance_code=APR%2F1' }],
      }),
    ])
    assert.deepEqual(recognizer.extract(escaped, defaultContext), [])
  })
})

describe('bytesoc.risk-card@1', () => {
  const bot = makeParticipant('soc_bot', 'ByteSOC 安全中心')
  const fdeBot = makeParticipant('fde_bot', '安全中心')
  const recognizer = getRecognizer('bytesoc.risk-card@1')

  it('recognizes ByteSOC risk card with dueAt and severity', () => {
    const change = makeChange('soc-1', bot, [
      makeCard('【高危】敏感凭证泄露风险提醒', {
        fields: [
          { label: '风险ID', value: 'SOC-2026-0042' },
          { label: '严重等级', value: '高危' },
          { label: '整改截止时间', value: '2026-12-10T18:00:00+08:00' },
        ],
        links: [{ label: '立即处置', url: 'https://bytesoc.bytedance.net/risk/detail?risk_id=SOC-2026-0042' }],
      }),
    ])
    const result = recognizeBotEvent(change, bot, defaultContext)
    assert.equal(result.matched, true)
    const signal = result.signals[0]
    assert.ok(signal)
    assert.equal(signal.kind, 'notification')
    assert.equal(signal.category, 'security')
    assert.equal(signal.entityKey, bytesocRiskKey('SOC-2026-0042'))
    assert.equal(signal.lifecycleHint, 'active')
    assert.equal(signal.severity, 'high')
    assert.equal(signal.dueAt, '2026-12-10T10:00:00.000Z')
    assert.equal(signal.via.recognizer, 'bytesoc.risk-card@1')
  })

  it('rejects Security FDE cards, malformed risk ids and drops invalid dueAt dates', () => {
    const fdeCard = makeChange('soc-neg-1', fdeBot, [
      makeCard('Security FDE 交付风险提醒', {
        fields: [{ label: '风险ID', value: '507f1f77bcf86cd799439011' }],
      }),
    ])
    assert.equal(recognizer.match(fdeCard, fdeBot, defaultContext), false)

    const badId = makeChange('soc-neg-2', bot, [
      makeCard('ByteSOC 风险通知', {
        fields: [{ label: '风险ID', value: 'BAD/ID' }],
      }),
    ])
    assert.deepEqual(recognizer.extract(badId, defaultContext), [])

    const badDate = makeChange('soc-neg-3', bot, [
      makeCard('ByteSOC 凭证泄露风险', {
        fields: [
          { label: '风险ID', value: 'SOC_99' },
          { label: '截止时间', value: '2026-02-30T18:00:00+08:00' },
        ],
      }),
    ])
    const extracted = recognizer.extract(badDate, defaultContext)
    assert.equal(extracted.length, 1)
    assert.equal(extracted[0]?.dueAt, undefined)
    assert.equal(extracted[0]?.entityKey, bytesocRiskKey('SOC_99'))
  })
})

describe('security-fde.risk-card@1', () => {
  const bot = makeParticipant('sec_bot', '安全中心')
  const otherBot = makeParticipant('misc_bot', '行政通知')
  const recognizer = getRecognizer('security-fde.risk-card@1')

  it('recognizes 24-hex FDE risk card and normalizes hex casing via securityFdeRiskKey', () => {
    const upper = '507F1F77BCF86CD799439011'
    const lower = upper.toLowerCase()
    const change = makeChange('fde-1', bot, [
      makeCard('Security FDE 交付风险待整改', {
        fields: [
          { label: '风险ID', value: upper },
          { label: '风险等级', value: 'Critical' },
        ],
        links: [{ label: '查看风险', url: `https://security.bytedance.net/fde/risk/${lower}` }],
      }),
    ])
    const result = recognizeBotEvent(change, bot, defaultContext)
    assert.equal(result.matched, true)
    const signal = result.signals[0]
    assert.ok(signal)
    assert.equal(signal.kind, 'notification')
    assert.equal(signal.category, 'security')
    assert.equal(signal.entityKey, securityFdeRiskKey(lower))
    assert.equal(signal.lifecycleHint, 'active')
    assert.equal(signal.severity, 'critical')
    assert.equal(signal.via.recognizer, 'security-fde.risk-card@1')
  })

  it('rejects non-24-hex ids, conflicting ids and unrelated cards', () => {
    const shortId = makeChange('fde-neg-1', bot, [
      makeCard('Security FDE 交付风险', {
        fields: [{ label: '风险ID', value: '507f1f77bcf86cd79943901' }],
      }),
    ])
    assert.deepEqual(recognizer.extract(shortId, defaultContext), [])

    const conflict = makeChange('fde-neg-2', bot, [
      makeCard('Security FDE 交付风险', {
        fields: [{ label: '风险ID', value: '507f1f77bcf86cd799439011' }],
        links: [{ label: '查看', url: 'https://fde.bytedance.net/risk/507f1f77bcf86cd799439012' }],
      }),
    ])
    assert.deepEqual(recognizer.extract(conflict, defaultContext), [])

    const unrelated = makeChange('fde-neg-3', otherBot, [makeCard('工位搬迁通知')])
    assert.equal(recognizer.match(unrelated, otherBot, defaultContext), false)
  })
})

describe('oncall.flow-card@1', () => {
  const bot = makeParticipant('oncall_bot', 'ByteOncall')
  const otherBot = makeParticipant('doc_bot', '云文档')
  const recognizer = getRecognizer('oncall.flow-card@1')

  it('recognizes ByteOncall flow card with canonical oncallFlowKey', () => {
    const change = makeChange('oncall-1', bot, [
      makeCard('新的 Oncall 工单待处理', {
        fields: [{ label: '提单人', value: '王五' }],
        links: [{ label: '进入工单', url: 'https://oncall.bytedance.net/oncall/lark/flow?tenant=cn&id=8812345' }],
      }),
    ])
    const result = recognizeBotEvent(change, bot, defaultContext)
    assert.equal(result.matched, true)
    const signal = result.signals[0]
    assert.ok(signal)
    assert.equal(signal.kind, 'notification')
    assert.equal(signal.category, 'oncall')
    assert.equal(signal.entityKey, oncallFlowKey('8812345'))
    assert.equal(signal.lifecycleHint, 'active')
    assert.equal(signal.counterparty, '王五')
    assert.equal(signal.via.recognizer, 'oncall.flow-card@1')
  })

  it('rejects unrelated sender and malformed or conflicting flow ids', () => {
    const unrelated = makeChange('oncall-neg-1', otherBot, [makeCard('文档权限申请')])
    assert.equal(recognizer.match(unrelated, otherBot, defaultContext), false)

    const zeroId = makeChange('oncall-neg-2', bot, [
      makeCard('ByteOncall 工单', {
        links: [{ label: '打开', url: 'https://oncall.bytedance.net/oncall/flow?id=0' }],
      }),
    ])
    assert.deepEqual(recognizer.extract(zeroId, defaultContext), [])

    const conflict = makeChange('oncall-neg-3', bot, [
      makeCard('ByteOncall 工单', {
        fields: [{ label: 'Flow ID', value: '1001' }],
        links: [{ label: '打开', url: 'https://oncall.bytedance.net/flow/1002' }],
      }),
    ])
    assert.deepEqual(recognizer.extract(conflict, defaultContext), [])
  })
})

describe('argus.autofix-mr-card@1', () => {
  const argusBot = makeParticipant('argus_bot', 'Argus')
  const otherBot = makeParticipant('spoof_bot', 'Argus')
  const boundStream = makeRef('conversation', 'oc_argus')
  const otherStream = makeRef('conversation', 'oc_other')
  const boundContext: RecognizerContext = {
    tenant,
    argusBindings: [{
      stream: boundStream,
      author: argusBot.ref,
      origin: 'https://code.byted.org',
      repositories: ['supamec/core-repo'],
    }],
  }

  it('extracts unique MR link while ignoring unrelated coexisting ticket links', () => {
    const change = makeChange('argus-1', argusBot, [
      makeCard(argusCardTitle, {
        links: [
          { label: '关联工单', url: 'https://oncall.bytedance.net/flow/999' },
          { label: '查看 MR', url: 'https://code.byted.org/supamec/core-repo/merge_requests/42' },
          { label: '重复链接', url: 'https://code.byted.org/supamec/core-repo/merge_requests/42' },
        ],
      }),
    ], { stream: boundStream })
    const result = recognizeBotEvent(change, argusBot, boundContext)
    assert.equal(result.matched, true)
    assert.equal(result.unrecognizedTemplates.length, 0)
    const signal = result.signals[0]
    assert.ok(signal)
    assert.equal(signal.kind, 'notification')
    assert.equal(signal.category, 'mr')
    assert.equal(signal.entityKey, codebaseMrKey('supamec/core-repo', '42'))
    assert.equal(signal.via.recognizer, 'argus.autofix-mr-card@1')
  })

  it('emits wakeDiscovery without entityKey for title-only card', () => {
    const change = makeChange('argus-wake', argusBot, [makeCard(argusCardTitle)], { stream: boundStream })
    const result = recognizeBotEvent(change, argusBot, boundContext)
    assert.equal(result.matched, true)
    assert.equal(result.signals.length, 1)
    const signal = result.signals[0]
    assert.ok(signal)
    assert.equal(signal.kind, 'notification')
    assert.equal(signal.category, 'mr')
    assert.equal(signal.wakeDiscovery, true)
    assert.equal(signal.entityKey, undefined)
    assert.equal(signal.via.recognizer, 'argus.autofix-mr-card@1')
  })

  it('drops conflicting MR links cleanly without marking unrecognized', () => {
    const tracker = new UnrecognizedTemplateTracker()
    const change = makeChange('argus-conflict', argusBot, [
      makeCard(argusCardTitle, {
        links: [
          { label: 'MR 1', url: 'https://code.byted.org/supamec/core-repo/merge_requests/42' },
          { label: 'MR 2', url: 'https://code.byted.org/supamec/core-repo/merge_requests/43' },
        ],
      }),
    ], { stream: boundStream })
    const result = recognizeBotEvent(change, argusBot, boundContext, { tracker })
    assert.equal(result.matched, true)
    assert.deepEqual(result.signals, [])
    assert.deepEqual(result.unrecognizedTemplates, [])
    assert.deepEqual(tracker.top(20), [])
  })

  it('enforces bound stream, author, HTTPS origin and repositories, without falling through to codebase.mr-card@1', () => {
    const mrUrl = 'https://code.byted.org/supamec/core-repo/merge_requests/42'
    const wrongStream = makeChange('argus-bad-stream', argusBot, [
      makeCard(argusCardTitle, { links: [{ label: 'MR', url: mrUrl }] }),
    ], { stream: otherStream })
    assert.equal(recognizeBotEvent(wrongStream, argusBot, boundContext).matched, false)

    const wrongAuthor = makeChange('argus-bad-author', otherBot, [
      makeCard(argusCardTitle, { links: [{ label: 'MR', url: mrUrl }] }),
    ], { stream: boundStream })
    assert.equal(recognizeBotEvent(wrongAuthor, otherBot, boundContext).matched, false)

    const httpBindingContext: RecognizerContext = {
      tenant,
      argusBindings: [{ stream: boundStream, author: argusBot.ref, origin: 'http://code.byted.org' }],
    }
    const withHttpBinding = makeChange('argus-http', argusBot, [
      makeCard(argusCardTitle, { links: [{ label: 'MR', url: mrUrl }] }),
    ], { stream: boundStream })
    assert.equal(recognizeBotEvent(withHttpBinding, argusBot, httpBindingContext).matched, false)

    const wrongRepo = makeChange('argus-bad-repo', argusBot, [
      makeCard(argusCardTitle, {
        links: [{ label: 'MR', url: 'https://code.byted.org/other/repo/merge_requests/42' }],
      }),
    ], { stream: boundStream })
    const wrongRepoResult = recognizeBotEvent(wrongRepo, argusBot, boundContext)
    assert.equal(wrongRepoResult.matched, true)
    assert.deepEqual(wrongRepoResult.signals, [])
  })
})

describe('codebase.mr-card@1', () => {
  const bot = makeParticipant('codebase_bot', 'Codebase')
  const recognizer = getRecognizer('codebase.mr-card@1')

  it('recognizes active review request and terminal merged MR cards', () => {
    const activeChange = makeChange('mr-active', bot, [
      makeCard('MR 评审请求', {
        fields: [{ label: '作者', value: '赵六' }],
        links: [{ label: '查看 Diff', url: 'https://code.byted.org/supamec/core-repo/-/merge_requests/108/diffs' }],
      }),
    ])
    const active = recognizeBotEvent(activeChange, bot, defaultContext)
    assert.equal(active.matched, true)
    assert.equal(active.signals[0]?.category, 'mr')
    assert.equal(active.signals[0]?.entityKey, codebaseMrKey('supamec/core-repo', '108'))
    assert.equal(active.signals[0]?.lifecycleHint, 'active')
    assert.equal(active.signals[0]?.counterparty, '赵六')
    assert.equal(active.signals[0]?.via.recognizer, 'codebase.mr-card@1')

    const mergedChange = makeChange('mr-merged', bot, [
      makeCard('合并请求已合入', {
        body: ['supamec/core-repo MR 已合入'],
        links: [{ label: 'MR', url: 'https://code-tx.byted.org/supamec/core-repo/merge_requests/108' }],
      }),
    ])
    const merged = recognizeBotEvent(mergedChange, bot, defaultContext)
    assert.equal(merged.matched, true)
    assert.equal(merged.signals[0]?.entityKey, codebaseMrKey('supamec/core-repo', '108'))
    assert.equal(merged.signals[0]?.lifecycleHint, 'terminal')
  })

  it('excludes argusCardTitle, path traversal and conflicting MR links', () => {
    const argus = makeChange('mr-neg-argus', bot, [
      makeCard(argusCardTitle, {
        links: [{ label: 'MR', url: 'https://code.byted.org/supamec/core-repo/merge_requests/108' }],
      }),
    ])
    assert.equal(recognizer.match(argus, bot, defaultContext), false)

    const traversal = makeChange('mr-neg-trav', bot, [
      makeCard('MR 评审请求', {
        links: [{ label: 'MR', url: 'https://code.byted.org/supamec/../evil/merge_requests/108' }],
      }),
    ])
    assert.deepEqual(recognizer.extract(traversal, defaultContext), [])

    const conflict = makeChange('mr-neg-conflict', bot, [
      makeCard('MR 评审请求', {
        body: ['请评审 supamec/core-repo!10 和 supamec/core-repo!11'],
      }),
    ])
    assert.deepEqual(recognizer.extract(conflict, defaultContext), [])
  })
})

describe('scm.build-card@1', () => {
  const bot = makeParticipant('scm_bot', 'SCM 构建平台')
  const recognizer = getRecognizer('scm.build-card@1')

  it('recognizes failed terminal and running active SCM builds with watchRepo', () => {
    const failed = makeChange('scm-fail', bot, [
      makeCard('SCM 构建失败', {
        fields: [
          { label: '仓库', value: 'supamec/core-repo.git' },
          { label: '版本', value: '1.2.3-rc.1' },
        ],
      }),
    ])
    const failedResult = recognizeBotEvent(failed, bot, defaultContext)
    assert.equal(failedResult.matched, true)
    const failSignal = failedResult.signals[0]
    assert.ok(failSignal)
    assert.equal(failSignal.kind, 'notification')
    assert.equal(failSignal.category, 'build')
    assert.equal(failSignal.entityKey, scmVersionKey('supamec/core-repo', '1.2.3-rc.1'))
    assert.equal(failSignal.lifecycleHint, 'terminal')
    assert.equal(failSignal.watchRepo, 'supamec/core-repo')
    assert.equal(failSignal.via.recognizer, 'scm.build-card@1')

    const running = makeChange('scm-run', bot, [
      makeCard('SCM 构建中', {
        links: [{ label: '构建详情', url: 'https://scm.bytedance.net/repo/supamec/core-repo/version/2.0.0+build.5' }],
      }),
    ])
    const runResult = recognizeBotEvent(running, bot, defaultContext)
    assert.equal(runResult.matched, true)
    assert.equal(runResult.signals[0]?.entityKey, scmVersionKey('supamec/core-repo', '2.0.0+build.5'))
    assert.equal(runResult.signals[0]?.lifecycleHint, 'active')
    assert.equal(runResult.signals[0]?.watchRepo, 'supamec/core-repo')
  })

  it('rejects missing version, single-segment repo, traversal and unrelated card', () => {
    const noVersion = makeChange('scm-neg-1', bot, [
      makeCard('SCM 构建失败', {
        fields: [{ label: '仓库', value: 'supamec/core-repo' }],
      }),
    ])
    assert.deepEqual(recognizer.extract(noVersion, defaultContext), [])

    const badRepo = makeChange('scm-neg-2', bot, [
      makeCard('SCM 构建失败', {
        fields: [
          { label: '仓库', value: 'spy-core' },
          { label: '版本', value: '1.0.0' },
        ],
      }),
    ])
    assert.deepEqual(recognizer.extract(badRepo, defaultContext), [])

    const traversal = makeChange('scm-neg-3', bot, [
      makeCard('SCM 构建失败', {
        fields: [
          { label: '仓库', value: 'supamec/../evil' },
          { label: '版本', value: '1.0.0' },
        ],
      }),
    ])
    assert.deepEqual(recognizer.extract(traversal, defaultContext), [])

    const generic = makeChange('scm-neg-4', makeParticipant('hr', 'HR 助手'), [makeCard('年度体检通知')])
    assert.equal(recognizer.match(generic, makeParticipant('hr', 'HR 助手'), defaultContext), false)
  })
})

describe('alert.recovered-card@1', () => {
  const bot = makeParticipant('argos_bot', 'Argos 监控告警')
  const recognizer = getRecognizer('alert.recovered-card@1')

  it('recognizes recovered monitoring alert cards as noise with null category', () => {
    for (const [suffix, title] of [
      ['zh', '支付网关 5xx 告警已恢复'],
      ['resolved', '[RESOLVED] API latency alert'],
      ['ok', '[OK] CPU 监控告警'],
    ] as const) {
      const change = makeChange(`alert-ok-${suffix}`, bot, [makeCard(title)])
      const result = recognizeBotEvent(change, bot, defaultContext)
      assert.equal(result.matched, true)
      assert.equal(result.signals.length, 1)
      assert.equal(result.signals[0]?.kind, 'noise')
      assert.equal(result.signals[0]?.category, null)
      assert.equal(result.signals[0]?.via.recognizer, 'alert.recovered-card@1')
    }
  })

  it('rejects still-firing alerts and non-alert recovery notifications', () => {
    const firing = makeChange('alert-neg-1', bot, [makeCard('支付网关 5xx 告警未恢复')])
    assert.equal(recognizer.match(firing, bot, defaultContext), false)

    const nonAlertBot = makeParticipant('ops_bot', '园区服务')
    const canteen = makeChange('alert-neg-2', nonAlertBot, [makeCard('A 座食堂已恢复正常营业')])
    assert.equal(recognizer.match(canteen, nonAlertBot, defaultContext), false)
  })
})

describe('express.pickup@1', () => {
  const bot = makeParticipant('express_bot', '菜鸟驿站助手')
  const recognizer = getRecognizer('express.pickup@1')

  it('extracts pickupCode and location from card fields and inline text', () => {
    const cardChange = makeChange('exp-1', bot, [
      makeCard('取件码提醒', {
        fields: [
          { label: '取件码', value: '3-2-1048' },
          { label: '取件地址', value: '中关村园区菜鸟驿站' },
        ],
      }),
    ])
    const cardResult = recognizeBotEvent(cardChange, bot, defaultContext)
    assert.equal(cardResult.matched, true)
    assert.equal(cardResult.signals[0]?.kind, 'notification')
    assert.equal(cardResult.signals[0]?.category, 'life')
    assert.deepEqual(cardResult.signals[0]?.fields, {
      pickupCode: '3-2-1048',
      location: '中关村园区菜鸟驿站',
    })
    assert.equal(cardResult.signals[0]?.via.recognizer, 'express.pickup@1')

    const textChange = makeChange('exp-2', bot, [
      textBlock('您的包裹已到达方恒中心菜鸟驿站，取件码 8-1-2045，请及时领取。'),
    ])
    const textResult = recognizeBotEvent(textChange, bot, defaultContext)
    assert.equal(textResult.matched, true)
    assert.deepEqual(textResult.signals[0]?.fields, {
      pickupCode: '8-1-2045',
      location: '方恒中心菜鸟驿站',
    })
  })

  it('rejects signed deliveries, missing location and missing pickup code', () => {
    const signed = makeChange('exp-neg-1', bot, [
      makeCard('快递已签收', { body: ['您的包裹已签收，取件码 3-2-1048 已失效'] }),
    ])
    assert.equal(recognizer.match(signed, bot, defaultContext), false)

    const noLocation = makeChange('exp-neg-2', bot, [
      makeCard('快递取件通知', { fields: [{ label: '取件码', value: '3-2-1048' }] }),
    ])
    assert.deepEqual(recognizer.extract(noLocation, defaultContext), [])

    const noCode = makeChange('exp-neg-3', bot, [
      makeCard('菜鸟驿站通知', { fields: [{ label: '地址', value: 'A 座丰巢快递柜' }] }),
    ])
    assert.deepEqual(recognizer.extract(noCode, defaultContext), [])
  })
})

describe('invite.relay@1', () => {
  const bot = makeParticipant('promo_bot', '活动助手')
  const recognizer = getRecognizer('invite.relay@1')

  it('classifies invite code relay and boost activity cards as noise', () => {
    const relay = makeChange('inv-1', bot, [makeCard('邀请码接力赢周边')])
    const relayResult = recognizeBotEvent(relay, bot, defaultContext)
    assert.equal(relayResult.matched, true)
    assert.equal(relayResult.signals[0]?.kind, 'noise')
    assert.equal(relayResult.signals[0]?.category, null)
    assert.equal(relayResult.signals[0]?.via.recognizer, 'invite.relay@1')

    const boost = makeChange('inv-2', bot, [makeCard('周年庆助力活动', { body: ['邀请好友助力瓜分奖品'] })])
    assert.equal(recognizeBotEvent(boost, bot, defaultContext).signals[0]?.kind, 'noise')
  })

  it('rejects regular meeting and team-building invitations', () => {
    const meeting = makeChange('inv-neg-1', bot, [makeCard('邀请你参加架构评审会议')])
    assert.equal(recognizer.match(meeting, bot, defaultContext), false)

    const outing = makeChange('inv-neg-2', bot, [makeCard('Q4 团队活动报名通知')])
    assert.equal(recognizer.match(outing, bot, defaultContext), false)
  })
})

describe('deterministic ids, replay deduplication, fallback tracking and guards', () => {
  const bot = makeParticipant('bpm_bot', 'BPM')
  const unknownBot = makeParticipant('unknown_bot', '未知服务')

  it('produces identical SHA-256 signal ids on replay and deduplicates in recognizeBatch', () => {
    const change = makeChange('replay-1', bot, [
      makeCard('BPM 审批待办', {
        links: [{ label: '查看', url: 'https://bpm.bytedance.net/record/778899' }],
      }),
    ])
    const first = recognizeBotEvent(change, bot, defaultContext)
    const second = recognizeBotEvent(change, bot, defaultContext)
    assert.equal(first.signals.length, 1)
    assert.equal(first.signals[0]?.id, second.signals[0]?.id)

    const expectedEntityKey = bpmTicketKey('778899')
    const expectedId = createHash('sha256')
      .update(JSON.stringify([change.id, 'bpm.todo-card@1', 'notification', 'approval', expectedEntityKey, '', '']))
      .digest('hex')
    assert.equal(first.signals[0]?.id, expectedId)
    assert.equal(
      signalId(change.id, 'bpm.todo-card@1', { kind: 'notification', category: 'approval', entityKey: expectedEntityKey }),
      expectedId,
    )

    const batched = recognizeBatch(
      [{ change, author: bot }, { change, author: bot }],
      defaultContext,
    )
    assert.equal(batched.length, 1)
    assert.equal(batched[0]?.id, expectedId)
  })

  it('emits unrecognized fallback notifications and ranks top templates deterministically', () => {
    const tracker = new UnrecognizedTemplateTracker(2)
    const entries = [
      { id: 'u-1', title: '模板 B' },
      { id: 'u-2', title: '模板 A' },
      { id: 'u-3', title: '模板 C' },
      { id: 'u-4', title: '模板 B' },
      { id: 'u-5', title: '模板 A' },
      { id: 'u-6', title: '模板 C' },
      { id: 'u-7', title: '模板 C' },
    ].map(({ id, title }) => ({
      change: makeChange(id, unknownBot, [makeCard(title)]),
      author: unknownBot,
    }))

    const single = recognizeBotEvent(entries[0]!.change, unknownBot, defaultContext)
    assert.equal(single.matched, false)
    assert.deepEqual(single.unrecognizedTemplates, ['模板 B'])
    assert.equal(single.signals.length, 1)
    assert.equal(single.signals[0]?.kind, 'notification')
    assert.equal(single.signals[0]?.category, null)
    assert.equal(single.signals[0]?.template, '模板 B')
    assert.equal(single.signals[0]?.via.recognizer, 'unrecognized')

    const replayDuplicate = entries[0]!
    const batchSignals = recognizeBatch([...entries, replayDuplicate], defaultContext, { tracker })
    assert.equal(batchSignals.length, 7)

    const ranked = tracker.top(20)
    assert.deepEqual(ranked.map(entry => [entry.template, entry.count]), [
      ['模板 C', 3],
      ['模板 A', 2],
      ['模板 B', 2],
    ])
    assert.equal(ranked[0]?.sampleEvents.length, 2)
    assert.equal(tracker.top(2).length, 2)
    assert.deepEqual(tracker.top(0), [])

    ranked[0]?.sampleEvents.push(makeRef('message', 'mutated'))
    assert.equal(tracker.top(1)[0]?.sampleEvents.length, 2)
  })

  it('ignores human messages, self messages and non-created events', () => {
    const tracker = new UnrecognizedTemplateTracker()
    const human = makeParticipant('human_1', '普通同事', 'human')
    const card = makeCard('未知模板通知')

    const humanMsg = makeChange('guard-human', human, [card])
    const mismatchedAuthor = makeChange('guard-mismatch', bot, [card])
    const selfMsg = makeChange('guard-self', bot, [card], { isSelf: true })
    const recalledMsg = makeChange('guard-recalled', bot, [card], { kind: 'message.recalled' })
    const editedMsg = makeChange('guard-edited', bot, [card], { kind: 'message.edited' })

    for (const [change, author] of [
      [humanMsg, human],
      [mismatchedAuthor, human],
      [selfMsg, bot],
      [recalledMsg, bot],
      [editedMsg, bot],
    ] as const) {
      const result = recognizeBotEvent(change, author, defaultContext, { tracker })
      assert.equal(result.matched, false)
      assert.deepEqual(result.signals, [])
      assert.deepEqual(result.unrecognizedTemplates, [])
    }
    assert.deepEqual(tracker.top(20), [])
  })
})
