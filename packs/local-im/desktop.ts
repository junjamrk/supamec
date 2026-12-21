import { isDeepStrictEqual } from 'node:util'
import { bundleId, isTextInput } from '../../core/computer/protocol.ts'
import { computerActionSchema, type ComputerAction, type ComputerProvider, type ComputerState } from '../../core/computer/provider.ts'
import { sha256Hex } from '../../core/sdk/index.ts'
import { deliverySchema, readDesktopReceipt, readerTarget, readMessage, submissionSchema } from './desktop-reader.ts'
import {
  nativeId, results, sameTarget, scopeSchema, type DesktopRequest, type DesktopResponse, type LocalComputerUse,
  type Read, type Scope,
} from './protocol.ts'
import { sameScope } from './setup.ts'

export interface DesktopBinding {
  appId: string
  fields: {
    accountId: string
    tenant?: string
    roomId: string
    replyTo: string
    editor: string
    send: string
    messageId: string
    messageText: string
  }
  session(signal: AbortSignal): Promise<Scope>
  read: Read
  journal: {
    get(key: string): string | null
    putIfAbsent(key: string, value: string): boolean
  }
}

export type DesktopBindings = Partial<Record<DesktopRequest['source'], DesktopBinding>>

function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new Error('Desktop delivery unavailable.')
}

function inspect(view: ComputerState, fields: DesktopBinding['fields']) {
  const indexes = new Set(view.elements.map(element => element.index))
  requireEvidence(indexes.size === view.elements.length)
  function element(id: string) {
    const matches = view.elements.filter(item => item.identifier === id)
    const [item] = matches
    requireEvidence(id && matches.length === 1 && item && Number.isSafeInteger(item.index) && item.index >= 0)
    return item
  }
  function value(id: string) {
    const item = element(id)
    requireEvidence(item.role === 'AXStaticText' && typeof item.value === 'string')
    return item.value
  }
  function composer() {
    const editor = element(fields.editor)
    const inputs = view.elements.filter(item => isTextInput(item.role))
    const send = element(fields.send)
    requireEvidence(inputs.length === 1 && inputs[0] === editor &&
      (editor.role === 'AXTextArea' || editor.role === 'AXTextField') &&
      typeof editor.value === 'string' && send.role === 'AXButton')
    return { editor, send, replyTo: value(fields.replyTo) }
  }
  return {
    value, composer,
    latest: () => ({ id: nativeId.parse(value(fields.messageId)), text: value(fields.messageText) }),
  }
}

