import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'

test('G16 供其他语言使用的清单只列出可显示的应用界面', () => {
  const schema = JSON.parse(execFileSync(process.execPath, ['examples/local-app/schema.mjs', 'manifest'], {encoding: 'utf8'}))
  const surfaces = Object.fromEntries(schema.anyOf.map(({properties: p}) => [p.trust.const, p.sessions.items.properties.surface]))
  console.log('其他语言收到的可选应用界面', JSON.stringify(surfaces))
  for (const trust of ['data', 'declarative']) {
    assert.deepEqual(surfaces[trust], {type: 'string', enum: ['builtin:feed', 'builtin:review']})
  }
  const resource = new RegExp(surfaces['sandboxed-ui'].pattern)
  assert(resource.test('ui://demo/index.html'))
  for (const name of ['board', 'table', 'page', 'canvas']) assert(!resource.test('builtin:' + name))
})
