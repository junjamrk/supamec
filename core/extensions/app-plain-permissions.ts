import type { AppActionManifest, AppPermissionManifest, DirectoryAppManifest } from '../contracts/plan-to-nine.ts'
import type { AutonomyLevel } from '../policy/autonomy.ts'
import { isLiveMonetaryAction } from './app-action-helpers.ts'

/** One thing an app may do, in words the owner can decide on. */
export interface PlainPermission { zh: string, en: string }

const HOW: Record<AutonomyLevel, PlainPermission> = {
  observe: { zh: '目前不会执行', en: 'It is not carried out for now' },
  draft: { zh: '每次先问你', en: 'Asks you every time' },
  ask: { zh: '每次先问你', en: 'Asks you every time' },
  auto_undo: { zh: '直接执行，之后 1 分钟内可以撤回', en: 'Goes ahead; you can undo it for a minute' },
  silent_auto: { zh: '直接执行，不会问你', en: 'Goes ahead without asking' },
}

const number = (value: number) => value.toLocaleString('en-US')

function limits({ monetary: { currency = 'USD', maxAmountPerAction, maxDailyAmount } }: AppActionManifest): PlainPermission {
  const once = maxAmountPerAction, day = maxDailyAmount
  return {
    zh: `${once === undefined ? '' : `，单笔最多 ${number(once)} ${currency}`}${day === undefined ? '' : `，每天最多 ${number(day)} ${currency}`}`,
    en: `${once === undefined ? '' : `, up to ${number(once)} ${currency} at a time`}${day === undefined ? '' : `, up to ${number(day)} ${currency} a day`}`,
  }
}

function describeAction(action: AppActionManifest): PlainPermission {
  const limit = limits(action)
  const line = (zh: string, en: string, how = HOW[action.defaultAutonomy], after: PlainPermission = { zh: '', en: '' }) => ({
    zh: `「${action.title}」${zh}。${how.zh}${after.zh}。`, en: `"${action.title}" ${en}. ${how.en}${after.en}.`,
  })
  // The host asks for money every time, and for other outside writes until the owner sets a level, whatever the app declares.
  if (isLiveMonetaryAction(action)) return line('会动用真钱', 'uses real money', HOW.ask, limit)
  if (action.monetary.tradingMode === 'paper_simulation' || action.kind === 'financial_order') {
    return line('只记在应用自己的模拟账本里，不动真钱', 'only changes the app\'s own simulated book, never real money', undefined, limit)
  }
  if (action.kind === 'outbound_send' || action.kind === 'external_write') {
    return line('会向外发送或修改内容', 'sends or changes something outside this Mac', HOW.ask)
  }
  if (action.kind === 'read') return { zh: `「${action.title}」只读取内容，不改动任何东西。`, en: `"${action.title}" only reads and changes nothing.` }
  return line('只改应用自己的数据', 'only changes the app\'s own data')
}

export function describePermissions(permissions: Partial<AppPermissionManifest>, manifest?: Pick<DirectoryAppManifest, 'actions' | 'alerts' | 'sources'>): PlainPermission[] {
  const { egressDomains = [], sourceIdsReadOnly = [], agent, notifications } = permissions
  const out: PlainPermission[] = []
  if (egressDomains.length) out.push({ zh: `可以联网访问：${egressDomains.join('、')}。`, en: `Can connect to: ${egressDomains.join(', ')}.` })
  else if (manifest) out.push({ zh: '不能联网。', en: 'Cannot connect to the internet.' })
  if (sourceIdsReadOnly.length) out.push({ zh: `可以读取你的来源（只读）：${sourceIdsReadOnly.join('、')}。`, en: `Can read these sources of yours: ${sourceIdsReadOnly.join(', ')}.` })
  if (agent?.enabled) {
    const { maxTokensPerHour: tokens, maxCostUsdPerDay: cost } = agent
    out.push({
      zh: `可以用你的智能体提问${tokens === undefined ? '' : `，每小时最多 ${number(tokens)} token`}${cost === undefined ? '' : `，每天最多 ${cost} 美元`}。`,
      en: `Can ask your agent questions${tokens === undefined ? '' : `, up to ${number(tokens)} tokens an hour`}${cost === undefined ? '' : `, up to $${cost} a day`}.`,
    })
  }
  if (notifications) {
    const events = (manifest?.alerts ?? []).map(alert => alert.title)
    out.push({
      zh: events.length ? `可以提醒你和幕僚：${events.join('、')}。` : '可以给你发提醒。',
      en: events.length ? `Can alert you and the chief: ${events.join(', ')}.` : 'Can send you notifications.',
    })
  }
  for (const { declaration } of manifest?.sources ?? []) {
    if (!declaration.pollIntervalMs) continue
    const seconds = Math.round(declaration.pollIntervalMs / 1000)
    const [zh, en] = seconds % 60 ? [` ${seconds} 秒`, `${seconds} seconds`] : [seconds === 60 ? '分钟' : ` ${seconds / 60} 分钟`, seconds === 60 ? 'minute' : `${seconds / 60} minutes`]
    out.push({ zh: `关掉之后也会每${zh}运行一次：${declaration.name}。`, en: `Runs every ${en} even when closed: ${declaration.name}.` })
  }
  for (const action of manifest?.actions ?? []) out.push(describeAction(action))
  if (manifest?.actions.length && !manifest.actions.some(isLiveMonetaryAction)) out.push({ zh: '不会动用真钱。', en: 'Never uses real money.' })
  return out
}

interface Field { title?: unknown, enum?: unknown, enumNames?: unknown }

/** What one request would do, field by field, under the names the app gives its fields. */
export function describeRequest(action: AppActionManifest, args: Readonly<Record<string, unknown>>, amount?: { currency: string, amount: number } | null): string[] {
  const fields = (action.inputJsonSchema.properties ?? {}) as Record<string, Field | undefined>
  const lines = Object.entries(args).map(([name, value]) => {
    const { title, enum: values, enumNames } = fields[name] ?? {}
    const named = Array.isArray(values) && Array.isArray(enumNames) ? enumNames[values.indexOf(value)] : undefined
    const text = named ?? (typeof value === 'number' ? number(value) : typeof value === 'string' ? value : JSON.stringify(value))
    return `${typeof title === 'string' ? title : name}：${String(text)}`
  })
  return [action.title, ...lines, ...(amount ? [`合计：${number(amount.amount)} ${amount.currency}`] : [])]
}
