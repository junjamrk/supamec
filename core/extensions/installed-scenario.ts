import { createHash } from 'node:crypto'
import { z } from 'zod'
import { catalogScenarioSchema, type CatalogScenario } from './scenario-manifest.ts'

const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const record = z.object({
  manifest: catalogScenarioSchema, installation: z.string().uuid(), digest,
  enabled: z.boolean(), producerHash: digest.optional(),
}).strict()
const file = record.extend({ binding: digest })
export type StoredGrant = z.infer<typeof record>
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// A receipt can predate a schema migration. Preserve its grant scope only for the exact approved content.
export function offerDigest(manifest: CatalogScenario, installed?: StoredGrant) {
  const current = fingerprint(manifest)
  return installed && fingerprint(installed.manifest) === current ? installed.digest : current
}

export function encodeGrant(grant: StoredGrant) {
  const { manifest, digest, installation } = grant
  return { ...grant, binding: fingerprint([installation, digest, manifest]) }
}

export function installedGrant(id: string, value: unknown): StoredGrant {
  const { binding, ...grant } = file.parse(value)
  if (grant.manifest.id !== id || encodeGrant(grant).binding !== binding) throw new Error('Damaged app grant')
  return grant
}
