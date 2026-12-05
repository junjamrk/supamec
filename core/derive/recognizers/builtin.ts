import { positiveIdPattern, repoPattern } from '../../adapters/commands.ts'
import {
  bpmTicketKey,
  bytesocRiskIdPattern,
  bytesocRiskKey,
  codebaseMrKey,
  fdeRiskIdPattern,
  larkApprovalKey,
  oncallFlowKey,
  scmVersionKey,
  scmVersionPattern,
  securityFdeRiskKey,
} from '../../adapters/keys.ts'
import { approvalCode } from '../../adapters/lark-read-fields.ts'
import { plainText, type Block, type Change, type Participant, type Ref } from '../../domain.ts'
import { argusCardTitle } from '../../watch/card-input.ts'
import {
  cardBlocks,
  type ArgusBinding,
  type CardBlock,
  type LifecycleHint,
  type Recognizer,
  type RecognizerContext,
  type SeverityHint,
  type SignalDraft,
} from './types.ts'

type CardView = {
  card: CardBlock
  title: string
  bodyText: string
  allText: string
  urls: string[]
}

type IdCollector = {
  add(raw: string): void
  fail(): void
  result(): string | null
}

type QueryLookup = { kind: 'absent' } | { kind: 'invalid' } | { kind: 'found', value: string }

