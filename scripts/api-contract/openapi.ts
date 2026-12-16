import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { apiErrorSchema } from '../../core/api/contract.ts'
import type { Contract, DiscoveredRoute } from './discover.ts'

export type JsonSchema = { [key: string]: unknown }

export interface Operation {
  readonly operationId: string
  readonly method: string
  readonly path: string
  readonly summary: string
  readonly tag: string
  readonly pathParams: readonly Parameter[]
  readonly queryParams: readonly Parameter[]
  readonly body?: JsonSchema
  readonly response?: JsonSchema
  readonly events?: JsonSchema
  readonly status: number
}

export interface Parameter {
  readonly name: string
  readonly required: boolean
  readonly schema: JsonSchema
}

export interface ApiModel {
  readonly components: Readonly<Record<string, JsonSchema>>
  readonly operations: readonly Operation[]
}

const COMPONENT_REF = '#/components/schemas/'
const DEFS_REF = '#/$defs/'

export const refName = (schema: JsonSchema): string | undefined =>
  typeof schema.$ref === 'string' && schema.$ref.startsWith(COMPONENT_REF) ? schema.$ref.slice(COMPONENT_REF.length) : undefined

const pascal = (id: string) => id.charAt(0).toUpperCase() + id.slice(1)

function tagOf(path: string): string {
  return path.split('/')[2] ?? 'api'
}

function operationSchemas(route: DiscoveredRoute) {
  const { params, query, body, response, events } = route.route.spec
  const base = pascal(route.operationId)
  const entries = [['Params', params], ['Query', query], ['Body', body], ['Response', response], ['Event', events]] as const
  return entries.flatMap(([suffix, schema]) => schema ? [{ schema, defaultName: base + suffix }] : [])
}

/** Converts the discovered zod contract into named JSON Schemas and resolved operations. */
export function buildModel(contract: Contract): ApiModel {
  const definitions: Record<string, z.ZodTypeAny> = { ApiError: apiErrorSchema }
  const nameOf = new Map<z.ZodTypeAny, string>([[apiErrorSchema, 'ApiError']])
  for (const [schema, name] of contract.names) {
    if (nameOf.has(schema)) continue
    definitions[name] = schema
    nameOf.set(schema, name)
  }
  for (const route of contract.routes) {
    for (const { schema, defaultName } of operationSchemas(route)) {
      if (nameOf.has(schema)) continue
      if (definitions[defaultName]) throw new Error(`${route.operationId}: generated type ${defaultName} collides with an exported schema`)
      definitions[defaultName] = schema
      nameOf.set(schema, defaultName)
    }
  }
  const raw = zodToJsonSchema(z.null(), {
    definitions,
    definitionPath: '$defs',
    $refStrategy: 'root',
    effectStrategy: 'input',
    target: 'jsonSchema2019-09',
  }) as JsonSchema & { $defs: Record<string, JsonSchema> }
  const defs = resolveRefs(raw.$defs, raw)
  const ref = (schema: z.ZodTypeAny): JsonSchema => ({ $ref: COMPONENT_REF + nameOf.get(schema)! })
  const parameters = (schema: z.AnyZodObject | undefined): Parameter[] => {
    if (!schema) return []
    const object = defs[nameOf.get(schema)!]!
    const required = new Set((object.required as string[] | undefined) ?? [])
    return Object.entries((object.properties as Record<string, JsonSchema> | undefined) ?? {})
      .map(([name, value]) => ({ name, required: required.has(name), schema: value }))
  }
  const operations = contract.routes.map(({ operationId, route }): Operation => {
    const spec = route.spec
    const declared = parameters(spec.params)
    const pathParams = [...spec.path.matchAll(/\{([^}]+)\}/gu)].map(match => match[1]!).map(name =>
      ({ name, required: true, schema: declared.find(param => param.name === name)?.schema ?? { type: 'string' } }))
    return {
      operationId, method: spec.method, path: spec.path, summary: spec.summary, tag: tagOf(spec.path), pathParams,
      queryParams: parameters(spec.query), status: spec.status ?? 200,
      ...(spec.body ? { body: ref(spec.body) } : {}),
      ...(spec.response ? { response: ref(spec.response) } : {}),
      ...(spec.events ? { events: ref(spec.events) } : {}),
    }
  })
  return finalize(defs, operations)
}

/** Inlines refs into the middle of other definitions and rewrites the rest to component refs. */
function resolveRefs(defs: Record<string, JsonSchema>, root: JsonSchema): Record<string, JsonSchema> {
  const pointer = (ref: string): unknown => ref.slice(2).split('/').reduce<unknown>(
    (node, key) => (node as Record<string, unknown> | undefined)?.[key.replaceAll('~1', '/').replaceAll('~0', '~')], root)
  const visit = (node: unknown, inlining: readonly string[]): unknown => {
    if (Array.isArray(node)) return node.map(item => visit(item, inlining))
    if (!node || typeof node !== 'object') return node
    const { $ref, ...rest } = node as JsonSchema
    if (typeof $ref === 'string' && $ref.startsWith(DEFS_REF)) {
      const path = $ref.slice(DEFS_REF.length)
      if (!path.includes('/')) return { ...visit(rest, inlining) as JsonSchema, $ref: COMPONENT_REF + path }
      if (inlining.includes($ref)) return {}
      return visit({ ...(pointer($ref) as JsonSchema), ...rest }, [...inlining, $ref])
    }
    const anyOf = (node as JsonSchema).anyOf
    if (Array.isArray(anyOf) && anyOf.some(isUndefined)) {
      const defined = anyOf.filter(member => !isUndefined(member))
      const { anyOf: _, ...others } = node as JsonSchema
      return visit(defined.length === 1 ? { ...others, ...defined[0] as JsonSchema } : { ...others, anyOf: defined }, inlining)
    }
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, visit(value, inlining)]))
  }
  return Object.fromEntries(Object.entries(defs).map(([name, schema]) => [name, visit(schema, []) as JsonSchema]))
}

