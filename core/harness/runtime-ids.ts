import { immutableSet } from '../sdk/collections.ts'

/** Runtimes that run a third-party agent outside Core's own loop; they get the stricter defaults. */
export const EXTERNAL_CLI_RUNTIMES: ReadonlySet<string> = immutableSet([
  'codex',
  'claude',
  'opencode',
  'acp',
  'pty',
  'microvm',
])

export function extractCanonicalRuntimeId(runtimeId: string): string {
  const normalized = runtimeId.trim().toLowerCase()
  if (!normalized) return ''
  const colonIdx = normalized.indexOf(':')
  if (colonIdx > 0 && colonIdx < normalized.length - 1) {
    const head = normalized.slice(0, colonIdx)
    const tail = normalized.slice(colonIdx + 1)
    if (EXTERNAL_CLI_RUNTIMES.has(head)) {
      return head
    }
    return extractCanonicalRuntimeId(tail)
  }
  for (const ext of EXTERNAL_CLI_RUNTIMES) {
    if (normalized === ext || normalized.startsWith(`${ext}-`)) {
      return ext
    }
  }
  return normalized
}

export function isExternalCliRuntime(runtimeId: string): boolean {
  return EXTERNAL_CLI_RUNTIMES.has(extractCanonicalRuntimeId(runtimeId))
}
