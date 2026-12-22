// Check the language boundary shared by Web and SwiftUI, including call sites outside the original shell.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { messagesFor } from '../../clients/supamec-web/public/i18n.js'

const root = fileURLToPath(new URL('../../clients/', import.meta.url))
const desktop = join(root, 'supamec-mac/Sources')
const web = join(root, 'supamec-web/public')
const { zh, en } = messagesFor('')
const resources = JSON.parse(readFileSync(join(desktop, 'SupaMecClient/Resources/SessionResources.json'), 'utf8'))
assert.deepEqual(resources.messages, { zh, en })
assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
function verifyMessages() {
  const problems = new Set()
  const variables = value => [...new Set(value.match(/\{[a-zA-Z]\w*\}/gu))].sort().join()
  for (const key of Object.keys(zh)) {
    if (variables(en[key]) !== variables(zh[key])) problems.add(`Placeholders: ${key}`)
    if (/^(?:web\d|mac\w+\d)_/u.test(key)) problems.add(`Scratch key: ${key}`)
  }
  const used = new Set()
  for (const [dir, suffix, pattern] of [
    [web, '.js', /\bt\(\s*['"]([a-zA-Z0-9_.-]+)['"]\s*[,)]/gu],
    [desktop, '.swift', /\bsessionText\(\s*"([a-zA-Z0-9_.-]+)"\s*[,)]/gu],
  ]) {
    for (const relative of readdirSync(dir, { recursive: true })) {
      if (!relative.endsWith(suffix)) continue
      const contents = readFileSync(join(dir, relative), 'utf8')
      for (const [, key] of contents.matchAll(pattern)) {
        if (!Object.hasOwn(zh, key)) problems.add(`Missing: ${relative} — ${key}`)
        used.add(key)
      }
    }
  }
  console.log('Bilingual messages', Object.keys(zh).length, 'distinct literal references', used.size)
  for (const problem of problems) console.log(problem)
  assert.equal(problems.size, 0)
  console.log('PASS placeholders, direct UI references and packaged resources.')
}

verifyMessages()