/** zod-to-json-schema renders `.optional()` outside an object as `anyOf: [{ not: {} }, schema]`. */
const isUndefined = (member: unknown) => {
  const not = (member as JsonSchema | undefined)?.not
  return Object.keys(member ?? {}).length === 1 && !!not && typeof not === 'object' && Object.keys(not).length === 0
}

const isPrimitive = (schema: JsonSchema) =>
  Object.keys(schema).length === 0
  || (typeof schema.$ref === 'string' && Object.keys(schema).length === 1)
  || (['string', 'number', 'integer', 'boolean'].includes(schema.type as string) && !schema.enum)

/** Inlines primitive definitions at their use sites and keeps the named types operations reach. */
function finalize(defs: Record<string, JsonSchema>, operations: readonly Operation[]): ApiModel {
  const inline = (node: unknown, seen: readonly string[] = []): unknown => {
    if (Array.isArray(node)) return node.map(item => inline(item, seen))
    if (!node || typeof node !== 'object') return node
    const name = refName(node as JsonSchema)
    if (name && defs[name] && isPrimitive(defs[name]) && !seen.includes(name)) {
      const { $ref: _, ...rest } = node as JsonSchema
      return { ...inline(defs[name], [...seen, name]) as JsonSchema, ...rest }
    }
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, inline(value, seen)]))
  }
  const schema = (value: JsonSchema | undefined) => value && inline(value) as JsonSchema
  const param = (value: Parameter): Parameter => ({ ...value, schema: schema(value.schema)! })
  const resolved = operations.map((op): Operation => ({
    ...op,
    pathParams: op.pathParams.map(param),
    queryParams: op.queryParams.map(param),
    ...(op.body ? { body: schema(op.body) } : {}),
    ...(op.response ? { response: schema(op.response) } : {}),
    ...(op.events ? { events: schema(op.events) } : {}),
  }))
  const kept: Record<string, JsonSchema> = {}
  const pending = ['ApiError']
  const collect = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(collect)
    if (!node || typeof node !== 'object') return
    const name = refName(node as JsonSchema)
    if (name) pending.push(name)
    Object.values(node).forEach(collect)
  }
  collect(resolved)
  while (pending.length > 0) {
    const name = pending.pop()!
    if (kept[name] || !defs[name]) continue
    kept[name] = inline(defs[name], [name]) as JsonSchema
    collect(kept[name])
  }
  const components = Object.fromEntries(Object.keys(kept).sort().map(name => [name, kept[name]!]))
  return { components, operations: resolved }
}

/** The OpenAPI 3.1 document published as core/api/openapi.json. */
export function openApiDocument(model: ApiModel): JsonSchema {
  const paths: Record<string, Record<string, unknown>> = {}
  const parameter = (location: 'path' | 'query') => (param: Parameter) =>
    ({ name: param.name, in: location, required: param.required, schema: param.schema })
  for (const op of model.operations) {
    const content: Record<string, unknown> = {}
    if (op.response) content['application/json'] = { schema: op.response }
    if (op.events) content['text/event-stream'] = { schema: op.events }
    paths[op.path] ??= {}
    paths[op.path]![op.method.toLowerCase()] = {
      operationId: op.operationId,
      summary: op.summary,
      tags: [op.tag],
      ...(op.pathParams.length + op.queryParams.length > 0
        ? { parameters: [...op.pathParams.map(parameter('path')), ...op.queryParams.map(parameter('query'))] }
        : {}),
      ...(op.body ? { requestBody: { required: true, content: { 'application/json': { schema: op.body } } } } : {}),
      responses: {
        [String(op.status)]: { description: op.summary, content },
        default: { description: 'Error', content: { 'application/json': { schema: { $ref: COMPONENT_REF + 'ApiError' } } } },
      },
    }
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'SupaMec Core API',
      version: '1',
      description: 'Local Core API on 127.0.0.1. Authenticate with `X-MEC-Token` or `Authorization: Bearer`. '
        + 'Server-sent event schemas are unions of `{ type, data }`: each event is framed as `event: <type>` and `data: <JSON of data>`.',
    },
    servers: [{ url: 'http://127.0.0.1:8766' }],
    security: [{ token: [] }],
    paths: Object.fromEntries(Object.keys(paths).sort().map(path => [path, paths[path]])),
    components: {
      schemas: model.components,
      securitySchemes: { token: { type: 'apiKey', in: 'header', name: 'X-MEC-Token' } },
    },
  }
}
