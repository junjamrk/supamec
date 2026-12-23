import type { HarnessFacade } from '../../harness/facade.ts'
import type { HarnessSession } from '../../harness/schema.ts'
import type { ChiefToolContext } from '../tools.ts'

/** Stops waiting as soon as the caller stops listening, so an abandoned result stays undelivered. */
export async function waitInline(ctx: ChiefToolContext, harness: HarnessFacade, sessionId: string, waitMs: number) {
  if (waitMs <= 0 || ctx.signal?.aborted) return
  const settled = harness.mailbox.waitForInlineResult(sessionId, waitMs)
  if (!ctx.signal) return settled
  const signal = ctx.signal
  await Promise.race([settled, new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))])
}

/** Marks the wakeup as delivered because this reply already carries the same result. */
export function collectInline(ctx: ChiefToolContext, child: HarnessSession, waitMs: number) {
  if (!waitMs || ctx.signal?.aborted || !ctx.sessionId) return
  ctx.harness?.mailbox.collectInlineResult(ctx.sessionId, child)
}
