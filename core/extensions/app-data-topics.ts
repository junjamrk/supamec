import type { AppDataSseFrame } from '../proactivity/scheduler/decision-log.ts'
import { APP_LIMITS } from './app-process-limits.ts'

interface DataSubscriber {
  readonly source: 'external' | 'worker'
  readonly topic: string | null
  readonly onFrame: (frame: AppDataSseFrame) => void
}

/** Live data of apps: the latest frame of each topic, and who is listening. An app keeps its most recent topics only. */
export class AppDataTopics {
  private readonly subscribers = new Map<string, Set<DataSubscriber>>()
  private readonly latest = new Map<string, Map<string, AppDataSseFrame>>()
  private readonly sequence = new Map<string, number>()
  private readonly now: () => number
  private readonly onError: (context: string, error: unknown) => void

  constructor(now: () => number, onError: (context: string, error: unknown) => void) {
    this.now = now
    this.onError = onError
  }

  externalSubscribers(appId: string): number {
    let count = 0
    for (const sub of this.subscribers.get(appId) ?? []) if (sub.source === 'external') count++
    return count
  }

  read(appId: string, topic?: string): unknown {
    const byTopic = this.latest.get(appId)
    if (topic) return byTopic?.get(topic) ?? null
    return Object.fromEntries(byTopic ?? [])
  }

  publish(appId: string, topic: string, payload: unknown): AppDataSseFrame {
    // One sequence per app: it only has to grow within each topic, and it does not pile up per topic name.
    const seq = (this.sequence.get(appId) ?? 0) + 1
    this.sequence.set(appId, seq)
    const frame: AppDataSseFrame = { appId, topic, seq, payload, pushedAtMs: this.now() }
    const byTopic = this.latest.get(appId) ?? new Map<string, AppDataSseFrame>()
    this.latest.set(appId, byTopic)
    byTopic.delete(topic)
    byTopic.set(topic, frame)
    if (byTopic.size > APP_LIMITS.topics) byTopic.delete(byTopic.keys().next().value!)
    for (const sub of [...this.subscribers.get(appId) ?? []]) {
      if (sub.topic === null || sub.topic === '*' || sub.topic === topic) this.deliver(sub, frame, 'subscriber')
    }
    return frame
  }

  subscribe(
    appId: string, topic: string | null, onFrame: (frame: AppDataSseFrame) => void, source: DataSubscriber['source'],
  ): () => void {
    const set = this.subscribers.get(appId) ?? new Set<DataSubscriber>()
    this.subscribers.set(appId, set)
    const sub: DataSubscriber = { source, topic, onFrame }
    set.add(sub)
    for (const frame of [...this.latest.get(appId)?.values() ?? []]) {
      if (!topic || topic === '*' || topic === frame.topic) this.deliver(sub, frame, 'replay')
    }
    return () => {
      set.delete(sub)
      if (set.size === 0 && this.subscribers.get(appId) === set) this.subscribers.delete(appId)
    }
  }

  forget(appId: string): void {
    this.latest.delete(appId)
    this.sequence.delete(appId)
  }

  clear(): void {
    this.subscribers.clear()
    this.latest.clear()
    this.sequence.clear()
  }

  private deliver(sub: DataSubscriber, frame: AppDataSseFrame, context: string): void {
    try { sub.onFrame(frame) } catch (err) { this.onError(`${context}:${frame.appId}:${frame.topic}`, err) }
  }
}
