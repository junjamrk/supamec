import type { ApiModel, JsonSchema } from './openapi.ts'
import { refName } from './openapi.ts'

/** Splits a wire name into capitalized words: `pending_me` → `Pending`, `Me`. */
export function pascalWords(raw: string): string[] {
  return raw.split(/[^A-Za-z0-9]+/u).filter(Boolean).map(word => word.charAt(0).toUpperCase() + word.slice(1))
}

/** The schema without its `null` alternative, and whether it had one. */
export function nonNull(schema: JsonSchema): { schema: JsonSchema, nullable: boolean } {
  const variants = (schema.anyOf ?? schema.oneOf) as JsonSchema[] | undefined
  if (variants) {
    const rest = variants.filter(variant => variant.type !== 'null')
    if (rest.length < variants.length) {
      const { anyOf: _a, oneOf: _o, ...others } = schema
      return { schema: rest.length === 1 ? { ...others, ...rest[0] } : { ...others, anyOf: rest }, nullable: true }
    }
  }
  if (Array.isArray(schema.type) && schema.type.includes('null')) {
    const types = (schema.type as string[]).filter(type => type !== 'null')
    return { schema: { ...schema, type: types.length === 1 ? types[0] : types }, nullable: true }
  }
  return { schema, nullable: false }
}

/** Names of the components a node refers to, appended to `found`. */
export function references(node: unknown, found: string[]): string[] {
  if (Array.isArray(node)) node.forEach(item => references(item, found))
  else if (node && typeof node === 'object') {
    const name = refName(node as JsonSchema)
    if (name) found.push(name)
    Object.values(node).forEach(value => references(value, found))
  }
  return found
}

/** The single operation tag that uses each component; components used by several tags are absent. */
export function componentTags(model: ApiModel): Map<string, string> {
  const tagsOf = new Map<string, string[]>()
  for (const op of model.operations) {
    const pending = references([op.body, op.response, op.events, ...op.pathParams, ...op.queryParams], [])
    const seen: string[] = []
    while (pending.length > 0) {
      const name = pending.pop()!
      if (seen.includes(name)) continue
      seen.push(name)
      tagsOf.set(name, [...new Set([...(tagsOf.get(name) ?? []), op.tag])])
      references(model.components[name], pending)
    }
  }
  return new Map([...tagsOf].filter(([, tags]) => tags.length === 1).map(([name, tags]) => [name, tags[0]!]))
}
