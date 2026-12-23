import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { messagesFor } from '../../clients/supamec-web/public/i18n.js'

const client = new URL('../../clients/supamec-mac/Sources/SupaMecClient/', import.meta.url)
const swift = ['SuperAgentProfileModal.swift', 'SuperAgentSettingsAndProfile.swift']
  .map(file => readFileSync(new URL(file, client), 'utf8')).join('\n')
const { zh, en } = messagesFor('')
function verifyPreferences() {
  const used = new Set()
  assert.doesNotMatch(swift, /"[^"\n]*\p{Script=Han}/u)
  const calls = [...swift.matchAll(/sessionText\(([^,\n)]+)(?:,\s*\[([^\]\n]+)\])?\)/g)]
  assert.equal(calls.length, swift.match(/sessionText\(/g).length)
  for (const [, choice, values = ''] of calls) {
    const keys = [...choice.matchAll(/"(\w+)"/g)].map(match => match[1])
    assert.ok(keys.length, choice)
    const supplied = [...values.matchAll(/"(\w+)":/g)].map(match => match[1]).sort()
    for (const key of keys) {
      used.add(key)
      const pair = [zh[key], en[key]]
      assert.ok(Array.isArray(pair) && pair.length === 2, key)
      for (const value of pair) {
        assert.ok(typeof value === 'string' && value.trim(), key)
        assert.deepEqual([...value.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort(), supplied, key)
        // me_short is the owner's own name when the profile has none ("我" / "Me"), drawn by the web in the same place
        // (profile-ui.js renders p.name || t('me_short')); it names a person, not a Me space.
        if (key !== 'me_short') assert.doesNotMatch(value, /\b(CLI|Runtime|Me|Agent)\b|运行时轨|「我」空间/i, key)
      }
      if (key !== 'profile_lang_zh') assert.doesNotMatch(pair[1], /\p{Script=Han}/u, key)
    }
  }
  const shortcuts = [...swift.matchAll(/\("([^"]+)", sessionText\("shortcut_(\w+)"\)\)/g)]
  assert.deepEqual(shortcuts.map(([, chord, action]) => [chord, action]), [
    ['⌘0', 'brain'], ['⌘K', 'palette'], ['⌘,', 'market'], ['⌘⇧B', 'dock'],
    ['⌘1 / ⌘2', 'desk'], ['⌘3', 'chief'], ['⌃1 – ⌃9', 'focus'],
  ])
  console.log({ calls: calls.length, labels: used.size, shortcuts: shortcuts.length })
}

verifyPreferences()
