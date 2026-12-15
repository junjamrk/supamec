import { createHash } from 'node:crypto'
import type { Result, Runner } from './exec.ts'

export type Command = { command: string; args: string[] }
export type Operands = Record<string, string>
export type { Result, Runner }

export const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?\+08:00$/
export const repoPattern = /^[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)+$/u
export const positiveIdPattern = /^[1-9]\d{0,31}$/u

export function validCursor(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 8192
    && !value.startsWith('-') && !/[\s\x00-\x1f\x7f]/u.test(value)
}

export interface CommandGrammarConfig<Op extends string = string> {
  grammars: Record<Op, string>
  withCursor: ReadonlySet<Op>
  patterns?: Record<string, RegExp>
  checkedFields?: Record<string, (value: string) => boolean>
}

export function createCommandGrammarHelpers<Op extends string>(config: CommandGrammarConfig<Op>) {
  const { grammars, withCursor, patterns = {}, checkedFields = {} } = config

  function assertReadOnly(command: string, args: readonly string[]): void {
    const words = [command, ...args]
    for (const [key, grammar] of Object.entries(grammars) as [Op, string][]) {
      const parts = grammar.split(' ')
      const cursor = withCursor.has(key) && words.length === parts.length + 2
        && words.at(-2) === '--page-token' && validCursor(words.at(-1))
      if (words.length !== parts.length && !cursor) continue
      if (parts.every((part, i) => {
        const word = words[i]
        if (typeof word !== 'string' || /[\r\n\0]/.test(word)) return false
        if (!part.startsWith('<')) return part === word
        return checkedFields[part]?.(word) ?? patterns[part]?.test(word) ?? false
      })) return
    }
    throw new Error('Command rejected by recorder allowlist')
  }

  function commandFor(op: Op, values: Operands = {}, token?: string): Command {
    if (!Object.hasOwn(grammars, op)) throw Error('Unknown command in read allowlist')
    const [command, ...parts] = grammars[op].split(' ')
    const args = parts.map(word => word.startsWith('<') ? values[word.slice(1, -1)] ?? '' : word)
    if (token !== undefined) args.push('--page-token', token)
    assertReadOnly(command!, args)
    return { command: command!, args }
  }

  function describe(op: Op, values: Operands = {}): string {
    const parts = grammars[op].split(' ').map(word => word.startsWith('<') ? values[word.slice(1, -1)] ?? word : word)
    return parts.join(' ') + (withCursor.has(op) ? ' [--page-token <cursor>]' : '')
  }

  function commandDigest(command: string, args: readonly string[]): string {
    assertReadOnly(command, args)
    return createHash('sha256').update(JSON.stringify([command, ...args])).digest('hex')
  }

  return { assertReadOnly, commandFor, describe, commandDigest }
}