const unsafeUrlChars = /[\u0000-\u0020\u007f\\]/u
const routeWords = new Set([
  'admin', 'create', 'detail', 'details', 'flow', 'index', 'info', 'instance',
  'instances', 'lark', 'list', 'new', 'record', 'risk', 'risks', 'search', 'ticket', 'view',
])
const defaultArgusOrigins = ['https://code.byted.org', 'https://code-tx.byted.org'] as const
const repoFragment = String.raw`[A-Za-z0-9][\w.-]*(?:/[A-Za-z0-9][\w.-]*)+`
const mrStrictPath = new RegExp(String.raw`^/(${repoFragment})/(?:-/)?merge_requests/([1-9]\d{0,15})$`, 'u')
const mrLoosePath = new RegExp(String.raw`^/(${repoFragment})/(?:-/)?merge_requests/([^/?#]+)(?:/(?:diffs|commits|pipelines|overview))?/?$`, 'u')
const mrShorthand = new RegExp(String.raw`(?<![\w./-])(${repoFragment})(?:\s*(?:!|/MR\s*[#!/-]*|\s+MR\s*[#!])\s*([^\s,，。;；)）】\]"'` + '`' + String.raw`]+)|\s+MR\s+(\d+)(?=$|[\s,，。;；)）】\]"'` + '`' + String.raw`]))`, 'giu')
const scmRepoVersionPath = new RegExp(String.raw`^/repo/(${repoFragment})/version/([^/?#]+)/?$`, 'u')
const scmCodebaseRepoPath = new RegExp(String.raw`^/(${repoFragment})(?:/(?:tree|blob|commit|commits|releases|tags)(?:/|$)|/?$)`, 'u')
const scmInlineAt = new RegExp(String.raw`(?<![\w./-])(${repoFragment})@([^\s,，。;；)）】\]"'` + '`' + String.raw`]+)`, 'gu')
const scmLabeledRepo = new RegExp(String.raw`(?:\bSCM\b(?:\s+(?:repo(?:sitory)?|build))?|仓库(?:路径|名称|名)?|\brepo(?:sitory)?(?:[_\s-]*(?:path|name))?)[\s:=：` + '`' + String.raw`"']+(${repoFragment})`, 'giu')
const scmRepoSpaceVersion = new RegExp(String.raw`(?<![\w./-])(${repoFragment})\s+(v?\d+(?:\.\d+){1,3}(?:[._+-][A-Za-z0-9._+-]+)?)(?=$|[\s,，。;；)）】\]"'` + '`' + String.raw`])`, 'gu')
const statusFieldLabel = /^(?:(?:审批|工单|构建|告警|当前|流程)?(?:状态|结果)|status|state|result)$/iu
const counterpartyFieldLabel = /^(?:发起人|申请人|提交人|提单人|作者|负责人|创建人|催办人|author|requester|applicant|creator|submitter)$/iu
const dueFieldLabel = /^(?:(?:整改|处理|处置)?(?:截止|到期)(?:时间|日期)?|sla|deadline|due(?:[_\s-]*(?:at|date|time))?)$/iu
const severityFieldLabel = /^(?:(?:严重|风险)?(?:等级|级别|程度)|severity|risk[_\s-]*level|level|priority)$/iu
const inlineDatePattern = /(\d{4})[-/](\d{2})[-/](\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?/u

function collectBlockContent(blocks: readonly Block[], textOut: string[], urlsOut: string[]): void {
  for (const block of blocks) {
    switch (block.type) {
      case 'text': {
        let line = ''
        for (const span of block.spans) {
          if (span.type === 'text') {
            line += span.text
          } else if (span.type === 'link') {
            line += span.label
            urlsOut.push(span.url)
          } else {
            line += span.label
          }
        }
        if (line) textOut.push(line)
        break
      }
      case 'card':
        textOut.push(block.title)
        collectBlockContent(block.body, textOut, urlsOut)
        for (const field of block.fields) textOut.push(`${field.label}: ${field.value}`)
        for (const link of block.links) {
          textOut.push(link.label)
          urlsOut.push(link.url)
        }
        break
      case 'image':
        if (block.alt) textOut.push(block.alt)
        break
      case 'file':
        textOut.push(block.name)
        break
      case 'quote':
      case 'system':
        textOut.push(block.text)
        break
    }
  }
}

function viewCards(change: Change): CardView[] {
  return cardBlocks(change).map(card => {
    const bodyLines: string[] = []
    const rawUrls: string[] = []
    for (const link of card.links) rawUrls.push(link.url)
    collectBlockContent(card.body, bodyLines, rawUrls)
    const bodyText = bodyLines.join('\n')
    const parts = [
      card.title,
      bodyText,
      ...card.fields.map(field => `${field.label}: ${field.value}`),
      ...card.links.map(link => link.label),
    ].filter(Boolean)
    return {
      card,
      title: card.title,
      bodyText,
      allText: parts.join('\n'),
      urls: [...new Set(rawUrls)],
    }
  })
}

function createIdCollector(validate: (value: string) => boolean, normalize?: (value: string) => string): IdCollector {
  let failed = false
  let found: string | null = null
  return {
    add(raw: string) {
      const trimmed = raw.trim()
      if (!trimmed || !validate(trimmed)) {
        failed = true
        return
      }
      const value = normalize ? normalize(trimmed) : trimmed
      if (found === null) found = value
      else if (found !== value) failed = true
    },
    fail() {
      failed = true
    },
    result() {
      return failed ? null : found
    },
  }
}

function safeKey(build: () => Ref): Ref | null {
  try {
    return build()
  } catch {
    return null
  }
}

function parseSafeUrl(raw: string): URL | null {
  if (unsafeUrlChars.test(raw)) return null
  try {
    const url = new URL(raw)
    if (!url.hostname || url.username || url.password) return null
    return url
  } catch {
    return null
  }
}

function hasPathTraversal(raw: string): boolean {
  return /(?:^|\/)\.\.(?:\/|$)/u.test(raw) || /%2e%2e/iu.test(raw)
}

function isValidHttpsOrigin(origin: string): boolean {
  const url = parseSafeUrl(origin)
  return url !== null && url.protocol === 'https:' && url.origin === origin
}

function readQueryId(
  url: URL,
  names: readonly string[],
  validate: (value: string) => boolean,
  normalize?: (value: string) => string,
): QueryLookup {
  const collector = createIdCollector(validate, normalize)
  let sawAny = false
  for (const name of names) {
    for (const value of url.searchParams.getAll(name)) {
      sawAny = true
      collector.add(value)
    }
  }
  if (!sawAny) return { kind: 'absent' }
  const value = collector.result()
  return value === null ? { kind: 'invalid' } : { kind: 'found', value }
}

function applyQueryOrPathId(
  collector: IdCollector,
  url: URL,
  paramNames: readonly string[],
  pathPattern: RegExp,
  validate: (value: string) => boolean,
  normalize?: (value: string) => string,
): void {
  const query = readQueryId(url, paramNames, validate, normalize)
  if (query.kind === 'invalid') {
    collector.fail()
    return
  }
  if (query.kind === 'found') {
    collector.add(query.value)
    return
  }
  const match = pathPattern.exec(url.pathname)
  const rawSegment = match?.[1]
  if (!rawSegment) return
  let segment: string
  try {
    segment = decodeURIComponent(rawSegment)
  } catch {
    collector.fail()
    return
  }
  if (routeWords.has(segment.toLowerCase())) return
  collector.add(segment)
}

function statusFieldValues(view: CardView): string[] {
  return view.card.fields
    .filter(field => statusFieldLabel.test(field.label.trim()))
    .map(field => field.value.trim())
    .filter(Boolean)
}

function unscannedText(view: CardView, consumedFieldLabel: RegExp): string {
  const extras = view.card.fields
    .filter(field => !consumedFieldLabel.test(field.label.trim()))
    .map(field => field.value)
  return [view.title, view.bodyText, ...extras].filter(Boolean).join('\n')
}

function parseCounterparty(views: readonly CardView[]): string | undefined {
  for (const view of views) {
    for (const field of view.card.fields) {
      if (!counterpartyFieldLabel.test(field.label.trim())) continue
      const value = field.value.trim()
      if (value) return value
    }
  }
  return undefined
}

function parseIsoInstant(raw: string): string | undefined {
  const match = inlineDatePattern.exec(raw.trim())
  if (!match) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] ? Number(match[6]) : 0
  const millisecond = match[7] ? Number(match[7].padEnd(3, '0')) : 0
  const tz = match[8]
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return undefined
  }
  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute, second, millisecond)
  const check = new Date(localAsUtc)
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
  ) {
    return undefined
  }
  let offsetMinutes = 8 * 60
  if (tz === 'Z') {
    offsetMinutes = 0
  } else if (tz) {
    const sign = tz.startsWith('-') ? -1 : 1
    const digits = tz.slice(1).replace(':', '')
    const offHours = Number(digits.slice(0, 2))
    const offMinutes = Number(digits.slice(2, 4))
    if (offHours > 23 || offMinutes > 59) return undefined
    offsetMinutes = sign * (offHours * 60 + offMinutes)
  }
  const instant = new Date(localAsUtc - offsetMinutes * 60_000)
  return Number.isNaN(instant.getTime()) ? undefined : instant.toISOString()
}

function parseDueAt(views: readonly CardView[]): string | undefined {
  for (const view of views) {
    for (const field of view.card.fields) {
      if (!dueFieldLabel.test(field.label.trim())) continue
      const parsed = parseIsoInstant(field.value)
      if (parsed) return parsed
    }
    const inline = /(?:整改|处理|处置)?(?:截止|到期)(?:时间|日期)?[\s:=：]+([^\n,，。;；]+)/u.exec(view.bodyText)
    if (inline?.[1]) {
      const parsed = parseIsoInstant(inline[1])
      if (parsed) return parsed
    }
  }
  return undefined
}

