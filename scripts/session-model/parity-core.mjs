// The demo state for the step-2 pixel comparison (visual-server.mjs). It starts from what a real demo Core
// answered (parity-core.json, recorded with `visual-server.mjs --web=… --record=…`, local paths scrubbed) and
// changes only content, so the product's own bootstrap and views render the prototype's fixture content
// (clients/supamec-web/prototype/{fixture.json,fixture-desk-api.js,sessions.js}). Every response is parsed with
// Core's route contract when the server starts, so a shape the client no longer gets from Core fails loudly.
import { readFileSync } from 'node:fs'
import { work } from './parity/work.mjs'
import { assistants } from './parity/assistants.mjs'
import { brain } from './parity/brain.mjs'
import { settings } from './parity/settings.mjs'
import { rooms } from './parity/rooms.mjs'
import { desk } from './parity/desk.mjs'
import { code } from './parity/code.mjs'
import { english } from './parity/english.mjs'
import { coreDerived } from './parity/core-derived.mjs'

/** The owner's profile lives in the browser (public/data/local-state.js); the demo owner's matches prototype/fixture.json me.profile. */
export const localState = { key: 'supamec.web.local.v2.session-demo-owner', value: { profile: { avatarColor: '#17634e' } } }

/** `lang` 'en' serves the demo's English content (parity/english.mjs); the client itself never translates Core's text. */
export function parityResponses(lang = 'zh') {
  const r = JSON.parse(readFileSync(new URL('./parity-core.json', import.meta.url), 'utf8'))
  for (const apply of [work, assistants, brain, settings, rooms, desk, code, coreDerived]) apply(r)
  if (lang === 'en') english(r)
  return r
}
