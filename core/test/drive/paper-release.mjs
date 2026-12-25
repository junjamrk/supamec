import assert from 'node:assert/strict'
import { mkdtempSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { buildPaperDesk } from '../../../apps/paper-desk/prepare.mjs'
import { generateAppKeys, packApp, syncApp, verifyAppRelease } from '../../../core/extensions/app-distribution.ts'

export async function stagePaperDesk(root, stateDir) {
  const dir = mkdtempSync(join(root, 'publisher-'))
  const key = join(dir, 'local')
  const draft = join(dir, 'paper-desk.json')
  const release = join(dir, 'paper-desk.signed.json')
  buildPaperDesk(draft)
  const { publisher } = generateAppKeys(key)
  try {
    const packed = packApp(draft, key + '.key', release)
    assert.equal(packed.publisher, publisher)
    assert.deepEqual(await verifyAppRelease(release, key + '.pub'), packed)
    assert.deepEqual(await syncApp(stateDir, release, key + '.pub', 'paper-desk'), packed)
  } finally {
    unlinkSync(key + '.key')
  }
}
