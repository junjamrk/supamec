import type { ComputerProvider } from './provider.ts'

export function createFreefallProvider(
  _call: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>,
): ComputerProvider & { readonly available: false } {
  let closed = false
  return {
    available: false,
    async execute(_appId, _action, signal) {
      signal?.throwIfAborted()
      if (closed) throw new Error('Computer provider closed.')
      // At 301ada2 even a probe with freefall_observe can start screen capture.
      // Neither freefall_observe() nor freefall_act(lines) pins a target for the call.
      throw new Error('Freefall unavailable. Its MCP tools cannot enforce single-app capture and input.')
    },
    async close() { closed = true },
  }
}
