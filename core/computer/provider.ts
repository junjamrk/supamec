import { z } from 'zod'

export const computerActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('observe') }).strict(),
  z.object({ kind: z.literal('click'), index: z.number().int().safe().nonnegative() }).strict(),
  z.object({
    kind: z.literal('type'),
    text: z.string().min(1).max(32_768).regex(/^[^\0\p{Cs}]+$/u).refine(value => Buffer.byteLength(value) <= 32_768),
  }).strict(),
  z.object({
    kind: z.literal('press'),
    key: z.enum(['return', 'tab', 'escape', 'up', 'down', 'left', 'right']),
  }).strict(),
  z.object({
    kind: z.literal('scroll'), direction: z.enum(['up', 'down']), amount: z.number().positive().max(10),
  }).strict(),
])

export type ComputerAction = z.infer<typeof computerActionSchema>

export interface ComputerElementFrame {
  x: number
  y: number
  width: number
  height: number
}

export interface ComputerState {
  appId: string
  windowId: string
  title: string
  verification?: { state: 'verified'; property: string } | { state: 'unverified'; reason: string }
  elements: Array<{ index: number, role: string, label: string, value?: string, identifier?: string, frame?: ComputerElementFrame }>
}

export interface ComputerProvider {
  execute(appId: string, action: ComputerAction, signal?: AbortSignal): Promise<ComputerState>
  close(): Promise<void>
}

export { createMacProvider } from './mac.ts'
export { createFreefallProvider } from './freefall.ts'
