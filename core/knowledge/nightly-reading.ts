import { z } from 'zod'
import { streamSchema, type Ref } from '../domain.ts'
import type { ChatModelPort } from '../ports.ts'
import type { UnavailableReason } from '../reading/models.ts'
import type { Store } from '../storage/store.ts'
import { aceReflectorOutputSchema } from './curator/schemas.ts'
import { dreamEvidence } from './dream-helpers.ts'
import { isFirstPartyDreamModel, type RunDreamInput } from './dream-types.ts'
import type { DualBrainKB } from './dual-brain.ts'
import { maintenanceKey, maintenanceReceipt } from './maintenance.ts'
import type { BrainKind, SensitivityLevel } from './trust.ts'
import { nightlyScope } from './nightly-scope.ts'

export type NightlyReading = { streamSensitivity?: (stream: Ref) => SensitivityLevel }
type Evidence = Awaited<ReturnType<typeof dreamEvidence>>
type Host = { store: Store; dualBrain: DualBrainKB; nightlyReading?: NightlyReading }
type NightlyPort = ChatModelPort & { firstParty?: boolean }
const textOutput = z.object({ text: z.string().trim().min(1).max(16_000) }).strict()
type Answer = z.input<typeof aceReflectorOutputSchema> | z.infer<typeof textOutput>

function fingerprint({ bundle, existingPages }: Evidence, processed = new Set<string>()) {
  // Index timestamps and journal entries describe the last pass, not new owner evidence.
  const pages = existingPages.map(p => [p.slug, p.title, p.compiledTruth, p.trustTag, p.sensitivity])
    .sort(([a], [b]) => String(a).localeCompare(String(b)))
  return maintenanceKey({
    pages, ...bundle,
    learningSignals: bundle.learningSignals.filter(s => !processed.has(s.signalId)),
    harnessTrajectories: bundle.harnessTrajectories.filter(s => !processed.has(s.signalId)),
  })
}

export async function prepareNightly(host: Host, brain: BrainKind, input: RunDreamInput, now: number) {
  const { store, dualBrain } = host
  const nightlyReading = input.reader ?? host.nightlyReading
  const reader = () => input.reader?.models ?? store.context.services.readingModels
  const { owner } = input
  const scope = nightlyScope(store, owner, brain, nightlyReading?.streamSensitivity, now)
  const details = { store, dualBrain, owner, scope, streamSensitivity: nightlyReading?.streamSensitivity }
  const evidence = await dreamEvidence(details, brain)
  const report = maintenanceReceipt(store, owner, 'nightly:' + brain)
  const key = fingerprint(evidence)
  const skip = () => ({ evidence, scope, model: null, allowed: () => false, finish: async (_processed: readonly string[] = []) => {} })
  if (!evidence.hasSignalData && report.reason) report.save(key, null, now)
  const nothingNew = !evidence.hasSignalData || (!report.reason && report.matches(key))

  // The product uses the designated reader. An embedded caller may supply its own isolated port.
  const models = reader()
  const target = nightlyReading && models?.describe()
  const fallbackAgentPort = input.modelPort
    ?? ((store.context.services as { modelRouter?: NightlyPort }).modelRouter)
  const attempt = maintenanceKey([key, target?.judge, target?.available, fallbackAgentPort?.model ?? null])
  if (report.blocked(attempt)) return skip()
  let blocked = false
  const defer = (reason: UnavailableReason) => {
    blocked = true
    if (!nothingNew) report.save(attempt, reason, now)
    return skip()
  }
  const allowed = () => !blocked && scope.current() && !store.knowledgeJournal.isMemoryPaused(owner).paused &&
    input.stillAllowed?.() !== false && (!nightlyReading || (reader() === models &&
      models?.describe()?.judge === target?.judge && (brain === 'private' || evidence.bundle.recentEvents.every(row => {
        const ref = streamSchema.safeParse(row.stream)
        return !ref.success || nightlyReading.streamSensitivity?.(ref.data) !== 'l4'
      }))))
  const finish = async (processed: readonly string[] = []) => {
    if (!allowed()) return
    // The brain lock is still held. Include this pass's page edits but never consume events
    // or signals that arrived during the network call.
    const after = await dreamEvidence(details, brain)
    report.save(fingerprint({ ...evidence, existingPages: after.existingPages }, new Set(processed)), null, now)
  }
  // Pages may have nothing new to learn while recorded work still does: each session's end already files its own
  // lessons. The skill step therefore keeps the reader and its own permission.
  const forSkills = (model: NightlyPort | null | undefined) => ({ ...skip(), skills: { model, allowed } })
  const ready = (model: NightlyPort | null | undefined) => nothingNew ? forSkills(model)
    : { evidence, scope, model, allowed, finish, skills: { model, allowed } }
  if (!nightlyReading) return ready(input.modelPort)
  if (!models || !target || !target.available) {
    if (fallbackAgentPort && allowed()) {
      if (brain === 'private' && (!fallbackAgentPort.firstParty || !isFirstPartyDreamModel(fallbackAgentPort, store.context.packRegistry.allFirstPartyModelPrefixes()))) {
        return defer('privacy')
      }
      return ready(fallbackAgentPort)
    }
    return defer('no_reading_source')
  }
  if (!allowed()) return defer('permission')
  const model: NightlyPort = {
    model: target.choice.model, firstParty: target.local,
    async turn(request) {
      if (!allowed() || request.tools.length) {
        defer('permission')
        throw Error('Nightly reading unavailable')
      }
      const started = Date.now()
      const primary = request.usageContext?.purpose === 'nightly'
      const response = await models.extract<Answer>({
        purpose: request.usageContext?.purpose ?? 'skill_review', stage: 'digest',
        output: primary ? aceReflectorOutputSchema : textOutput,
        tokens: primary ? 4096 : 2048, evidence: request.messages,
        instruction: primary ? request.instructions :
          request.instructions + '\nEncode the entire requested answer as a string in the JSON field text.',
      }, {
        source: 'nightly', session: brain, lane: 'live', routineRun: input.routineRun,
        signal: request.signal ?? request.abortSignal, stillAllowed: allowed,
        sensitivity: brain === 'private' ? 'l4' : request.sensitivity,
      })
      if (response.status === 'unavailable') {
        defer(response.reason)
        throw Error('Nightly reading unavailable')
      }
      const { input: inputTokens, output: outputTokens, cached: cachedInputTokens } = response.usage
      return {
        text: 'text' in response.answers ? response.answers.text : JSON.stringify(response.answers),
        model: response.usage.model, toolCalls: [], latencyMs: Date.now() - started,
        usage: { inputTokens, outputTokens, cachedInputTokens, totalTokens: inputTokens + outputTokens },
      }
    },
  }
  if (brain === 'private' && (!target.local || !isFirstPartyDreamModel(model, store.context.packRegistry.allFirstPartyModelPrefixes()))) {
    return defer('privacy')
  }
  return ready(model)
}
