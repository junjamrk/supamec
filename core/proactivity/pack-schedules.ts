import { createHash } from 'node:crypto'
import type { ScenarioPack } from '../pack-ports.ts'
import type { AgentSpecSyncService } from '../harness/spec-sync.ts'
import type { RoutineScheduler, RoutineState } from './routines.ts'
import { automationPlanSchema } from './automation-plan.ts'
import type { Store } from '../storage/store.ts'

/** Pack-owned schedules keep their user state and last occurrence across reinstall. */
export function packSchedules(store: Store, scheduler: RoutineScheduler, sync: AgentSpecSyncService,
  seeded: Set<string>, owner: string, activeIds: readonly string[]) {
  const db = store.rawDb

  // The legacy tables use global primary keys. Keep an existing owner's IDs intact
  // when the same device opens the database under a different owner.
  const suffix = createHash('sha256').update(owner).digest('hex').slice(0, 16)
  const latest = (id: string) => store.harness.specRevisions.latest(owner, id)?.revision
  const rememberPreset = (pack: string, id: string) => {
    db.prepare('INSERT INTO pack_preset_owners VALUES(?,?,?,?) ON CONFLICT(owner,pack,id) DO UPDATE SET revision=excluded.revision')
      .run(owner, pack, id, latest(id)!)
  }

  function suspend(pack: string) {
    for (const row of db.prepare('SELECT id FROM pack_routine_owners WHERE owner=? AND pack=? AND resume_state IS NULL').all(owner, pack)) {
      const id = String(row.id)
      const routine = scheduler.getRoutine(id)
      if (routine?.owner !== owner) continue
      db.prepare('UPDATE pack_routine_owners SET resume_state=? WHERE id=?').run(routine.state, id)
      scheduler.updateRoutine(id, { state: 'paused' })
    }
    for (const row of db.prepare('SELECT id,revision FROM pack_preset_owners WHERE owner=? AND pack=?').all(owner, pack)) {
      const id = String(row.id)
      const spec = store.harness.getAgentSpec(id)
      if (!spec || spec.owner !== owner || latest(id) !== row.revision || spec.enabled === false) continue
      const saved = store.harness.upsertAgentSpec({ ...spec, enabled: false })
      sync.syncSpecTriggers(saved)
      rememberPreset(pack, id)
    }
  }

  store.harness.runInTransaction(() => {
    for (const row of db.prepare('SELECT pack FROM pack_routine_owners WHERE owner=? UNION SELECT pack FROM pack_preset_owners WHERE owner=?').all(owner, owner)) {
      if (!activeIds.includes(String(row.pack))) suspend(String(row.pack))
    }
  })

  return (pack: ScenarioPack) => {
    store.harness.runInTransaction(() => {
      const presetIds = new Map<string,string>()
      for (const preset of pack.agentPresets ?? []) {
        if (preset.owner && preset.owner !== owner) continue
        const primary = store.harness.getAgentSpec(preset.specId, { includeDeleted: true })
        const alias = preset.specId + '.' + suffix
        const id = (primary && primary.owner !== owner) || store.harness.getAgentSpec(alias, { includeDeleted: true })?.owner === owner
          ? alias : preset.specId
        presetIds.set(preset.specId, id)
        const current = store.harness.getAgentSpec(id, { includeDeleted: true })
        const binding = db.prepare('SELECT pack,revision FROM pack_preset_owners WHERE id=?').get(id)
        if (binding && binding.pack !== pack.id) throw new Error('Agent preset is owned by another pack: ' + id)
        if (current && (current.deletedAt != null || current.owner !== owner)) continue
        if (!current || (binding && binding.revision === latest(id))) sync.publishPackPreset({ ...preset, specId: id })
        else if (!seeded.has(id)) continue // Higher priority user or workspace definition.
        rememberPreset(pack.id, id)
        seeded.delete(id)
      }
      for (const seed of pack.routines ?? []) {
        const key = seed.routineId ?? pack.id + '.' + createHash('sha256').update(seed.kind + '/' + seed.title).digest('hex').slice(0, 16)
        const primary = scheduler.getRoutine(key)
        const alias = key + '.' + suffix
        const id = (primary && primary.owner !== owner) || scheduler.getRoutine(alias)?.owner === owner ? alias : key
        const agentSpecId = seed.agentSpecId ? presetIds.get(seed.agentSpecId) ?? seed.agentSpecId : null
        if (agentSpecId && store.harness.getAgentSpec(agentSpecId)?.owner !== owner) throw new Error('No owner-scoped AgentSpec for routine: ' + key)
        const existing = scheduler.getRoutine(id)
        const binding = db.prepare('SELECT owner,pack,resume_state FROM pack_routine_owners WHERE id=?').get(id)
        if (binding && (binding.owner !== owner || binding.pack !== pack.id)) throw new Error('Routine owned by another pack: ' + id)
        if (binding && existing && existing.kind !== seed.kind) throw new Error('Use a new routine ID when changing its kind: ' + id)
        if (existing && !binding) {
          // Migrate old fixed-ID seeds only when their definition still matches.
          if (existing.owner !== owner || existing.kind !== seed.kind || existing.title !== seed.title
            || existing.scheduleExpr !== (seed.scheduleExpr ?? null) || existing.agentSpecId !== agentSpecId
            || JSON.stringify(existing.match) !== JSON.stringify(seed.match ?? null)) continue
        }
        const plan = seed.plan ? automationPlanSchema.parse(seed.plan)
          : seed.agentSpecId && presetIds.has(seed.agentSpecId) ? automationPlanSchema.parse({
            origin: 'pack', instructions: typeof seed.match?.prompt === 'string' ? seed.match.prompt : seed.title,
            runsIn: { kind: 'new' }, resultsTo: { session: true, briefing: true }, silentWhenIdle: true,
          }) : undefined
        if (plan && (plan.origin !== 'pack' || plan.resultsTo.chat || plan.runsIn.kind !== 'new' ||
            !seed.agentSpecId || !presetIds.has(seed.agentSpecId))) throw Error('Invalid pack-owned automation')
        const definition = {
          title: seed.title, scheduleExpr: seed.scheduleExpr ?? null, match: seed.match ?? null, agentSpecId, plan,
        }
        const state = (binding?.resume_state as RoutineState | undefined) ?? existing?.state ?? (seed.enabled === false ? 'paused' : 'active')
        if (!existing) scheduler.createRoutine({ routineId: id, owner, kind: seed.kind, ...definition, state })
        else scheduler.updateRoutine(id, { ...definition, state })
        db.prepare('INSERT INTO pack_routine_owners VALUES(?,?,?,NULL) ON CONFLICT(owner,pack,id) DO UPDATE SET resume_state=NULL')
          .run(owner, pack.id, id)
      }
    })
    return (uninstall: boolean) => { if (uninstall) store.harness.runInTransaction(() => suspend(pack.id)) }
  }
}
