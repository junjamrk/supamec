import { isAlertRecovered } from '../../alert-recovery.ts'
import { immutableSet } from '../../../core/sdk/collections.ts'
import {
  applyQueryOrPathId,
  type CardView,
  type Change,
  createIdCollector,
  parseCounterparty,
  parseSafeUrl,
  type Participant,
  plainText,
  type Recognizer,
  safeKey,
  statusFieldValues,
  unscannedText,
  viewCards,
  withOptional,
} from '../../../core/sdk/index.ts'
import { approvalCode } from '../adapters/lark-read-fields.ts'
import { larkApprovalKey } from '../adapters/keys.ts'

const larkRouteWords = immutableSet(['lark'])

function isBpmUrlOrContext(views: readonly CardView[], author: Participant): boolean {
  if (/\bbpm\b|流程中心|权限审批|\buams\b/iu.test(author.displayName)) return true
  for (const view of views) {
    if (/\bbpm\b/iu.test(view.allText)) return true
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (!url) continue
      const host = url.hostname.toLowerCase()
      if (host.startsWith('bpm.') || /^\/permission_ticket(?:\/|$)/iu.test(url.pathname)) {
        return true
      }
    }
  }
  return false
}

function isValidApprovalCode(value: string): boolean {
  return approvalCode.safeParse(value).success
}

function extractMiniProgramApprovalId(url: URL): string | null {
  const pathParam = url.searchParams.get('path')
  if (!pathParam) return null
  const qIdx = pathParam.indexOf('?')
  if (qIdx < 0) return null
  const inner = new URLSearchParams(pathParam.slice(qIdx + 1))
  for (const key of ['instanceId', 'instance_id', 'instanceCode', 'instance_code']) {
    const val = inner.get(key)?.trim()
    if (val && isValidApprovalCode(val)) return val
  }
  return null
}

function isLarkApprovalUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  const feishuHost = host.endsWith('.feishu.cn')
    || host === 'feishu.cn'
    || host.endsWith('.larkoffice.com')
    || host.endsWith('.larksuite.com')
  if (!feishuHost) return false
  if (url.protocol === 'lark:') {
    return host.startsWith('applink.') && (
      /approval/iu.test(url.pathname)
      || url.searchParams.has('instance_code')
      || url.searchParams.has('instanceCode')
    )
  }
  if (/\/approval(?:\/|$)/iu.test(url.pathname)) return true
  if (host.startsWith('applink.') && /\/mini_program\/open\/?$/iu.test(url.pathname)) {
    const pathParam = url.searchParams.get('path') ?? ''
    if (/approval_bot/iu.test(pathParam) && extractMiniProgramApprovalId(url) !== null) return true
  }
  return false
}

const larkApprovalFieldLabel = /^(?:审批编号|审批实例(?:编号|号|id|code)?|实例(?:编号|号|id|code)|instance[_\s-]*(?:code|id))$/iu
const larkApprovalTerminal = /(?:已通过|审批通过|已同意|已拒绝|已驳回|已撤回|已撤销|已完成|已取消|已抄送|审批结果)/u
const larkApprovalTodo = /(?:待办|待审批|待处理|待你审批|待您审批|提交的.{0,20}审批|发起的.{0,20}审批|请审批|催办|审批提醒|审批请求|\bpending\b)/iu

function hasLarkApprovalContext(views: readonly CardView[], author: Participant): boolean {
  if (/飞书审批|lark\s*approval|^审批$/iu.test(author.displayName)) return true
  for (const view of views) {
    if (/飞书审批|lark\s*approval/iu.test(view.title)) return true
    if (/审批/u.test(view.title) && view.card.fields.some(f => larkApprovalFieldLabel.test(f.label.trim()))) {
      return true
    }
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (url && isLarkApprovalUrl(url)) return true
    }
  }
  return false
}

