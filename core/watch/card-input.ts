import { formatRef, parseRef, type Change } from '../domain.ts'
import type { Recorded } from '../storage/store.ts'
import type { CardWatchBinding } from './card-source.ts'
import type { Measure, SourceSnapshot, Watch } from './decide.ts'

// Unrelated links may coexist with the action. A malformed link for the same action makes the card ambiguous.
function linkedInstance(raw: string, binding: Extract<CardWatchBinding,{parameter:string}>): string | null | undefined {
  if (!raw.startsWith(binding.origin + binding.pathname + '?')) return undefined
  if (/[\u0000-\u0020\u007f\\]/u.test(raw)) return null
  let url: URL
  try { url = new URL(raw) } catch { return null }
  if (url.origin !== binding.origin || url.pathname !== binding.pathname || url.username || url.password) return null
  const values = url.searchParams.getAll(binding.parameter)
  if (!values.length) return undefined
  const id = values[0]
  return values.length === 1 && id && /^[A-Za-z0-9_-]{1,96}$/u.test(id) ? id : null
}

export const argusCardTitle = 'Argus 自动修复 MR 待合入提醒'

// Only a direct repository MR permalink identifies a record. Ticket links may coexist on this card.
function linkedMR(raw:string, binding:Extract<CardWatchBinding,{template:string}>):string | null | undefined {
  let url: URL
  try { url = new URL(raw) } catch { return undefined }
  if (url.origin !== binding.origin || !raw.includes('merge_requests')) return undefined
  const repository = binding.nativeIdPrefix.slice(0,-1)
  const prefix = binding.origin + '/' + repository + '/merge_requests/'
  if (!binding.nativeIdPrefix.endsWith('!') || !raw.startsWith(prefix) || url.href !== raw) return null
  const iid = raw.slice(prefix.length)
  return /^[1-9]\d{0,15}$/u.test(iid) && Number.isSafeInteger(Number(iid)) ? iid : null
}

function fromBoundBot(row:Change,binding:CardWatchBinding) {
  if (row.kind !== 'message.created' || row.isSelf || row.authorKind !== 'bot' ||
      row.author !== binding.author || row.stream !== binding.stream) return false
  const id=parseRef(row.id), stream=parseRef(binding.stream)
  return id.kind==='message' && formatRef(id)===row.id && id.platform===stream.platform && id.tenant===stream.tenant
}

// A server-confirmed title without a target can wake a scoped search. It cannot identify any MR.
export function isArgusSummary(row:Change,binding:CardWatchBinding) {
  if (!('template' in binding) || !fromBoundBot(row,binding)) return false
  const blocks=row.content?.blocks
  if (blocks?.length!==1) return false
  const block=blocks[0]
  return block?.type==='card' && block.title===argusCardTitle &&
    block.links.length===0 && block.body.length===0 && block.fields.length===0
}

export function recognizeCard(row: Change, binding: CardWatchBinding): string | null {
  if (!fromBoundBot(row,binding)) return null
  let found: string | null = null
  for (const block of row.content?.blocks ?? []) {
    if (block.type !== 'card') continue
    if ('template' in binding && block.title !== argusCardTitle) continue
    for (const link of block.links) {
      const value = 'template' in binding ? linkedMR(link.url,binding) : linkedInstance(link.url,binding)
      if (value === undefined) continue
      if (value === null || (found !== null && found !== value)) return null
      found = value
    }
  }
  return found
}

function isMeasure(value: unknown): value is Measure {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}

export function projectObservation(record: Recorded, watch: Watch, binding: Pick<CardWatchBinding,
  'capability'|'project'|'entityType'|'projectField'|'closedField'|'measures'>, now: number): SourceSnapshot | null {
  const fields = record.fields
  if (record.status !== 'ok' || record.source.capability !== binding.capability || watch.project !== binding.project ||
      record.entityKey !== watch.entity || record.entityType !== binding.entityType ||
      !Object.hasOwn(fields,binding.projectField) || fields[binding.projectField] !== watch.project ||
      !Object.hasOwn(fields,binding.closedField)) return null
  const closed = fields[binding.closedField]
  const observedAt = Date.parse(record.observedAt), recordedAt = Date.parse(record.recorded_at)
  const duration = Math.floor(record.freshness.maxAgeSec * 1000)
  const freshUntil = observedAt + duration
  if (typeof closed !== 'boolean' || ![now,observedAt,recordedAt,freshUntil].every(Number.isSafeInteger) ||
      !Number.isSafeInteger(duration) || freshUntil > 8_640_000_000_000_000 ||
      observedAt > recordedAt || recordedAt > now || freshUntil <= now) return null
  const entries: [string,Measure][] = []
  for (const [name,field] of Object.entries(binding.measures)) {
    const value = fields[field]
    if (!Object.hasOwn(fields,field)) continue
    if (!isMeasure(value)) return null
    entries.push([name,Object.is(value,-0) ? 0 : value])
  }
  return {ref:'observation/private/'+record.id,owner:watch.owner,project:watch.project,entity:watch.entity,
    recordedAt,observedAt,freshUntil,checkedAt:recordedAt,closed,measures:Object.fromEntries(entries)}
}
