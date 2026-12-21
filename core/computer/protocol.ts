import { z } from 'zod'
import type { ComputerAction, ComputerState } from './provider.ts'

export const bundleId = z.string().max(255).regex(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u)

const index = z.number().int().safe().nonnegative()
const windowId = z.number().int().positive().max(0xffff_ffff)
const element = z.object({
  index,
  role: z.string().min(1),
  label: z.string(),
  identifier: z.string().min(1).optional(),
  value: z.string().refine(value => Buffer.byteLength(value) <= 32_768).optional(),
}).strict() satisfies z.ZodType<ComputerState['elements'][number]>

const snapshot = z.object({
  id: z.string().uuid(),
  app: z.object({ name: z.string(), bundleId, pid: z.number().int().positive().max(0x7fff_ffff) }),
  window: z.object({
    id: windowId, title: z.string(), x: z.number().finite(), y: z.number().finite(),
    width: z.number().finite().positive(), height: z.number().finite().positive(),
    isMinimized: z.literal(false), isOffscreen: z.literal(false), platform: z.object({ layer: z.number().int() }),
  }),
  coordinateSpace: z.literal('window'),
  treeText: z.string(),
  elements: z.array(element).min(1).max(1200),
  elementCount: index.min(1).max(1200),
  focusedElementId: index.nullable(),
  selection: z.object({ location: index, length: index }).strict().optional(),
  disabledElementIndexes: z.array(index).max(1200),
  truncation: z.object({ truncated: z.literal(false), maxDepthReached: z.literal(false) }),
}).refine(view => {
  const indexes = new Set(view.elements.map(item => item.index))
  const disabled = new Set(view.disabledElementIndexes)
  return view.elements.length === view.elementCount && indexes.size === view.elementCount &&
    (view.focusedElementId === null || indexes.has(view.focusedElementId)) &&
    disabled.size === view.disabledElementIndexes.length && view.disabledElementIndexes.every(id => indexes.has(id))
})

const verification = z.discriminatedUnion('state', [
  z.object({ state: z.literal('verified'), property: z.string().min(1) }),
  z.object({ state: z.literal('unverified'), reason: z.string().min(1) }),
])
const success = z.object({
  id: index, ok: z.literal(true),
  result: z.object({
    snapshot,
    screenshot: z.null(),
    screenshotStatus: z.object({ state: z.literal('skipped') }),
    action: z.object({
      targetWindowId: windowId, path: z.enum(['accessibility', 'synthetic']), actionName: z.string().min(1), verification,
    }).optional(),
  }),
}).strict()

const response = z.discriminatedUnion('ok', [
  success,
  z.object({ id: index, ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }).strict(),
])
const knownError = z.enum([
  'permission_denied', 'app_blocked', 'app_not_found', 'screen_locked', 'window_not_found', 'window_not_focused',
  'invalid_argument', 'element_not_enabled', 'action_not_supported', 'snapshot_stale', 'action_unconfirmed',
])

export type Command =
  | { method: 'getAppState' }
  | { method: 'click', elementIndex: number }
  | { method: 'typeText', elementIndex: number, text: string }
  | { method: 'pressKey', key: string }
  | { method: 'scroll', direction: 'up' | 'down', pages: number }

export function isTextInput(role: string) {
  return ['AXTextField', 'AXTextArea', 'AXSearchField', 'AXComboBox'].includes(role)
}

export function decodeSnapshot(line: Uint8Array, id: number, appId: string, method: Command['method']) {
  let raw: unknown
  try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)) }
  catch { throw new Error('Malformed computer response.') }
  const parsed = response.safeParse(raw)
  if (!parsed.success || parsed.data.id !== id) throw new Error('Invalid computer response.')
  const reply = parsed.data
  if (!reply.ok) {
    const code = knownError.safeParse(reply.error.code).data ?? 'unavailable'
    throw Object.assign(new Error('Computer request failed (' + code + ').'), { code })
  }
  const { snapshot, action } = reply.result
  if (snapshot.app.bundleId !== appId ||
      (method === 'getAppState' ? !!action : action?.targetWindowId !== snapshot.window.id)) {
    throw new Error('Invalid computer response.')
  }
  const { id: snapshotId, ...view } = snapshot
  return { snapshotId, view, verification: action?.verification }
}

export type Snapshot = ReturnType<typeof decodeSnapshot>

export function computerState({ view, verification }: Snapshot): ComputerState {
  return {
    appId: view.app.bundleId, windowId: String(view.window.id), title: view.window.title,
    elements: structuredClone(view.elements),
    ...(verification && { verification: { ...verification } }),
  }
}

export function inputCommand(action: Exclude<ComputerAction, { kind: 'observe' }>, { view }: Snapshot): Command {
  switch (action.kind) {
    case 'click':
      if (!view.elements.some(item => item.index === action.index) || view.disabledElementIndexes.includes(action.index)) {
        throw new Error('Element unavailable.')
      }
      return { method: 'click', elementIndex: action.index }
    case 'type':
    case 'press': {
      const focus = view.focusedElementId
      if (focus === null || view.disabledElementIndexes.includes(focus)) throw new Error('No focused element.')
      if (action.kind === 'press') return { method: 'pressKey', key: action.key }
      const input = view.elements.find(item => item.index === focus)
      const range = view.selection
      if (!input || !isTextInput(input.role) || input.value === undefined || !range ||
          range.location > input.value.length || range.length > input.value.length - range.location) {
        throw new Error('No focused input with a verified selection.')
      }
      return { method: 'typeText', elementIndex: focus, text: action.text }
    }
    case 'scroll':
      return { method: 'scroll', direction: action.direction, pages: action.amount }
  }
}
