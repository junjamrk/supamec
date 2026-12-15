import { fileURLToPath } from 'node:url'
import { VirtualClock } from '../clock.ts'
import { ReplayConnector } from '../connectors/replay.ts'
import type { Ref } from '../domain.ts'

export const start = '2030-01-01T00:00:00.000Z'
export const dir = fileURLToPath(new URL('./fixtures/replay/', import.meta.url))
export const stream = (id: string): Ref => `ref:sim/lab/conversation/${id}`
export const message = (id: string): Ref => `ref:sim/lab/message/${id}`
export const at = (seconds: number) => new Date(Date.parse(start) + seconds * 1000).toISOString()
export function scenario() {
  const clock = new VirtualClock(start)
  const connector = new ReplayConnector(dir, clock, { pageSize: 1 })
  return { connector, clock, advanceBy: (ms: number) => clock.advanceBy(ms), tickToFirst: 1000, tickToRest: 3000,
    events: [1, 2, 2, 4].map((s, i) => ({ id: message(`m${i + 1}`), at: at(s) })),
    pageStream: stream('alpha'), gap: { from: at(.1), to: at(.5), reason: 'synthetic interval unavailable' },
    window: { from: start, to: at(2), ids: [message('m1'), message('m3')] } }
}
