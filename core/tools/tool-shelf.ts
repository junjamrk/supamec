import type { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { immutableSet } from '../sdk/collections.ts'

/** Lists the tools that are not carried, and gives the full definition of the ones named. */
export const FIND_TOOL = 'find_tool'
/** Calls a tool that is not carried. Every caller turns it into a call of the named tool before any check runs. */
export const USE_TOOL = 'use_tool'

interface ShelfTool {
  readonly name: string
  readonly description: string
  readonly inputSchema: z.ZodTypeAny
}

type Json = Record<string, unknown>

/** Core checks every argument itself and says what is wrong, so size limits are left out of what a model reads. */
const UNREAD = immutableSet(['$schema', 'minLength', 'maxLength', 'minItems', 'maxItems'])

function compact(node: unknown, names = false): unknown {
  if (Array.isArray(node)) return node.map(item => compact(item))
  if (!node || typeof node !== 'object') return node
  return Object.fromEntries(Object.entries(node).flatMap(([key, value]) => {
    if (!names && (UNREAD.has(key) || (key === 'additionalProperties' && value === false))) return []
    return [[key, key === 'default' || key === 'enum' || key === 'const' ? value : compact(value, !names && key === 'properties')]]
  }))
}

/** A tool's arguments as a model is shown them. `shared` writes a repeated part once, for text a model only reads. */
export function modelSchema(schema: z.ZodTypeAny, shared = false): Json {
  return { type: 'object', ...compact(zodToJsonSchema(schema, { $refStrategy: shared ? 'root' : 'none' })) as Json }
}

export function toolDefinition(tool: ShelfTool) {
  return { name: tool.name, description: tool.description, arguments: modelSchema(tool.inputSchema, true) }
}

/** The two tools that reach everything on the shelf, or none when the shelf is empty. */
export function shelfTools(shelf: readonly ShelfTool[]): Array<{ name: string; description: string; parameters: Json }> {
  if (!shelf.length) return []
  // Actions come and go with the installed apps. Naming them here would change every later prompt.
  const names = shelf.map(tool => tool.name).filter(name => !name.startsWith('app_'))
  return [{
    name: FIND_TOOL,
    description: `More tools you can use. With names, returns their definitions. Without, describes every one, including the actions of installed apps (app_…). Names: ${names.join(', ')}.`,
    parameters: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } } } },
  }, {
    name: USE_TOOL,
    description: `Runs a tool named by ${FIND_TOOL}. Look up its definition first unless you already have it.`,
    parameters: {
      type: 'object',
      properties: { name: { type: 'string' }, arguments: { type: 'object', description: 'Arguments of that tool' } },
      required: ['name'],
    },
  }]
}

const inBrief = (text: string) => text.length > 90 ? text.slice(0, 89) + '…' : text

export function findTools(shelf: readonly ShelfTool[], args: unknown) {
  const names = args && typeof args === 'object' && 'names' in args && Array.isArray(args.names) ? args.names : []
  if (!names.length) return { tools: shelf.map(tool => `${tool.name}: ${inBrief(tool.description)}`) }
  const found = shelf.filter(tool => names.includes(tool.name))
  const unknown = names.filter(name => !found.some(tool => tool.name === name))
  return { tools: found.map(toolDefinition), ...(unknown.length ? { unknown } : {}) }
}

/** The call a `use_tool` call stands for. Undefined for any other tool, and while the name has not arrived yet. */
export function shelfCall(name: string, args: unknown): { name: string; arguments: unknown } | undefined {
  if (name !== USE_TOOL || !args || typeof args !== 'object' || !('name' in args) || typeof args.name !== 'string') return undefined
  let input: unknown = 'arguments' in args ? args.arguments : {}
  // Some models write a nested object as text.
  if (typeof input === 'string') try { input = JSON.parse(input) } catch { /* the tool's own check names the mistake */ }
  return { name: args.name.trim(), arguments: input ?? {} }
}