export function createDesktopDelivery(
  provider: ComputerProvider, allowed: (appId: string) => boolean, bindings: DesktopBindings = {},
): LocalComputerUse {
  let busy = false
  async function perform(request: DesktopRequest, signal: AbortSignal): Promise<DesktopResponse> {
    const { source, op } = request
    requireEvidence(source === 'wechat.desktop' || source === 'wecom.desktop')
    requireEvidence(op === 'session' || op === 'resolve' || op === 'write' || op === 'receipt')
    const binding = bindings[source]
    requireEvidence(binding)
    const { appId, read, journal } = binding
    const fields = { ...binding.fields }
    const ids = Object.values(fields)
    requireEvidence(bundleId.safeParse(appId).success && ids.every(id => id?.trim()) &&
      new Set(ids).size === ids.length && (source === 'wechat.desktop' || fields.tenant))
    function check() {
      signal.throwIfAborted()
      requireEvidence(allowed(appId) === true)
    }
    check()
    const scope = scopeSchema.parse(await binding.session(signal))
    requireEvidence(source !== 'wechat.desktop' || scope.tenant === 'personal')
    if (request.op !== 'session') requireEvidence(sameScope(scope, request.scope))

    let windowId: string | undefined
    async function step(action: ComputerAction, roomId?: string) {
      check()
      const view = await provider.execute(appId, action, signal)
      check()
      requireEvidence(view.appId === appId && view.windowId && (!windowId || view.windowId === windowId))
      windowId = view.windowId
      const ui = inspect(view, fields)
      requireEvidence(ui.value(fields.accountId) === scope.accountId &&
        (!fields.tenant || ui.value(fields.tenant) === scope.tenant) &&
        (!roomId || ui.value(fields.roomId) === roomId))
      return ui
    }
    const current = async () => {
      check()
      requireEvidence(sameScope(scope, scopeSchema.parse(await binding.session(signal))))
      check()
    }

    const ui = await step({ kind: 'observe' })
    if (op === 'session') return { source, op, result: scope }
    const roomId = nativeId.parse(ui.value(fields.roomId))
    const target = await readerTarget(read, scope, roomId, signal)
    check()
    if (op === 'resolve') {
      if (!target || !sameTarget(target, request.target)) return { source, op, scope, result: null }
      const active = await step({ kind: 'observe' }, roomId)
      active.composer()
      active.latest()
      return { source, op, scope, result: target }
    }

    const key = nativeId.parse(op === 'write' ? request.delivery.idempotencyKey : request.idempotencyKey)
    const attempt = sha256Hex(JSON.stringify([source, scope.tenant, scope.accountId, key]))
    const submitted = sha256Hex(JSON.stringify([attempt, scope.grantId, appId, Object.entries(fields).sort()]))
    if (op === 'receipt') {
      const raw = journal.get(submitted)
      const missing = { source, op, scope, result: null }
      if (!raw || !target) return missing
      const entry = submissionSchema.parse(JSON.parse(raw))
      const latest = ui.latest()
      if (entry.delivery.idempotencyKey !== key || entry.delivery.grantVersion !== request.grantVersion ||
          journal.get(attempt) !== entry.delivery.binding || latest.id !== entry.messageId ||
          latest.text !== entry.delivery.text) return missing
      const result = await readDesktopReceipt(read, scope, target, entry, signal)
      if (!result) return missing
      await current()
      const active = await step({ kind: 'observe' }, roomId)
      if (!isDeepStrictEqual(active.latest(), latest)) return missing
      return { source, op, scope, result }
    }

    const delivery = deliverySchema.parse(request.delivery)
    requireEvidence(delivery.grantVersion && target && sameTarget(target, delivery.target))
    const type = computerActionSchema.parse({ kind: 'type', text: delivery.text })
    const head = results.head.parse(await read({ op: 'head', scope, roomId }, signal))
    requireEvidence(head.roomId === roomId && head.position && Number.isSafeInteger(head.position + 1))
    check()
    const before = await readMessage(read, scope, target, head.position, signal)
    requireEvidence(before)
    const ready = (view: ReturnType<typeof inspect>, draft: string) => {
      const controls = view.composer()
      const latest = view.latest()
      requireEvidence(latest.id === before.id && latest.text === before.text &&
        controls.replyTo === (delivery.replyTo ?? '') && controls.editor.value === draft)
      return controls
    }
    await current()
    const initial = ready(await step({ kind: 'observe' }, roomId), '')
    if (journal.putIfAbsent(attempt, delivery.binding) !== true) {
      const raw = journal.get(submitted)
      requireEvidence(journal.get(attempt) === delivery.binding && raw)
      const previous = submissionSchema.parse(JSON.parse(raw))
      requireEvidence(isDeepStrictEqual(previous.delivery, delivery))
      return { source, op, scope, result: { accepted: true, messageId: previous.messageId } }
    }

    const clicked = await step({ kind: 'click', index: initial.editor.index }, roomId)
    requireEvidence(ready(clicked, '').editor.index === initial.editor.index)
    ready(await step(type, roomId), delivery.text)
    await current()
    requireEvidence(sameTarget(await readerTarget(read, scope, roomId, signal), delivery.target))
    check()
    const now = results.head.parse(await read({ op: 'head', scope, roomId }, signal))
    requireEvidence(now.roomId === roomId && now.position === head.position)
    const { send } = ready(await step({ kind: 'observe' }, roomId), delivery.text)
    await step({ kind: 'click', index: send.index }, roomId)
    const after = await step({ kind: 'observe' }, roomId)
    const latest = after.latest()
    requireEvidence(latest.id !== before.id && latest.text === delivery.text && after.composer().editor.value === '')
    const entry = submissionSchema.parse({ delivery, messageId: latest.id, position: head.position + 1 })
    requireEvidence(journal.putIfAbsent(submitted, JSON.stringify(entry)) === true)
    return { source, op, scope, result: { accepted: true, messageId: entry.messageId } }
  }

  return async (request, signal) => {
    signal.throwIfAborted()
    requireEvidence(!busy)
    busy = true
    try { return await perform(structuredClone(request), signal) }
    catch {
      signal.throwIfAborted()
      throw new Error('Desktop delivery unavailable.')
    } finally { busy = false }
  }
}
