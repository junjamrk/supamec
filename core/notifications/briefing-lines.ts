import type { Obligation } from '../domain.ts'

const SOON_MS = 24 * 3_600_000

/** What the owner needs to know about one open item, in front of its title. Finished items have nothing left to say. */
function standing(item: Obligation, now: number): string | undefined {
  if (item.state === 'done' || item.state === 'ignored') return
  const due = item.dueAt ? Date.parse(item.dueAt) : NaN
  if (due < now) return '已过期'
  if (due - now < SOON_MS) return '快到期'
  return item.state === 'waiting_other' ? '等对方' : item.state === 'snoozed' ? '已推迟' : '等你'
}

/** Open items in the order they are read: one clue after another, each clue's items together, the rest behind them. */
export function briefingItems<T extends Obligation>(items: readonly T[], frameOf: (id: string) => string | undefined, now: number) {
  const open = [...items].sort((a, b) => a.pendingSince.localeCompare(b.pendingSince)).flatMap(item => {
    const label = standing(item, now)
    return label ? [{ item, label, frame: frameOf(item.id) }] : []
  })
  const clues = Map.groupBy(open, row => row.frame ?? '')
  const alone = clues.get('') ?? []
  const together: typeof open = []
  const headed: { item: T; text: string }[] = []
  for (const [frame, rows] of clues) {
    if (!frame) continue
    if (rows.length === 1) { together.push(...rows); continue }
    const clue = rows[0]!.item.conclusion.slice(0, 20)
    headed.push(...rows.map(({ item, label }) => ({ item, text: `【${clue}】${label} · ${item.conclusion}` })))
  }
  return [...headed, ...[...together, ...alone].map(({ item, label }) => ({ item, text: `${label} · ${item.conclusion}` }))]
}