function mapSeverityToken(raw: string, strictField: boolean): SeverityHint | undefined {
  const value = raw.trim()
  if (!value) return undefined
  if (strictField) {
    if (/(?:极高危?|超危|严重|紧急|致命|\bcritical\b|\bp0\b|\bs0\b)/iu.test(value)) return 'critical'
    if (/^(?:高)$/u.test(value) || /(?:高危|高风险|\bhigh\b|\bp1\b|\bs1\b)/iu.test(value)) return 'high'
    if (/^(?:中等?)$/u.test(value) || /(?:中危|中风险|\bmedium\b|\bmoderate\b|\bp2\b|\bs2\b)/iu.test(value)) return 'medium'
    if (/^(?:低)$/u.test(value) || /(?:低危|低风险|\blow\b|\binfo\b|\bp3\b|\bs3\b)/iu.test(value)) return 'low'
    return undefined
  }
  if (/(?:极高危|超危|严重风险|【严重】|\[CRITICAL\]|【P0】|\[P0\])/iu.test(value)) return 'critical'
  if (/(?:高危|高风险|【高】|\[HIGH\]|【P1】|\[P1\])/iu.test(value)) return 'high'
  if (/(?:中危|中风险|【中】|\[MEDIUM\])/iu.test(value)) return 'medium'
  if (/(?:低危|低风险|【低】|\[LOW\])/iu.test(value)) return 'low'
  return undefined
}

function parseSeverity(views: readonly CardView[]): SeverityHint | undefined {
  for (const view of views) {
    for (const field of view.card.fields) {
      if (!severityFieldLabel.test(field.label.trim())) continue
      const mapped = mapSeverityToken(field.value, true)
      if (mapped) return mapped
    }
    const labeled = /(?:(?:严重|风险)(?:等级|级别|程度)|\bseverity\b)[\s:=：]+([^\s,，。;；\n]+)/iu.exec(view.bodyText)
    if (labeled?.[1]) {
      const mapped = mapSeverityToken(labeled[1], true)
      if (mapped) return mapped
    }
    const fromTitle = mapSeverityToken(view.title, false)
    if (fromTitle) return fromTitle
  }
  return undefined
}

function cleanRepo(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.includes('..')) return trimmed
  return trimmed.replace(/\.git$/iu, '').replace(/\.$/u, '')
}

function isValidRepo(value: string): boolean {
  return repoPattern.test(value) && !value.includes('..')
}

function isCodebaseHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'code.byted.org' || lower === 'code-tx.byted.org'
}

function isBpmUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  return host === 'bpm.bytedance.net'
    || (host === 'bits.bytedance.net' && /^\/permission_ticket(?:\/|$)/iu.test(url.pathname))
}

function hasBpmContext(views: readonly CardView[], author: Participant): boolean {
  if (/\bbpm\b|流程中心|权限审批|\buams\b/iu.test(author.displayName)) return true
  for (const view of views) {
    if (/\bbpm\b/iu.test(view.allText)) return true
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (url && isBpmUrl(url)) return true
    }
  }
  return false
}

const bpmResultPattern = /(?:已通过|审批通过|已同意|已拒绝|已驳回|审批拒绝|审批驳回|已撤回|已撤销|已完成|已终止|已关闭|审批结果|流程结束)/u
const bpmTodoPattern = /(?:待办|待审批|待处理|待你审批|待您审批|催办|审批提醒|超时提醒|请审批|请处理|等待审批|\bpending\b)/iu
const bpmIdFieldLabel = /^(?:bpm\s*)?(?:单号|工单号|流程单号|流程编号|申请单号|编号|ticket[_\s-]*id|record[_\s-]*id)$/iu

function isBpmResult(views: readonly CardView[]): boolean {
  return views.some(view =>
    bpmResultPattern.test(view.title)
    || statusFieldValues(view).some(value => bpmResultPattern.test(value))
    || (!bpmTodoPattern.test(view.title) && bpmResultPattern.test(view.bodyText)),
  )
}

function isBpmTodo(views: readonly CardView[]): boolean {
  return !isBpmResult(views) && views.some(view =>
    bpmTodoPattern.test(view.title)
    || statusFieldValues(view).some(value => bpmTodoPattern.test(value))
    || bpmTodoPattern.test(view.bodyText),
  )
}

