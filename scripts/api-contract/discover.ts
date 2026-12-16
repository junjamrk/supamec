import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { Route } from '../../core/api/contract.ts'

export interface DiscoveredRoute {
  readonly operationId: string
  readonly route: Route
  readonly module: string
}

export interface Contract {
  readonly routes: readonly DiscoveredRoute[]
  /** Exported schemas become named components; the export name minus `Schema` is the type name. */
  readonly names: ReadonlyMap<z.ZodTypeAny, string>
}

const SHARED_SCHEMA_MODULES = ['core/api/schemas.ts', 'core/domain.ts']

function routeModules(root: string): string[] {
  const found: string[] = []
  const stack = [join(root, 'core')]
  while (stack.length > 0) {
    const dir = stack.pop()!
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'test' && entry.name !== 'node_modules') stack.push(path)
      } else if (entry.name.endsWith('.ts') && readFileSync(path, 'utf8').includes('defineRoute(')) {
        found.push(relative(root, path))
      }
    }
  }
  return found.filter(path => path !== 'core/api/contract.ts').sort()
}

export function typeName(exportName: string): string {
  const base = exportName.replace(/Schema$/u, '')
  return base.charAt(0).toUpperCase() + base.slice(1)
}

export async function discover(root: string): Promise<Contract> {
  const routes: DiscoveredRoute[] = []
  const names = new Map<z.ZodTypeAny, string>()
  const owners = new Map<string, string>()
  for (const module of [...SHARED_SCHEMA_MODULES, ...routeModules(root)]) {
    const exports: Record<string, unknown> = await import(pathToFileURL(join(root, module)).href)
    for (const [exportName, value] of Object.entries(exports).sort(([a], [b]) => a.localeCompare(b))) {
      if (value instanceof Route) {
        routes.push({ operationId: exportName, route: value, module })
      } else if (value instanceof z.ZodType && !names.has(value)) {
        const name = typeName(exportName)
        const owner = owners.get(name)
        if (owner) throw new Error(`Schema name ${name} is exported by both ${owner} and ${module}; rename one export.`)
        owners.set(name, module)
        names.set(value, name)
      }
    }
  }
  validate(routes)
  return { routes: routes.sort((a, b) => a.operationId.localeCompare(b.operationId)), names }
}

function validate(routes: readonly DiscoveredRoute[]): void {
  const problems: string[] = []
  const ids = new Map<string, string>()
  const endpoints = new Map<string, string>()
  for (const { operationId, route, module } of routes) {
    const where = `${module}:${operationId}`
    const { method, path, params, body, response, events } = route.spec
    const previousId = ids.get(operationId)
    if (previousId) problems.push(`${where}: operation name also exported by ${previousId}`)
    ids.set(operationId, where)
    const endpoint = `${method} ${path}`
    const previousEndpoint = endpoints.get(endpoint)
    if (previousEndpoint) problems.push(`${where}: ${endpoint} is also declared by ${previousEndpoint}`)
    endpoints.set(endpoint, where)
    if (!response && !events) problems.push(`${where}: declare a response or events schema`)
    if (body && method === 'GET') problems.push(`${where}: GET routes cannot declare a body`)
    const templateParams = [...path.matchAll(/\{([^}]+)\}/gu)].map(match => match[1]!)
    for (const key of Object.keys(params?.shape ?? {})) {
      if (!templateParams.includes(key)) problems.push(`${where}: param ${key} is not in ${path}`)
    }
  }
  if (problems.length > 0) throw new Error(`Invalid API contract:\n${problems.join('\n')}`)
}
