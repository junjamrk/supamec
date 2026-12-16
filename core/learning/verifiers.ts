import { evidenceId, outcomeEvidenceSchema, type OutcomeEvidence } from '../evidence/outcome.ts'

/**
 * Maps a task/loop kind to the host checks that can produce machine evidence for it.
 * A kind with no mapping, or a mapping whose probes the host did not supply, yields no
 * evidence at all: the learner then abstains instead of inventing a success.
 */
export type VerifierProbeName = 'readBack' | 'commit' | 'diff' | 'rerunTests' | 'reviewState' | 'followUp'

export interface VerificationTarget {
  /** Task or loop kind, e.g. `code_change`, `outbound_message`, `pr_review`, `calendar_event`. */
  kind: string
  /** Loop, run or intent the evidence is about. */
  subject: string
  /** Where the work landed: worktree path, repo ref, channel ref, calendar id. */
  reference?: string
  branch?: string
  /** Host-owned test command. A command chosen by the executor is not evidence. */
  testCommand?: string
  workDir?: string
  /** Rare id shared by the outbound message and any counterpart follow-up. */
  anchor?: string
  since?: number
}

export interface VerifierProbes {
  readBack?(target: VerificationTarget): Promise<{ reference: string, version: string } | null>
  commit?(target: VerificationTarget): Promise<{ sha: string, branch?: string, diffIdentity?: string } | null>
  diff?(target: VerificationTarget): Promise<{ diffIdentity: string, files: readonly string[] } | null>
  rerunTests?(target: VerificationTarget): Promise<{ command: string, exitCode: number, sha?: string } | null>
  reviewState?(target: VerificationTarget): Promise<{
    state: 'approved' | 'changes_requested' | 'merged' | 'closed', reviewer?: string,
  } | null>
  followUp?(target: VerificationTarget): Promise<{ eventId: string, anchor: string } | null>
}

const DEFAULT_PLAN: Readonly<Record<string, readonly VerifierProbeName[]>> = Object.freeze({
  code_change: ['commit', 'diff', 'rerunTests'],
  code_review: ['reviewState'],
  pr_review: ['reviewState'],
  outbound_message: ['readBack', 'followUp'],
  calendar_event: ['readBack'],
  document_edit: ['readBack'],
})

export interface VerifierRegistryOptions {
  probes: VerifierProbes
  /** Extra or overriding kind -> probe plans for hosts with their own task kinds. */
  plan?: Readonly<Record<string, readonly VerifierProbeName[]>>
  nowMs?: () => number
  onProbeError?: (probe: VerifierProbeName, error: unknown) => void
}

export interface VerifierRegistry {
  /** Kinds this host can actually check, i.e. planned kinds with at least one available probe. */
  verifiableKinds(): string[]
  verify(target: VerificationTarget): Promise<OutcomeEvidence[]>
}

export function createVerifierRegistry(options: VerifierRegistryOptions): VerifierRegistry {
  const plan = { ...DEFAULT_PLAN, ...(options.plan ?? {}) }
  const probes = options.probes
  const now = options.nowMs ?? (() => Date.now())

  const available = (name: VerifierProbeName) => typeof probes[name] === 'function'

  async function collect(name: VerifierProbeName, target: VerificationTarget, at: number): Promise<OutcomeEvidence | null> {
    const common = { subject: target.subject, observedAt: at }
    try {
      switch (name) {
        case 'readBack': {
          const hit = await probes.readBack?.(target)
          return hit ? { kind: 'read_back', ...common, source: hit.reference, reference: hit.reference, version: hit.version } : null
        }
        case 'commit': {
          const hit = await probes.commit?.(target)
          if (!hit) return null
          return {
            kind: 'commit', ...common, source: `commit:${hit.sha}`, sha: hit.sha,
            ...(hit.branch ? { branch: hit.branch } : {}),
            ...(hit.diffIdentity ? { diffIdentity: hit.diffIdentity } : {}),
          }
        }
        case 'diff': {
          const hit = await probes.diff?.(target)
          return hit
            ? { kind: 'diff', ...common, source: `diff:${hit.diffIdentity}`, diffIdentity: hit.diffIdentity, files: [...hit.files] }
            : null
        }
        case 'rerunTests': {
          const hit = await probes.rerunTests?.(target)
          if (!hit) return null
          return {
            kind: 'test_run', ...common, source: `test:${hit.command}${hit.sha ? `@${hit.sha}` : ''}`,
            command: hit.command, exitCode: hit.exitCode, rerunByHost: true, ...(hit.sha ? { sha: hit.sha } : {}),
          }
        }
        case 'reviewState': {
          const hit = await probes.reviewState?.(target)
          if (!hit) return null
          return {
            kind: 'review_state', ...common, source: `review:${target.reference ?? target.subject}`,
            state: hit.state, ...(hit.reviewer ? { reviewer: hit.reviewer } : {}),
          }
        }
        case 'followUp': {
          const hit = await probes.followUp?.(target)
          return hit ? { kind: 'follow_up_event', ...common, source: `event:${hit.eventId}`, eventId: hit.eventId, anchor: hit.anchor } : null
        }
      }
    } catch (error) {
      options.onProbeError?.(name, error)
      return null
    }
  }

  return {
    verifiableKinds() {
      return Object.entries(plan)
        .filter(([, names]) => names.some(available))
        .map(([kind]) => kind)
        .sort()
    },
    async verify(target) {
      const names = plan[target.kind]
      if (!names) return []
      const at = now()
      const seen = new Set<string>()
      const evidence: OutcomeEvidence[] = []
      for (const name of names) {
        if (!available(name)) continue
        const produced = await collect(name, target, at)
        if (!produced) continue
        const parsed = outcomeEvidenceSchema.safeParse(produced)
        if (!parsed.success) continue
        const id = evidenceId(parsed.data)
        if (seen.has(id)) continue
        seen.add(id)
        evidence.push(parsed.data)
      }
      return evidence
    },
  }
}
