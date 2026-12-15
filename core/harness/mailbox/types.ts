import type { HarnessSession } from '../schema.ts'
import type { SpawnInput, SpawnResult } from '../types.ts'

export interface MailboxRunnerBridge {
  launchSession(sessionId: string, input: { prompt: string; systemPrompt?: string; postResultToBoard?: boolean }): Promise<HarnessSession>
  waitForSessionIdle?(sessionId: string, timeoutMs?: number): Promise<boolean>
  interruptSession?(sessionId: string, reason?: string): Promise<HarnessSession>
  steerSession(
    sessionId: string,
    message: string,
    action?: 'steer' | 'conclude_now' | 'rethink' | 'interrupt',
  ): Promise<HarnessSession>
}

export interface MailboxSpawnerBridge {
  spawn(input: SpawnInput): Promise<SpawnResult>
}
