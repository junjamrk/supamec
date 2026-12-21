import { day, signature, startAt } from './traffic.mjs'
const chatter = day.flatMap(period => period.rows).filter(row => /午休|coffee/u.test(row.text))
const hour = 3_600_000
export function historyRows(deepArchive = false) {
  const recent = Array.from({ length: 14 * 16 }, (_, index) => ({
    at: startAt - (14 - Math.floor(index / 16)) * 24 * hour + (index % 16) * hour,
    text: index === 0 ? signature : chatter[(index-1) % chatter.length].text,
  }))
  return deepArchive ? [{ at:startAt - 150 * 24 * hour, text:chatter[0].text }, ...recent] : recent
}
