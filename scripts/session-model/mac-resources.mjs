import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { catalogLabels, messagesFor } from '../../clients/supamec-web/public/i18n.js'
import { PICTURES } from '../../clients/supamec-web/public/data/pictures.js'

const output = new URL('../../clients/supamec-mac/Sources/SupaMecClient/Resources/SessionResources.json', import.meta.url)
const bridge = readFileSync(new URL('../../clients/supamec-web/public/app-bridge.js', import.meta.url), 'utf8')
const messages = messagesFor('')
const compiled = JSON.stringify({
  messages, catalog: Object.fromEntries(catalogLabels),
  bridge: bridge.replace(/^export (?=(function|class) )/gm, ''),
}) + '\n'
if (process.argv.includes('--check')) {
  // The web never requests a picture it is not told ships; keep the list equal to the folder both clients ship.
  const shipped = readdirSync(new URL('../../clients/supamec-mac/Resources/assets', import.meta.url)).filter(name => name.endsWith('.png')).map(name => name.slice(0, -4))
  assert.deepEqual([...PICTURES].sort(), shipped.sort(), 'public/data/pictures.js differs from clients/supamec-mac/Resources/assets')
  if (readFileSync(output, 'utf8') !== compiled) {
    console.error('The desktop messages or sandbox bridge changed. Run npm run session:resources.')
    process.exitCode = 1
  }
} else {
  writeFileSync(output, compiled)
}