function extractLarkApprovalCode(views: readonly CardView[]): string | null {
  const collector = createIdCollector(isValidApprovalCode)
  for (const view of views) {
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (!url || !isLarkApprovalUrl(url)) continue
      if (url.protocol !== 'https:' && url.protocol !== 'lark:') {
        collector.fail()
        continue
      }
      const miniId = extractMiniProgramApprovalId(url)
      if (miniId) {
        collector.add(miniId)
      } else {
        applyQueryOrPathId(
          collector,
          url,
          ['instance_code', 'instanceCode', 'instance_id', 'instanceId'],
          /\/approval\/(?:admin\/)?(?:detail|instance|instances)\/([^/?#]+)/iu,
          isValidApprovalCode,
          undefined,
          larkRouteWords,
        )
      }
    }
    for (const field of view.card.fields) {
      if (larkApprovalFieldLabel.test(field.label.trim())) collector.add(field.value)
    }
    const text = unscannedText(view, larkApprovalFieldLabel)
    for (const match of text.matchAll(/(?:\binstance[_\s-]*(?:id|code)|审批实例\s*(?:id|code|编号)|审批编号)[\s:=：#`"]+([^\s,，。;；)）】\]"'`]+)/giu)) {
      if (match[1]) collector.add(match[1])
    }
    for (const match of text.matchAll(/(?:\binstance|审批实例)[\s:=：#`"]+(?!(?:id|code)(?:$|[\s:=：#`"]))([A-Za-z0-9_-]{4,128})(?=$|[\s,，。;；)）】\]"'`])/giu)) {
      if (match[1]) collector.add(match[1])
    }
  }
  return collector.result()
}

export { isAlertRecovered }

const expressPickupCue = /(?:取件码|提货码|取货码|开柜码|丰巢|菜鸟驿站|妈妈驿站|兔喜|快递驿站|快递柜|快递.{0,8}待取|包裹.{0,8}(?:已到|到达|代收|待取|存入)|pickup\s*code)/iu
const expressCompletedCue = /(?:已签收|已取件|已取走|已退回|已退件|已失效)/u
const expressCodeFieldLabel = /^(?:取件码|提货码|取货码|取件凭证|开柜码|包裹位置|货架号|pickup[_\s-]*code)$/iu
const expressLocationFieldLabel = /^(?:取件(?:地址|地点|位置)|驿站(?:名称|地址)?|快递柜|存放(?:地点|地址|位置)|地址|地点|位置|location|address|station)$/iu
const expressCodePattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{1,23}[A-Za-z0-9])?$/u

function fullChangeText(change: Change, views: readonly CardView[]): string {
  if (views.length > 0) return views.map(view => view.allText).join('\n')
  return change.content ? plainText(change.content) : ''
}

function extractExpressPickup(change: Change, views: readonly CardView[]): { pickupCode: string; location: string } | null {
  const codes = createIdCollector(value => expressCodePattern.test(value))
  let fieldLocation: string | undefined
  for (const view of views) {
    for (const field of view.card.fields) {
      const label = field.label.trim()
      if (expressCodeFieldLabel.test(label)) {
        codes.add(field.value)
      } else if (expressLocationFieldLabel.test(label) && !fieldLocation) {
        const value = field.value.trim()
        if (value) fieldLocation = value
      }
    }
  }
  const text = views.length > 0
    ? views.map(view => unscannedText(view, expressCodeFieldLabel)).join('\n')
    : fullChangeText(change, views)
  for (const match of text.matchAll(/(?:取件码|提货码|取货码|开柜码|pickup\s*code)(?:[\s为是:=：#【\[]+([^\s,，。;；!！?？】\]]+)|(\d[A-Za-z0-9-]{1,24})(?=$|[\s,，。;；!！?？】\]]))/giu)) {
    const candidate = match[1] ?? match[2]
    if (candidate) codes.add(candidate)
  }
  const pickupCode = codes.result()
  if (!pickupCode) return null

  let location = fieldLocation
  if (!location) {
    const labeled = /(?:取件(?:地址|地点|位置)|驿站(?:地址|名称)?|存放(?:于|地址|地点|位置)|地址|地点|已(?:存入|放入|到达|投递至|送达))[\s:=：]*([^\n,，。;；!！?？]{2,80})/u.exec(text)
    if (labeled?.[1]) location = labeled[1].trim()
  }
  if (!location) {
    const station = /((?:菜鸟驿站|丰巢(?:快递柜)?|妈妈驿站|兔喜(?:生活)?|中邮速递易|近邻宝|京东快递柜|[\u4e00-\u9fa5A-Za-z0-9]{1,24}(?:驿站|快递柜|收发室|快递点|小邮局))(?:[（(][^）)\n]{1,40}[）)])?)/u.exec(text)
    if (station?.[1]) location = station[1].replace(/^(?:请前往|请到|前往|请至|至|在|于)/u, '').trim()
  }
  if (!location) return null
  return { pickupCode, location }
}

const inviteRelayCue = /(?:邀请码接力|邀请码.{0,6}接力|接力.{0,6}邀请码|助力活动|邀好友.{0,6}助力|邀请好友.{0,6}(?:助力|赢|领|瓜分)|扫码.{0,6}助力|组队.{0,6}(?:助力|瓜分)|砍一刀|福利接力|口令接力)/iu

export const feishuRecognizers: readonly Recognizer[] = Object.freeze([
  {
    id: 'alert.recovered-card@1',
    match(change, author) {
      const views = viewCards(change)
      return views.length > 0 && isAlertRecovered(views, author)
    },
    extract() {
      return [{ kind: 'noise', category: null }]
    },
  },
  {
    id: 'lark-approval.card@1',
    match(change, author) {
      const views = viewCards(change)
      if (views.length === 0 || isBpmUrlOrContext(views, author) || !hasLarkApprovalContext(views, author)) {
        return false
      }
      const isTerminal = views.some(view =>
        larkApprovalTerminal.test(view.title)
        || statusFieldValues(view).some(value => larkApprovalTerminal.test(value)),
      )
      if (isTerminal) return false
      return views.some(view =>
        larkApprovalTodo.test(view.title)
        || statusFieldValues(view).some(value => larkApprovalTodo.test(value))
        || larkApprovalTodo.test(view.bodyText),
      )
    },
    extract(change, context) {
      const views = viewCards(change)
      const code = extractLarkApprovalCode(views)
      if (!code) return []
      const entityKey = safeKey(() => larkApprovalKey(context.tenant, code))
      if (!entityKey) return []
      return [withOptional(
        { kind: 'notification', category: 'approval', entityKey, lifecycleHint: 'active' },
        { counterparty: parseCounterparty(views) },
      )]
    },
  },
  {
    id: 'express.pickup@1',
    match(change) {
      const views = viewCards(change)
      const text = fullChangeText(change, views)
      return expressPickupCue.test(text) && !expressCompletedCue.test(text)
    },
    extract(change) {
      const views = viewCards(change)
      const text = fullChangeText(change, views)
      if (expressCompletedCue.test(text)) return []
      const extracted = extractExpressPickup(change, views)
      if (!extracted) return []
      return [{
        kind: 'notification',
        category: 'life',
        fields: { pickupCode: extracted.pickupCode, location: extracted.location },
      }]
    },
  },
  {
    id: 'invite.relay@1',
    match(change) {
      const views = viewCards(change)
      return inviteRelayCue.test(fullChangeText(change, views))
    },
    extract() {
      return [{ kind: 'noise', category: null }]
    },
  },
])
