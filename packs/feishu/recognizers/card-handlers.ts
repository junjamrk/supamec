import {
  type BatchDigestEntry,
  type CardDetails,
  type CardFallbackClassification,
  type CardFallbackHandler,
  type Change,
  extractEntrySender,
  makeSubAnchor,
  parseTableFromLines,
  type Ref,
  stableFallbackId,
  stripListPrefix,
} from '../../../core/sdk/index.ts'
import { larkApprovalKey } from '../adapters/keys.ts'

const FEISHU_NOISE_CARD_PATTERN = /(?:^正在为你悉心打磨|^产品指令搜索-|\s-\s相关结果$|车位权限已开通|权限已为您开通|已为您开通|妙记查看权限|智能纪要助手|感谢卡|新年礼盒|年终活动|AI\s*无人值守.+自动同意|已自动同意|应用授权操作通知|个人权限即将过期)/iu

function extractApprovalIdFromUrl(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl)
    const pathParam = u.searchParams.get('path') ?? ''
    const decoded = pathParam.includes('%') ? decodeURIComponent(pathParam) : pathParam
    const m = /(?:^|[?&])instance(?:Id|_id|Code|_code)=([A-Za-z0-9_-]{6,64})/u.exec(decoded)
    if (m?.[1]) return m[1]
    for (const key of ['instance_code', 'instanceCode', 'instance_id', 'instanceId']) {
      const direct = u.searchParams.get(key)?.trim()
      if (direct && /^[A-Za-z0-9_-]{6,64}$/u.test(direct)) return direct
    }
    const pathMatch = /\/approval\/(?:admin\/)?(?:detail|instance|instances)\/([A-Za-z0-9_-]{6,64})/iu.exec(u.pathname)
    return pathMatch?.[1] ?? null
  } catch {
    return null
  }
}

export const feishuCardHandler: CardFallbackHandler = {
  id: 'feishu.cards',

  isNoiseCard(_row: Change, info: CardDetails): boolean {
    return FEISHU_NOISE_CARD_PATTERN.test(info.title) || FEISHU_NOISE_CARD_PATTERN.test(info.allText.slice(0, 300))
  },

  extractBatchEntries(row: Change, info: CardDetails, tenant: string): BatchDigestEntry[] {
    const instanceIds: string[] = []
    for (const rawUrl of info.urls) {
      const inst = extractApprovalIdFromUrl(rawUrl)
      if (inst && !instanceIds.includes(inst)) instanceIds.push(inst)
    }
    if (!/每日待办提醒|条待办未处理/u.test(info.allText) && !(instanceIds.length >= 2 && /待办|待审批|待处理|审批提醒/u.test(info.allText))) {
      return []
    }
    const parsedTable = parseTableFromLines(info.bodyLines)
    const numbered: string[] = []
    for (const line of info.bodyLines) {
      const m = /^\s*\d+[.、)]\s*(.{3,240})$/u.exec(line.trim())
      if (m?.[1] && /发起|提交|审批|申请|待办|待处理/u.test(m[1])) {
        numbered.push(m[1].trim())
      }
    }
    if (numbered.length === 0) {
      for (const m of info.allText.matchAll(/(?:^|\n|\|)\s*\d+[.、)]\s*([^\n|]{3,160})/gu)) {
        const item = m[1]!.trim()
        if (item && /发起|提交|审批|申请/u.test(item)) numbered.push(item)
      }
    }
    const out: BatchDigestEntry[] = []
    const seen = new Set<string>()
    const count = Math.max(numbered.length, instanceIds.length)
    for (let i = 0; i < count; i++) {
      const inst = instanceIds[i]
      let ek: Ref | null = null
      if (inst) {
        try { ek = larkApprovalKey(tenant, inst) } catch { ek = null }
      }
      const lineText = numbered[i] ?? (inst ? info.bodyLines.find(l => l.includes(inst))?.trim() : undefined)
      const label = lineText ?? (inst ? `审批待办 ${inst}` : '')
      if (!label) continue
      const id = ek ? `cand_ent_${ek}` : stableFallbackId('cand_apr_digest', [row.stream, row.id, i, label])
      if (seen.has(id)) continue
      seen.add(id)
      const overdue = /超过\s*24\s*小时/u.test(lineText ?? info.allText)
      const linkLabel = inst ? info.card.links.find(l => l.url.includes(inst))?.label?.trim() : undefined
      const entryQuote = (lineText || (linkLabel && inst ? `${linkLabel} (${inst})` : label)).slice(0, 240)
      const sender = extractEntrySender(lineText ?? '') ?? row.author
      out.push({
        id,
        entityKey: ek,
        title: stripListPrefix(label).slice(0, 80),
        quote: entryQuote,
        anchor: makeSubAnchor(row.id, inst ? `apr-${inst}` : `apr-${i + 1}`),
        sender,
        cardKind: parsedTable ? 'table' : 'digest',
        tier: overdue ? 'L1' : 'L2',
        urgency: 'today',
        reason: '审批中心每日待办汇总卡片拆解',
        template: 'lark-approval.digest-card@1',
      })
    }
    return out
  },

  classifyFallback(row: Change, info: CardDetails): CardFallbackClassification | null {
    const { title, allText } = info

    // Pending approval card missing instanceId due to transport truncation
    if (/(?:待你审批|待您审批)/u.test(title) && !/(?:已通过|已同意|已拒绝|已驳回|已撤回|已完成|自动同意)/u.test(allText)) {
      return {
        kind: 'candidate',
        match: {
          id: stableFallbackId('cand_apr', [row.stream, title]),
          tier: 'L2',
          sourceKind: 'recognized_card',
          template: 'lark-approval.pending-card@1',
          title: title.slice(0, 80),
          urgency: 'today',
          confidence: 'high',
          reason: '待本人审批卡片（未包含实例编号）',
        },
      }
    }

    // Mailroom / express pickup card fallback when code field was truncated
    if (/小邮局取件提醒|包裹已到达/u.test(title)) {
      return {
        kind: 'candidate',
        match: {
          id: stableFallbackId('cand_life', [row.stream, row.id]),
          tier: 'L2',
          sourceKind: 'recognized_card',
          template: 'express.mailroom@1',
          title: title.slice(0, 80),
          urgency: 'today',
          confidence: 'high',
          reason: '生活事项：快递/包裹待取件',
        },
      }
    }

    // Calendar invitation requiring RSVP
    if (/邀请你加入日程/u.test(title)) {
      return {
        kind: 'candidate',
        match: {
          id: stableFallbackId('cand_cal', [row.stream, title, info.bodyLines[0] ?? row.id]),
          tier: 'L2',
          sourceKind: 'recognized_card',
          template: 'calendar.invite@1',
          title: info.bodyLines[0] ? `${title}：${info.bodyLines[0]}`.slice(0, 80) : title.slice(0, 80),
          urgency: 'soon',
          confidence: 'medium',
          reason: '日程邀请待回应（RSVP）',
        },
      }
    }

    return null
  },
}

export const feishuCardHandlers: readonly CardFallbackHandler[] = Object.freeze([feishuCardHandler])
