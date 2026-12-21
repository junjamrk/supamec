// Adapted from Cindy 17b5d3c3, packages/maker-core/src/agents/acp/line-transport.ts.
// Copyright 2026 XD Inc. Licensed under Apache-2.0.
// Changes: bound both partial and terminated lines in a single byte buffer.
// The ACP SDK still handles UTF-8, JSON and protocol errors.
import { DEFAULT_MAX_MESSAGE_BYTES, MessageTooLargeError } from '@agentclientprotocol/sdk'

const LF = 10
const CR = 13

export function acpLineDecoder(): TransformStream<Uint8Array, Uint8Array> {
  const empty = new Uint8Array()
  let pending = empty
  let pendingBytes = 0

  function append(part: Uint8Array): void {
    const size = pendingBytes + part.length
    if (size > pending.length) {
      const capacity = Math.min(DEFAULT_MAX_MESSAGE_BYTES + 2, Math.max(size, pending.length * 2))
      const next = new Uint8Array(capacity)
      next.set(pending.subarray(0, pendingBytes))
      pending = next
    }
    pending.set(part, pendingBytes)
    pendingBytes = size
  }

  return new TransformStream({
    transform(chunk, controller) {
      let start = 0
      while (start < chunk.length) {
        const newline = chunk.indexOf(LF, start)
        const end = newline === -1 ? chunk.length : newline
        const last = end > start ? chunk[end - 1] : pending[pendingBytes - 1]
        const bytes = pendingBytes + end - start - (last === CR ? 1 : 0)
        if (bytes > DEFAULT_MAX_MESSAGE_BYTES) throw new MessageTooLargeError(DEFAULT_MAX_MESSAGE_BYTES)
        if (newline === -1) {
          append(chunk.subarray(start))
          return
        }
        const tail = chunk.subarray(start, newline + 1)
        if (pendingBytes === 0) {
          controller.enqueue(tail)
        } else {
          append(tail)
          controller.enqueue(pending.subarray(0, pendingBytes))
          pending = empty
          pendingBytes = 0
        }
        start = newline + 1
      }
    },
    flush(controller) {
      if (pendingBytes) controller.enqueue(pending.subarray(0, pendingBytes))
    },
  })
}
