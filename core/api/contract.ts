// The HTTP contract. Every route is a `defineRoute` export; `npm run api:contract`
// discovers those exports and generates openapi.json plus the Swift and TypeScript clients.
import type { ServerResponse } from 'node:http'
import { z } from 'zod'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface RouteSpec {
  readonly method: HttpMethod
  /** OpenAPI path template, e.g. `/api/harness/runs/{runId}`. */
  readonly path: `/api/${string}`
  readonly summary: string
  readonly params?: z.AnyZodObject
  readonly query?: z.AnyZodObject
  readonly body?: z.ZodTypeAny
  /** JSON body of the success response. */
  readonly response?: z.ZodTypeAny
  readonly status?: 200 | 201 | 202
  /** Server-sent events, built with `sseEvents`. */
  readonly events?: SseEventsSchema
}

export class Route<S extends RouteSpec = RouteSpec> {
  readonly spec: S
  constructor(spec: S) { this.spec = spec }
}

export function defineRoute<const S extends RouteSpec>(spec: S): Route<S> {
  return new Route(spec)
}

type Spec<R> = R extends Route<infer S> ? S : never
export type RouteBody<R> = Spec<R>['body'] extends z.ZodTypeAny ? z.output<Spec<R>['body']> : never
export type RouteQuery<R> = Spec<R>['query'] extends z.AnyZodObject ? z.output<Spec<R>['query']> : never
export type RouteResponse<R> = Spec<R>['response'] extends z.ZodTypeAny ? z.input<Spec<R>['response']> : never
export type RouteEvent<R> = Spec<R>['events'] extends SseEventsSchema ? z.input<Spec<R>['events']> : never

export type SseEventsSchema = z.ZodDiscriminatedUnion<'type', [SseEventSchema, ...SseEventSchema[]]>
type SseEventSchema = z.ZodObject<{ type: z.ZodLiteral<string>, data: z.ZodTypeAny }>
type SseEventVariant<K extends string, D extends z.ZodTypeAny> = z.ZodObject<{ type: z.ZodLiteral<K>, data: D }>
type SseVariants<M extends Record<string, z.ZodTypeAny>> = { [K in keyof M & string]: SseEventVariant<K, M[K]> }[keyof M & string]

/**
 * A discriminated union of server-sent events. On the wire each event is
 * `event: <name>` followed by `data: <JSON of the payload>`.
 */
export function sseEvents<const M extends Record<string, z.ZodTypeAny>>(payloads: M): z.ZodDiscriminatedUnion<'type', [SseVariants<M>, ...SseVariants<M>[]]> {
  const variants = Object.entries(payloads).map(([type, data]) => z.object({ type: z.literal(type), data }))
  if (variants.length === 0) throw new TypeError('sseEvents needs at least one event')
  return z.discriminatedUnion('type', variants as unknown as [SseVariants<M>, ...SseVariants<M>[]])
}

/** Error body shared by every non-2xx response. */
export const apiErrorSchema = z.object({
  error: z.string(),
  code: z.string().optional(),
  /** Missing permission scope, when access was refused for one. */
  scope: z.string().optional(),
}).passthrough()

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }

/** Sends the route's success response. The value is checked against the response schema at compile time. */
export function reply<R extends Route>(res: ServerResponse, route: R, value: RouteResponse<R>, headers?: Record<string, string>): void {
  res.writeHead(route.spec.status ?? 200, headers ? { ...headers, ...JSON_HEADERS } : JSON_HEADERS)
  res.end(JSON.stringify(value))
}

/** Starts the route's event stream and returns a writer typed by its event union. */
export function openEventStream<R extends Route>(res: ServerResponse, _route: R, headers: Record<string, string> = {}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', ...headers })
  return eventWriter<R>(res)
}

/** Formats events of a route for a response whose headers were already written. */
export function eventWriter<R extends Route>(res: Pick<ServerResponse, 'write'>) {
  return (event: RouteEvent<R>, id?: number | string): boolean => res.write(sseFrame(event, id))
}

export function sseFrame(event: { type: string, data?: unknown }, id?: number | string): string {
  const idLine = id === undefined ? '' : `id: ${id}\n`
  const data = event.data === null || event.data === undefined ? '' : JSON.stringify(event.data)
  return `${idLine}event: ${event.type}\ndata: ${data}\n\n`
}
