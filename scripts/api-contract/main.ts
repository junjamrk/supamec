// Generates the API contract artifacts from the `defineRoute` exports in core/.
//   node scripts/api-contract/main.ts            write openapi.json and the Swift and TypeScript clients
//   node scripts/api-contract/main.ts --check    fail when any generated file is stale
//   node scripts/api-contract/main.ts --dry-run  validate and summarize without writing
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { discover } from './discover.ts'
import { buildModel, openApiDocument } from './openapi.ts'
import { swiftFiles, SWIFT_DIR } from './swift.ts'
import { typescriptFiles, TS_DIR } from './typescript.ts'

const OPENAPI_PATH = 'core/api/openapi.json'

async function main(): Promise<void> {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const flags = new Set(process.argv.slice(2))
  const model = buildModel(await discover(root))
  const generated = new Map<string, string>([
    [OPENAPI_PATH, JSON.stringify(openApiDocument(model), null, 2) + '\n'],
    ...swiftFiles(model),
    ...typescriptFiles(model),
  ])
  const owned = [SWIFT_DIR, TS_DIR].flatMap(dir => existsSync(join(root, dir))
    ? readdirSync(join(root, dir)).filter(name => name.endsWith('.gen.swift') || name.endsWith('.gen.ts')).map(name => join(dir, name))
    : [])
  const stale = [
    ...[...generated].filter(([path, content]) => !existsSync(join(root, path)) || readFileSync(join(root, path), 'utf8') !== content).map(([path]) => path),
    ...owned.filter(path => !generated.has(path)),
  ]
  const summary = `${model.operations.length} operations, ${Object.keys(model.components).length} named schemas`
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
  console.log(`api-contract: ${summary}; wrote ${stale.length} file(s) under ${[OPENAPI_PATH, SWIFT_DIR, TS_DIR].map(p => relative('.', p)).join(', ')}`)
}

await main()
