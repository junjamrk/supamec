// Generates the Swift client from the `defineRoute` exports in core/: the operations the Mac app calls and the types it names.
//   node scripts/api-contract/main.ts            write the Swift client
//   node scripts/api-contract/main.ts --check    fail when any generated file is stale
//   node scripts/api-contract/main.ts --dry-run  validate and summarize without writing
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { discover } from './discover.ts'
import { buildModel, type ApiModel } from './openapi.ts'
import { references } from './schema-walk.ts'
import { swiftFiles, SWIFT_DIR } from './swift.ts'

const MAC_DIR = 'clients/supamec-mac'

/** Keeps the operations called as `CoreAPI.<name>`, the schemas they need, and those hand-written Swift names itself. */
function usedByMac(root: string, model: ApiModel): ApiModel {
  const swift = ['Sources', 'Tests', 'host'].flatMap(dir => readdirSync(join(root, MAC_DIR, dir), { recursive: true, encoding: 'utf8' })
    .filter(path => path.endsWith('.swift') && !path.endsWith('.gen.swift'))
    .map(path => readFileSync(join(root, MAC_DIR, dir, path), 'utf8'))).join('\n')
  const called = new Set([...swift.matchAll(/\bCoreAPI\.(\w+)/gu)].map(match => match[1]!))
  const named = new Set(swift.match(/\w+/gu))
  // A hand-written type of the same name is the one the app means.
  for (const [, name] of swift.matchAll(/^(?:public |final )*(?:struct|enum|class|typealias) (\w+)/gmu)) named.delete(name)
  const operations = model.operations.filter(op => called.has(op.operationId))
  const kept = new Set<string>()
  const pending = references(operations, ['ApiError', ...Object.keys(model.components).filter(name => named.has(name))])
  while (pending.length > 0) {
    const name = pending.pop()!
    if (kept.has(name)) continue
    kept.add(name)
    references(model.components[name], pending)
  }
  return { operations, components: Object.fromEntries(Object.entries(model.components).filter(([name]) => kept.has(name))) }
}

async function main(): Promise<void> {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const flags = new Set(process.argv.slice(2))
  const model = buildModel(await discover(root))
  const used = usedByMac(root, model)
  const generated = new Map<string, string>(swiftFiles(used))
  const owned = existsSync(join(root, SWIFT_DIR))
    ? readdirSync(join(root, SWIFT_DIR)).filter(name => name.endsWith('.gen.swift')).map(name => join(SWIFT_DIR, name))
    : []
  const stale = [
    ...[...generated].filter(([path, content]) => !existsSync(join(root, path)) || readFileSync(join(root, path), 'utf8') !== content).map(([path]) => path),
    ...owned.filter(path => !generated.has(path)),
  ]
  const summary = `${model.operations.length} operations; Swift for ${used.operations.length} of them and ${Object.keys(used.components).length} named schemas`
  if (flags.has('--dry-run')) {
    console.log(`api-contract: ${summary}; ${stale.length} file(s) would change`)
    return
  }
  if (flags.has('--check')) {
    if (stale.length === 0) return
    console.error(`api-contract: generated files are stale. Run \`npm run api:contract\`.\n${stale.map(path => '  ' + path).join('\n')}`)
    process.exitCode = 1
    return
  }
  for (const path of owned) if (!generated.has(path)) rmSync(join(root, path))
  for (const [path, content] of generated) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  console.log(`api-contract: ${summary}; wrote ${stale.length} file(s) under ${SWIFT_DIR}`)
}

await main()