function extractBpmTicketId(views: readonly CardView[]): string | null {
  const isPositive = (value: string) => positiveIdPattern.test(value)
  const collector = createIdCollector(isPositive)
  for (const view of views) {
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (!url || !isBpmUrl(url)) continue
      if (url.protocol !== 'https:') {
        collector.fail()
        continue
      }
      applyQueryOrPathId(
        collector,
        url,
        ['ticket_id', 'ticketId', 'record_id', 'recordId', 'id'],
        /^\/(?:record|ticket|detail|process|permission_ticket)\/([^/?#]+)/iu,
        isPositive,
      )
    }
    for (const field of view.card.fields) {
      if (bpmIdFieldLabel.test(field.label.trim())) collector.add(field.value)
    }
    const text = unscannedText(view, bpmIdFieldLabel)
    for (const match of text.matchAll(/(?:\bBPM\s*(?:ticket|单号|单|工单)|(?:BPM|流程|审批)\s*单号)(?:[\s:#：=`]+([^\s,，。;；)）】\]"'`]+)|(\d+)(?=$|[\s,，。;；)）】\]"'`]))/giu)) {
      const candidate = match[1] ?? match[2]
      if (candidate) collector.add(candidate)
    }
    for (const match of text.matchAll(/\bBPM\s+(\d{5,})(?=$|[\s,，。;；)）】\]"'`])/giu)) {
      if (match[1]) collector.add(match[1])
    }
  }
  return collector.result()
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
    || host.endsWith('.bytedance.net')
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

function isValidApprovalCode(value: string): boolean {
  return approvalCode.safeParse(value).success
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

function isAlertRecovered(views: readonly CardView[], author: Participant): boolean {
  const hasAlertContext = /告警|监控|报警|\balert\b|\bmonitor(?:ing)?\b|\bargos\b|\bslardar\b|\bbytebrain\b|\bprometheus\b|\bgrafana\b/iu
    .test(author.displayName)
    || views.some(view => /(?:告警|监控|报警|巡检|\balert\b|\bmonitor(?:ing)?\b|\bargos\b|\bslardar\b|\bbytebrain\b|\bincident\b)/iu.test(view.allText))
  if (!hasAlertContext) return false
  const stillFiring = /(?:未恢复|尚未恢复|仍未恢复|待恢复|\bfiring\b|\btriggered\b)/iu
  const recovered = /(?:已恢复|告警恢复|恢复通知|自动恢复|解除告警|\bRESOLVED\b|\bRECOVERED\b|\[OK\]|【OK】|【恢复】|\[恢复\]|状态\s*[:：]\s*(?:OK|正常|恢复|已恢复)|\bstatus\s*[:=]\s*(?:ok|resolved|recovered)\b)/iu
  const recoveredStatus = /^(?:OK|正常|恢复|已恢复|RESOLVED|RECOVERED)$/iu
  return views.some(view => {
    const statuses = statusFieldValues(view)
    if (stillFiring.test(view.title) || statuses.some(value => stillFiring.test(value))) return false
    return recovered.test(view.title)
      || statuses.some(value => recoveredStatus.test(value))
      || recovered.test(view.bodyText)
  })
}

function isSecurityFdeUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  return host === 'fde.bytedance.net'
    || host === 'orbit.bytedance.net'
    || host.includes('security-fde')
    || /\/(?:security-)?fde(?:\/|$)/iu.test(url.pathname)
}

function hasSecurityFdeContext(views: readonly CardView[], author: Participant): boolean {
  if (/security[-_\s]*fde|\bfde\b.*安全|安全.*\bfde\b|交付安全|\borbit\b/iu.test(author.displayName)) return true
  for (const view of views) {
    if (/\bsecurity[-_\s]*fde\b|\bfde\b.{0,12}(?:风险|交付|risk)|交付风险/iu.test(view.allText)) return true
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (url && isSecurityFdeUrl(url)) return true
    }
  }
  return false
}

const fdeFieldLabel = /^(?:(?:fde\s*)?风险\s*(?:id|编号)|risk[_\s-]*id)$/iu

function extractFdeRiskId(views: readonly CardView[]): string | null {
  const isFdeId = (value: string) => fdeRiskIdPattern.test(value)
  const lower = (value: string) => value.toLowerCase()
  const collector = createIdCollector(isFdeId, lower)
  for (const view of views) {
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (!url || !isSecurityFdeUrl(url)) continue
      if (url.protocol !== 'https:') {
        collector.fail()
        continue
      }
      applyQueryOrPathId(
        collector,
        url,
        ['risk_id', 'riskId', 'id'],
        /\/(?:risk|risks|delivery|detail)\/([^/?#]+)/iu,
        isFdeId,
        lower,
      )
    }
    for (const field of view.card.fields) {
      if (fdeFieldLabel.test(field.label.trim())) collector.add(field.value)
    }
    const text = unscannedText(view, fdeFieldLabel)
    for (const match of text.matchAll(/(?:\b(?:my-)?risk[_\s-]*id|风险\s*(?:id|编号))[\s:=：#`"]+([^\s,，。;；)）】\]"'`]+)/giu)) {
      if (match[1]) collector.add(match[1])
    }
    for (const match of text.matchAll(/(?:\b(?:my-)?risk|风险)[\s:=：#`"]+([a-f\d]{24})(?=$|[\s,，。;；)）】\]"'`])/giu)) {
      if (match[1]) collector.add(match[1])
    }
  }
  return collector.result()
}

function isBytesocUrl(url: URL): boolean {
  if (isSecurityFdeUrl(url)) return false
  const host = url.hostname.toLowerCase()
  return host.includes('bytesoc') || host === 'soc.bytedance.net' || host === 'security.bytedance.net'
}

function hasBytesocContext(views: readonly CardView[], author: Participant): boolean {
  if (/\bbytesoc\b|\bsoc\b|安全中心|安全运营|安全应急/iu.test(author.displayName)) return true
  for (const view of views) {
    if (/\bbytesoc\b|安全中心|敏感凭[证据]|凭[证据](?:泄露|暴露|已暴露)|密钥泄露|AK\/?SK\s*泄露/iu.test(view.allText)) return true
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (url && isBytesocUrl(url)) return true
    }
  }
  return false
}

const bytesocFieldLabel = /^(?:(?:风险|事件|告警|工单|漏洞)\s*(?:id|编号|单号)|(?:bytesoc|risk|event|alert|incident)[_\s-]*(?:id|code))$/iu
const bytesocRiskCue = /(?:风险|告警|预警|泄露|暴露|凭[证据]|密钥|安全事件|漏洞|违规|处置|整改|\brisk\b|\bincident\b|\bleak\b|\bcredential\b)/iu
const bytesocClosedCue = /^(?:已关闭|已处置完成|已解决|已忽略|误报|closed|resolved)$/iu
const bytesocCompletedTitleCue = /(?:风险(?:处理)?完成|风险完成通知|已处置完成)/u

function extractBytesocRiskId(views: readonly CardView[]): string | null {
  const isBytesocId = (value: string) => bytesocRiskIdPattern.test(value)
  const collector = createIdCollector(isBytesocId)
  for (const view of views) {
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (!url || !isBytesocUrl(url)) continue
      if (url.protocol !== 'https:') {
        collector.fail()
        continue
      }
      applyQueryOrPathId(
        collector,
        url,
        ['risk_id', 'riskId', 'event_id', 'eventId', 'alert_id', 'alertId', 'id'],
        /\/(?:my-risk|risk|risks|event|events|alert|alerts|incident|incidents|ticket|detail)\/([^/?#]+)/iu,
        isBytesocId,
      )
    }
    for (const field of view.card.fields) {
      if (bytesocFieldLabel.test(field.label.trim())) collector.add(field.value)
    }
    const text = unscannedText(view, bytesocFieldLabel)
    for (const match of text.matchAll(/(?:\b(?:bytesoc|risk|event|alert)[_\s-]*(?:id|code)|(?:风险|事件|告警)\s*(?:id|编号))[\s:=：#`"]+([^\s,，。;；)）】\]"'`]+)/giu)) {
      if (match[1]) collector.add(match[1])
    }
  }
  return collector.result()
}

function isOncallUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  // Ignore generic support-dialog footer buttons embedded in non-Oncall platform cards (e.g. DevFlow / Meego).
  if (/^\/chats\/user\/dialog\/?$/iu.test(url.pathname)) return false
  return host === 'oncall.bytedance.net'
    || host.endsWith('.oncall.bytedance.net')
    || /\/oncall\/(?:lark\/)?flow(?:\/|$)/iu.test(url.pathname)
}

function hasOncallContext(views: readonly CardView[], author: Participant): boolean {
  if (/byteoncall|\boncall\b|值班/iu.test(author.displayName)) return true
  for (const view of views) {
    if (/\bbyteoncall\b|\boncall\b\s*(?:工单|单|flow|提醒|待处理|值班)|值班工单/iu.test(view.allText)) return true
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (url && isOncallUrl(url)) return true
    }
  }
  return false
}

const oncallFieldLabel = /^(?:(?:flow|工单|oncall|会话)\s*(?:id|编号|号|单号)|flow[_\s-]*id)$/iu

function extractOncallFlowId(views: readonly CardView[]): string | null {
  const isPositive = (value: string) => positiveIdPattern.test(value)
  const collector = createIdCollector(isPositive)
  for (const view of views) {
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (!url || !isOncallUrl(url)) continue
      if (url.protocol !== 'https:') {
        collector.fail()
        continue
      }
      applyQueryOrPathId(
        collector,
        url,
        ['id', 'flow_id', 'flowId'],
        /\/(?:oncall\/(?:lark\/)?)?(?:flow|ticket|detail)\/([^/?#]+)/iu,
        isPositive,
      )
    }
    for (const field of view.card.fields) {
      if (oncallFieldLabel.test(field.label.trim())) collector.add(field.value)
    }
    const text = unscannedText(view, oncallFieldLabel)
    for (const match of text.matchAll(/(?:\bflow[_\s-]*id|(?:oncall|工单)\s*(?:id|编号|号|单号))[\s:=：#`"]+([^\s,，。;；)）】\]"'`]+)/giu)) {
      if (match[1]) collector.add(match[1])
    }
    for (const match of text.matchAll(/\bflow[\s:=：#`"]+(\d+)(?=$|[\s,，。;；)）】\]"'`])/giu)) {
      if (match[1]) collector.add(match[1])
    }
  }
  return collector.result()
}

function matchingArgusBindings(change: Change, context: RecognizerContext): ArgusBinding[] | null {
  if (context.argusBindings === undefined) return null
  return context.argusBindings.filter(binding =>
    binding.stream === change.stream
    && binding.author === change.author
    && isValidHttpsOrigin(binding.origin),
  )
}

function isArgusTitleOnly(change: Change): boolean {
  const blocks = change.content?.blocks
  if (blocks?.length !== 1) return false
  const block = blocks[0]
  return block?.type === 'card'
    && block.title === argusCardTitle
    && block.body.length === 0
    && block.fields.length === 0
    && block.links.length === 0
}

function extractArgusMr(views: readonly CardView[], bindings: readonly ArgusBinding[] | null): Ref | null {
  const targets: Array<{ origin: string, host: string, repositories: readonly string[] | undefined }> = bindings
    ? bindings.map(binding => ({ origin: binding.origin, host: new URL(binding.origin).host, repositories: binding.repositories }))
    : defaultArgusOrigins.map(origin => ({ origin, host: new URL(origin).host, repositories: undefined }))
  const targetHosts = new Set(targets.map(target => target.host))
  let found: Ref | null = null
  for (const view of views) {
    if (view.title !== argusCardTitle) continue
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (!url) {
        if (raw.includes('merge_requests')) return null
        continue
      }
      if (!targetHosts.has(url.host) || !raw.includes('merge_requests')) continue
      if (url.protocol !== 'https:' || url.href !== raw || url.search !== '' || url.hash !== '') return null
      const match = mrStrictPath.exec(url.pathname)
      const repo = match?.[1]
      const iid = match?.[2]
      if (!repo || !iid || !isValidRepo(repo) || !Number.isSafeInteger(Number(iid))) return null
      const allowed = targets.some(target =>
        target.origin === url.origin
        && (target.repositories === undefined || target.repositories.includes(repo)),
      )
      if (!allowed) return null
      const key = safeKey(() => codebaseMrKey(repo, iid))
      if (!key) return null
      if (found !== null && found !== key) return null
      found = key
    }
  }
  return found
}

const mrRepoFieldLabel = /^(?:仓库(?:路径|名称|名)?|代码库|repo(?:sitory)?(?:[_\s-]*(?:path|name))?)$/iu
const mrIidFieldLabel = /^(?:mr(?:\s*(?:id|iid|编号|号))?|合并请求(?:编号|号))$/iu
const mrTerminalPattern = /(?:已合入|已合并|合并成功|合入成功|已关闭|已废弃|已取消|\bmerged\b|\bclosed\b)/iu
const mrActiveTitlePattern = /(?:待评审|待合入|待合并|评审请求|请求评审|请评审|review\s*request)/iu

function hasCodebaseMrContext(views: readonly CardView[], author: Participant): boolean {
  if (views.some(view => view.title === argusCardTitle)) return false
  for (const view of views) {
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (url && isCodebaseHost(url.hostname) && raw.includes('merge_requests')) return true
    }
    if (/(?:\bmerge\s*request\b|合并请求|代码评审|评审请求|\bMR\b)/u.test(view.allText)) {
      if (/\bcodebase\b|代码库|代码评审|\bgitlab\b/iu.test(author.displayName)) return true
      if (/(?:\bcodebase\b|\bmerge\s*request\b|合并请求|评审|review|合入|合并|\bmerged\b|\bclosed\b|关闭)/iu.test(view.allText)) {
        return true
      }
    }
  }
  return false
}

function extractCodebaseMr(views: readonly CardView[]): { key: Ref, lifecycleHint: LifecycleHint } | null {
  const collector = createIdCollector(() => true)
  for (const view of views) {
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (!url) {
        if (/code(?:-tx)?\.byted\.org/iu.test(raw) && raw.includes('merge_requests')) collector.fail()
        continue
      }
      if (!isCodebaseHost(url.hostname) || !raw.includes('merge_requests')) continue
      if (url.protocol !== 'https:' || hasPathTraversal(raw)) {
        collector.fail()
        continue
      }
      const match = mrLoosePath.exec(url.pathname)
      const repo = match?.[1] ? cleanRepo(match[1]) : undefined
      const iid = match?.[2]
      if (!repo || !iid || !isValidRepo(repo) || !positiveIdPattern.test(iid)) {
        collector.fail()
        continue
      }
      const key = safeKey(() => codebaseMrKey(repo, iid))
      if (!key) {
        collector.fail()
        continue
      }
      collector.add(key)
    }

    const repos = createIdCollector(isValidRepo, cleanRepo)
    const iids = createIdCollector(value => positiveIdPattern.test(value), value => value.replace(/^[#!]+/u, ''))
    let sawRepoField = false
    let sawIidField = false
    for (const field of view.card.fields) {
      const label = field.label.trim()
      if (mrRepoFieldLabel.test(label)) {
        sawRepoField = true
        repos.add(extractRepoFromFieldValue(field.value))
      } else if (mrIidFieldLabel.test(label)) {
        sawIidField = true
        iids.add(field.value.trim().replace(/^[#!]+/u, ''))
      }
    }
    if (sawRepoField && sawIidField) {
      const repo = repos.result()
      const iid = iids.result()
      if (!repo || !iid) {
        collector.fail()
      } else {
        const key = safeKey(() => codebaseMrKey(repo, iid))
        if (key) collector.add(key)
        else collector.fail()
      }
    } else if (sawIidField && iids.result() === null) {
      collector.fail()
    }

    const text = unscannedText(view, /^(?:mr(?:\s*(?:id|iid|编号|号))?|合并请求(?:编号|号))$/iu)
    for (const match of text.matchAll(mrShorthand)) {
      const repo = match[1] ? cleanRepo(match[1]) : ''
      const iid = match[2] ?? match[3] ?? ''
      if (!isValidRepo(repo) || !positiveIdPattern.test(iid)) {
        collector.fail()
        continue
      }
      const key = safeKey(() => codebaseMrKey(repo, iid))
      if (key) collector.add(key)
      else collector.fail()
    }
  }
  const key = collector.result() as Ref | null
  if (!key) return null
  const terminal = views.some(view =>
    mrTerminalPattern.test(view.title)
    || statusFieldValues(view).some(value => mrTerminalPattern.test(value))
    || (!mrActiveTitlePattern.test(view.title) && mrTerminalPattern.test(view.bodyText)),
  )
  return { key, lifecycleHint: terminal ? 'terminal' : 'active' }
}

function extractRepoFromFieldValue(raw: string): string {
  const trimmed = raw.trim()
  const url = parseSafeUrl(trimmed)
  if (url && isCodebaseHost(url.hostname)) {
    const seg = url.pathname.replace(/^\/+|\/+$/u, '')
    return cleanRepo(seg)
  }
  return cleanRepo(trimmed)
}

function isScmUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  return host === 'scm.bytedance.net'
    || host.endsWith('.scm.bytedance.net')
    || /\/scm\/(?:repo|build|version)/iu.test(url.pathname)
}

const scmBuildStatusCue = /(?:(?:构建|编译|打包)(?:失败|成功|完成|通过|中止|取消|异常|进行中|运行中|中|提醒|通知)|\bbuild\s+(?:failed|succeeded|passed|running|in\s+progress|canceled|cancelled|finished)\b)/iu
const scmRunningCue = /(?:构建中|编译中|打包中|运行中|进行中|排队中|\brunning\b|\bin[_\s-]?progress\b|\bbuilding\b|\bqueued\b)/iu
const scmRepoFieldLabel = /^(?:scm\s*)?(?:仓库(?:路径|名称|名)?|代码库|repo(?:sitory)?(?:[_\s-]*(?:path|name))?)$/iu
const scmVersionFieldLabel = /^(?:(?:构建|产物)?版本(?:号)?|version|build[_\s-]*version|tag)$/iu

function hasScmBuildContext(views: readonly CardView[], author: Participant): boolean {
  const scmAuthor = /\bscm\b|构建平台|发布构建/iu.test(author.displayName)
  for (const view of views) {
    if (scmBuildStatusCue.test(view.allText)) return true
    if (/\bscm\b.{0,12}(?:构建|编译|打包|版本|\bbuild\b)/iu.test(view.allText)) return true
    if (scmAuthor && /(?:构建|编译|打包|版本|\bbuild\b|\bversion\b)/iu.test(view.allText)) return true
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (url && isScmUrl(url)) return true
    }
  }
  return false
}

function extractScmBuild(views: readonly CardView[]): { key: Ref, repo: string, lifecycleHint: LifecycleHint } | null {
  const repos = createIdCollector(isValidRepo, cleanRepo)
  const versions = createIdCollector(value => scmVersionPattern.test(value))
  for (const view of views) {
    for (const raw of view.urls) {
      const url = parseSafeUrl(raw)
      if (!url) continue
      if (isScmUrl(url)) {
        if (url.protocol !== 'https:' || hasPathTraversal(raw)) {
          repos.fail()
          continue
        }
        const qRepo = readQueryId(url, ['repo', 'repository', 'repo_path', 'repoPath'], isValidRepo, cleanRepo)
        if (qRepo.kind === 'invalid') repos.fail()
        else if (qRepo.kind === 'found') repos.add(qRepo.value)

        const qVer = readQueryId(url, ['version', 'build_version', 'buildVersion'], value => scmVersionPattern.test(value))
        if (qVer.kind === 'invalid') versions.fail()
        else if (qVer.kind === 'found') versions.add(qVer.value)

        const pathMatch = scmRepoVersionPath.exec(url.pathname)
        if (pathMatch?.[1] && pathMatch[2]) {
          repos.add(pathMatch[1])
          try {
            versions.add(decodeURIComponent(pathMatch[2]))
          } catch {
            versions.fail()
          }
        }
      } else if (isCodebaseHost(url.hostname) && url.protocol === 'https:' && !hasPathTraversal(raw) && !raw.includes('merge_requests')) {
        const match = scmCodebaseRepoPath.exec(url.pathname)
        if (match?.[1]) repos.add(match[1])
      }
    }

    for (const field of view.card.fields) {
      const label = field.label.trim()
      if (scmRepoFieldLabel.test(label)) {
        const trimmed = field.value.trim()
        const at = trimmed.lastIndexOf('@')
        if (at > 0 && trimmed.slice(0, at).includes('/') && !trimmed.includes('://')) {
          repos.add(trimmed.slice(0, at))
          versions.add(trimmed.slice(at + 1))
        } else {
          repos.add(extractRepoFromFieldValue(trimmed))
        }
      } else if (scmVersionFieldLabel.test(label)) {
        versions.add(field.value)
      }
    }

    const text = unscannedText(view, /^(?:(?:scm\s*)?(?:仓库(?:路径|名称|名)?|代码库|repo(?:sitory)?(?:[_\s-]*(?:path|name))?)|(?:构建|产物)?版本(?:号)?|version|build[_\s-]*version|tag)$/iu)
    for (const match of text.matchAll(scmInlineAt)) {
      if (match[1] && match[2]) {
        repos.add(match[1])
        versions.add(match[2])
      }
    }
    for (const match of text.matchAll(scmLabeledRepo)) {
      if (match[1]) repos.add(match[1])
    }
    for (const match of text.matchAll(scmRepoSpaceVersion)) {
      if (match[1] && match[2]) {
        repos.add(match[1])
        versions.add(match[2])
      }
    }
    for (const match of text.matchAll(/(?:(?:构建|产物)?版本(?:号)?|\bbuild[_\s-]*version\b|\bversion\b)[\s:=：#`"]+([^\s,，。;；)）】\]"'`]+)/giu)) {
      if (match[1]) versions.add(match[1])
    }
  }
  const repo = repos.result()
  const version = versions.result()
  if (!repo || !version) return null
  const key = safeKey(() => scmVersionKey(repo, version))
  if (!key) return null
  const running = views.some(view =>
    scmRunningCue.test(view.title)
    || statusFieldValues(view).some(value => scmRunningCue.test(value)),
  )
  return { key, repo, lifecycleHint: running ? 'active' : 'terminal' }
}

const expressPickupCue = /(?:取件码|提货码|取货码|开柜码|丰巢|菜鸟驿站|妈妈驿站|兔喜|快递驿站|快递柜|快递.{0,8}待取|包裹.{0,8}(?:已到|到达|代收|待取|存入)|pickup\s*code)/iu
const expressCompletedCue = /(?:已签收|已取件|已取走|已退回|已退件|已失效)/u
const expressCodeFieldLabel = /^(?:取件码|提货码|取货码|取件凭证|开柜码|包裹位置|货架号|pickup[_\s-]*code)$/iu
const expressLocationFieldLabel = /^(?:取件(?:地址|地点|位置)|驿站(?:名称|地址)?|快递柜|存放(?:地点|地址|位置)|地址|地点|位置|location|address|station)$/iu
const expressCodePattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{1,23}[A-Za-z0-9])?$/u

function fullChangeText(change: Change, views: readonly CardView[]): string {
  if (views.length > 0) return views.map(view => view.allText).join('\n')
  return change.content ? plainText(change.content) : ''
}

function extractExpressPickup(change: Change, views: readonly CardView[]): { pickupCode: string, location: string } | null {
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

function withOptional<T extends SignalDraft>(draft: T, extras: Partial<Pick<SignalDraft, 'dueAt' | 'severity' | 'counterparty'>>): SignalDraft {
  const out: SignalDraft = { ...draft }
  if (extras.dueAt !== undefined) out.dueAt = extras.dueAt
  if (extras.severity !== undefined) out.severity = extras.severity
  if (extras.counterparty !== undefined) out.counterparty = extras.counterparty
  return out
}

export const builtinRecognizers: readonly Recognizer[] = Object.freeze([
  {
    id: 'argus.autofix-mr-card@1',
    match(change, _author, context) {
      const views = viewCards(change)
      if (!views.some(view => view.title === argusCardTitle)) return false
      const bindings = matchingArgusBindings(change, context)
      return bindings === null || bindings.length > 0
    },
    extract(change, context) {
      const views = viewCards(change)
      if (!views.some(view => view.title === argusCardTitle)) return []
      const bindings = matchingArgusBindings(change, context)
      if (bindings !== null && bindings.length === 0) return []
      if (isArgusTitleOnly(change)) {
        return [{ kind: 'notification', category: 'mr', wakeDiscovery: true }]
      }
      const entityKey = extractArgusMr(views, bindings)
      if (!entityKey) return []
      return [{ kind: 'notification', category: 'mr', entityKey, lifecycleHint: 'active' }]
    },
  },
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
    id: 'bpm.result-card@1',
    match(change, author) {
      const views = viewCards(change)
      return views.length > 0 && hasBpmContext(views, author) && isBpmResult(views)
    },
    extract(change) {
      const views = viewCards(change)
      const id = extractBpmTicketId(views)
      if (!id) return []
      const entityKey = safeKey(() => bpmTicketKey(id))
      if (!entityKey) return []
      return [withOptional(
        { kind: 'notification', category: 'approval', entityKey, lifecycleHint: 'terminal' },
        { counterparty: parseCounterparty(views) },
      )]
    },
  },
  {
    id: 'bpm.todo-card@1',
    match(change, author) {
      const views = viewCards(change)
      return views.length > 0 && hasBpmContext(views, author) && isBpmTodo(views)
    },
    extract(change) {
      const views = viewCards(change)
      const id = extractBpmTicketId(views)
      if (!id) return []
      const entityKey = safeKey(() => bpmTicketKey(id))
      if (!entityKey) return []
      return [withOptional(
        { kind: 'notification', category: 'approval', entityKey, lifecycleHint: 'active' },
        { counterparty: parseCounterparty(views) },
      )]
    },
  },
  {
    id: 'lark-approval.card@1',
    match(change, author) {
      const views = viewCards(change)
      if (views.length === 0 || hasBpmContext(views, author) || !hasLarkApprovalContext(views, author)) {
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
    id: 'security-fde.risk-card@1',
    match(change, author) {
      const views = viewCards(change)
      return views.length > 0
        && !isAlertRecovered(views, author)
        && hasSecurityFdeContext(views, author)
        && views.some(view => /(?:风险|整改|处置|交付|漏洞|\brisk\b)/iu.test(view.allText))
    },
    extract(change) {
      const views = viewCards(change)
      const id = extractFdeRiskId(views)
      if (!id) return []
      const entityKey = safeKey(() => securityFdeRiskKey(id))
      if (!entityKey) return []
      return [withOptional(
        { kind: 'notification', category: 'security', entityKey, lifecycleHint: 'active' },
        { severity: parseSeverity(views) },
      )]
    },
  },
  {
    id: 'bytesoc.risk-card@1',
    match(change, author) {
      const views = viewCards(change)
      if (views.length === 0 || isAlertRecovered(views, author) || hasSecurityFdeContext(views, author)) {
        return false
      }
      if (!hasBytesocContext(views, author)) return false
      if (views.some(view => statusFieldValues(view).some(value => bytesocClosedCue.test(value)))) return false
      return views.some(view => bytesocRiskCue.test(view.allText))
    },
    extract(change) {
      const views = viewCards(change)
      const id = extractBytesocRiskId(views)
      if (!id) return []
      const entityKey = safeKey(() => bytesocRiskKey(id))
      if (!entityKey) return []
      const isCompleted = views.some(view =>
        bytesocCompletedTitleCue.test(view.title) || bytesocCompletedTitleCue.test(view.bodyText),
      )
      return [withOptional(
        { kind: 'notification', category: 'security', entityKey, lifecycleHint: isCompleted ? 'terminal' : 'active' },
        { dueAt: parseDueAt(views), severity: parseSeverity(views) },
      )]
    },
  },
  {
    id: 'oncall.flow-card@1',
    match(change, author) {
      const views = viewCards(change)
      return views.length > 0 && !isAlertRecovered(views, author) && hasOncallContext(views, author)
    },
    extract(change) {
      const views = viewCards(change)
      const id = extractOncallFlowId(views)
      if (!id) return []
      const entityKey = safeKey(() => oncallFlowKey(id))
      if (!entityKey) return []
      return [withOptional(
        { kind: 'notification', category: 'oncall', entityKey, lifecycleHint: 'active' },
        { counterparty: parseCounterparty(views), severity: parseSeverity(views) },
      )]
    },
  },
  {
    id: 'codebase.mr-card@1',
    match(change, author) {
      const views = viewCards(change)
      return views.length > 0 && hasCodebaseMrContext(views, author)
    },
    extract(change) {
      const views = viewCards(change)
      if (views.some(view => view.title === argusCardTitle)) return []
      const extracted = extractCodebaseMr(views)
      if (!extracted) return []
      return [withOptional(
        { kind: 'notification', category: 'mr', entityKey: extracted.key, lifecycleHint: extracted.lifecycleHint },
        { counterparty: parseCounterparty(views) },
      )]
    },
  },
  {
    id: 'scm.build-card@1',
    match(change, author) {
      const views = viewCards(change)
      return views.length > 0 && !isAlertRecovered(views, author) && hasScmBuildContext(views, author)
    },
    extract(change) {
      const views = viewCards(change)
      const extracted = extractScmBuild(views)
      if (!extracted) return []
      return [{
        kind: 'notification',
        category: 'build',
        entityKey: extracted.key,
        lifecycleHint: extracted.lifecycleHint,
        watchRepo: extracted.repo,
      }]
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
