import { createHash } from 'node:crypto'

export function stableId(prefix: string, parts: unknown): string {
  return `${prefix}_${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)}`
}
