import type { ApiModel, JsonSchema } from './openapi.ts'
import { refName } from './openapi.ts'

/** Generated Swift files must stay below the 800-line cap the architecture test enforces. */
const MAX_LINES = 780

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

function references(node: unknown, found: string[]): string[] {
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

/**
 * Packs declarations into files of at most MAX_LINES lines: `<base><ext>`, `<base>2<ext>`, ...
 * `wrap` encloses the declarations of each file, e.g. in an extension.
 */
export function chunkFiles(
  base: string, ext: string, header: readonly string[], decls: readonly string[][], wrap: (body: string[]) => string[],
): [string, string][] {
  const overhead = header.length + wrap([]).length + 1
  const groups: string[][][] = [[]]
  let size = overhead
  for (const decl of decls) {
    if (decl.length + overhead > MAX_LINES) throw new Error(`A generated declaration in ${base} has ${decl.length} lines; split its schema.`)
    if (size + decl.length + 1 > MAX_LINES && groups.at(-1)!.length > 0) {
      groups.push([])
      size = overhead
    }
    groups.at(-1)!.push(decl)
    size += decl.length + 1
  }
  return groups.filter(group => group.length > 0).map((group, index) => {
    const body = group.flatMap((decl, i) => i === 0 ? decl : ['', ...decl])
    return [`${base}${index === 0 ? '' : index + 1}${ext}`, [...header, ...wrap(body)].join('\n') + '\n']
  })
}
