import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { catalogScenarioSchema, type CatalogScenario, type ScenarioManifest } from './scenario-manifest.ts'
import type { StoredGrant } from './installed-scenario.ts'

const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

const previousProtocol = 'supamec.app.v1'
const dataDefaults = {
  protocol: 'supamec.scenario.v1', trust: 'data',
  sources: { reads: [], brings: [] },
  sessions: [{ kind: 'app', unit: 'per-installation', surface: 'builtin:feed' }],
  tools: { mcp: [] }, actions: [], automations: [], skills: [],
} satisfies Partial<ScenarioManifest>

// Reconstruct the exact bytes originally approved. New capabilities cannot inherit that digest.
function originalApproval(manifest: CatalogScenario) {
  const { id, name, author, version, description, sources: { observation, ...sources }, assistants,
    memory, acceptance, maxRunsPerHour, learning, workflow, ...declarations } = manifest
  if (!isDeepStrictEqual({ ...declarations, sources }, dataDefaults)) throw new Error('Changed application authority')
  return {
    protocol: previousProtocol, id, name, author, version, description,
    source: observation, agents: assistants,
    ...(memory && { memory }), ...(acceptance && { acceptance }), ...(maxRunsPerHour && { maxRunsPerHour }),
    ...(learning && { learning }), ...(workflow && { workflow }),
  }
}

const previousRecord = z.object({
  installation: z.string().uuid(), digest, enabled: z.boolean(), producerHash: digest.optional(),
  manifest: z.object({ protocol: z.literal(previousProtocol) }).passthrough(),
}).strict()

export function upgradeInstalledGrant(id: string, value: unknown): StoredGrant | undefined {
  const previous = previousRecord.safeParse(value)
  if (!previous.success) return
  const { manifest: snapshot, ...grant } = previous.data
  const { source, agents, ...fields } = snapshot
  const manifest = catalogScenarioSchema.parse({
    ...fields, ...dataDefaults, sources: { ...dataDefaults.sources, observation: source }, assistants: agents,
  })
  const original = originalApproval(manifest)
  if (manifest.id !== id || fingerprint(original) !== grant.digest || !isDeepStrictEqual(value, { ...grant, manifest: original })) {
    throw new Error('Invalid application snapshot')
  }
  return { ...grant, manifest }
}
