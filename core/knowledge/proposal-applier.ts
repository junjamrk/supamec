import { stricterLevel } from '../policy/autonomy.ts'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolveMecPaths } from '../storage/paths.ts'
import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { ensurePolicyAndChannelsSchema } from '../outbound/intents.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import type { SandboxBinaryResolver, SandboxCommandRunner } from '../runtime/sandbox.ts'
import type { Store } from '../storage/store.ts'
import {
  isSafeDisclosureRegex,
  promoteSkillCandidateWithGate,
  validateDistilledSkillTools,
} from './ace-curator.ts'
import { runSkillShadowReplaySandbox } from '../tools/eval/eval-harness-v3.ts'
import type { DualBrainKB } from './dual-brain.ts'
import { assertContainedPath } from './memfs.ts'
import type {
  ProposalExecutionResult,
  ProposalExecutor,
  ProposalKind,
  ProposalRecord,
  ProposalStatus,
} from './signals.ts'
import type { BrainKind } from './trust.ts'

export interface SkillLoaderReloader {
  reload(): unknown
}

export interface KnowledgeProposalExecutorDeps {
  store: Store
  dualBrain: DualBrainKB
  stateDir?: string
  skillsDir?: string
  skillLoader?: SkillLoaderReloader
  policyGate?: UnifiedPolicyGate
  shadowSandboxRunner?: SandboxCommandRunner
  shadowBinaryResolver?: SandboxBinaryResolver
  shadowPlatform?: NodeJS.Platform
  shadowCommand?: string
  shadowArgs?: string[]
}

export type ProposalApplierDeps = KnowledgeProposalExecutorDeps

export function resolveProposalSkillsDir(deps: {
  skillsDir?: string
  stateDir?: string
  dualBrain?: Pick<DualBrainKB, 'baseDir'>
}): string {
  if (deps.skillsDir) return resolve(deps.skillsDir)
  if (deps.stateDir) return resolve(deps.stateDir, 'skills')
  if (deps.dualBrain?.baseDir) return resolve(dirname(deps.dualBrain.baseDir), 'skills')
  return resolveMecPaths().skillsDir
}

function writeFileAtomically(destPath: string, content: string): void {
  mkdirSync(dirname(destPath), { recursive: true })
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmpPath, content, 'utf8')
  renameSync(tmpPath, destPath)
}

/**
 * Single transactional source of truth (`ProposalApplier` / `KnowledgeProposalExecutor`)
 * executing accepted `learning_proposals`:
 * - `dream_owner_locked` -> applies diff to owner-verified page & commits to Git
 * - `skill_promote` -> promotes `skills/candidates/<slug>/SKILL.md` -> `<skillsDir>/<slug>/SKILL.md` and calls `skillLoader?.reload()`
 * - `disclosure_rule` -> validates ReDoS safety & inserts into `disclosure_rules`
 * - `initiative_demotion` -> lowers the contact's initiative and autonomy dials (never raises)
 */
export class ProposalApplier implements ProposalExecutor {
  private readonly store: Store
  private readonly dualBrain: DualBrainKB
  private readonly skillsDir: string
  private readonly skillLoader?: SkillLoaderReloader
  private readonly policyGate?: UnifiedPolicyGate
  private readonly shadowSandboxRunner?: SandboxCommandRunner
  private readonly shadowBinaryResolver?: SandboxBinaryResolver
  private readonly shadowPlatform?: NodeJS.Platform
  private readonly shadowCommand?: string
  private readonly shadowArgs?: string[]

  constructor(deps: KnowledgeProposalExecutorDeps) {
    this.store = deps.store
    this.dualBrain = deps.dualBrain
    this.skillsDir = resolveProposalSkillsDir(deps)
    this.skillLoader = deps.skillLoader
    this.policyGate = deps.policyGate ?? (deps.store?.rawDb ? (deps.store.context.services.policyGate ??= new UnifiedPolicyGate(deps.store.rawDb)) : undefined)
    this.shadowSandboxRunner = deps.shadowSandboxRunner
    this.shadowBinaryResolver = deps.shadowBinaryResolver
    this.shadowPlatform = deps.shadowPlatform
    this.shadowCommand = deps.shadowCommand
    this.shadowArgs = deps.shadowArgs
  }

  private getDb(): DatabaseSync {
    return this.store.rawDb
  }

  async applyProposal(
    proposal: ProposalRecord,
    opts?: { nowMs?: number },
  ): Promise<ProposalExecutionResult> {
    const db = this.getDb()
    const nowMs = opts?.nowMs ?? Date.now()
    const payload = proposal.payload ?? {}

    switch (proposal.kind) {
      case 'dream_owner_locked': {
        const slug = String(payload.slug ?? proposal.scopeKey.replace(/^kb:/u, '')).trim()
        const proposedChange = String(payload.proposedChange ?? payload.compiledTruth ?? '').trim()
        if (!slug || !proposedChange) {
          return { applied: false, detail: 'missing_slug_or_proposed_change' }
        }
        const brain: BrainKind = payload.brain === 'private' ? 'private' : 'work'
        const existing = this.dualBrain.readPage(brain, slug, 'owner')
        const cleanedTruth = existing
          ? existing.compiledTruth.replace(/\n*<!-- proposals -->[\s\S]*$/u, '').trim()
          : ''
        const nextTruth = cleanedTruth
          ? `${cleanedTruth}\n- ${proposedChange}`
          : `- ${proposedChange}`
        const written = await this.dualBrain.writePage({
          brain,
          slug,
          compiledTruth: nextTruth,
          timelineEntry: `Owner approved proposal ${proposal.proposalId}`,
          appendTimeline: true,
          trustTag: 'owner_verified',
          sensitivity: existing?.sensitivity ?? (brain === 'private' ? 'l4' : 'normal'),
          sourceRef: `proposal:${proposal.proposalId}`,
          caller: 'owner',
          commitMessage: `kb(${brain}): apply owner-approved proposal ${proposal.proposalId}`,
          nowMs,
        })
        return { applied: true, commitSha: written.commitSha, detail: `applied_to_${slug}` }
      }

      case 'skill_promote': {
        const rawSlug = String(payload.slug ?? proposal.scopeKey.replace(/^skill:/u, '')).trim()
        const slug = rawSlug.replace(/\\/g, '/').replace(/^\/+|\/+$/gu, '')
        if (!slug || slug.includes('..') || slug.includes('/')) {
          return { applied: false, detail: 'invalid_or_missing_skill_slug' }
        }
        const defaultCandPath = join(this.skillsDir, 'candidates', slug, 'SKILL.md')
        const candPath = resolve(String(payload.candidatePath ?? defaultCandPath))
        const candidatesRoot = join(this.skillsDir, 'candidates')
        if (existsSync(candidatesRoot)) {
          assertContainedPath(candidatesRoot, candPath)
        }
        if (!existsSync(candPath)) {
          return { applied: false, detail: `candidate_skill_missing:${candPath}` }
        }
        const raw = readFileSync(candPath, 'utf8')
        const toolCheck = validateDistilledSkillTools(raw)
        if (!toolCheck.allowed) {
          return { applied: false, detail: toolCheck.reason ?? 'rejected_tool_allowlist' }
        }
        const destDir = assertContainedPath(this.skillsDir, join(this.skillsDir, slug))
        const destPath = join(destDir, 'SKILL.md')
        // An owner confirming a proposal is explicit intent, not replay evidence: keep the
        // real checks (tool allowlist, read-only sandbox) and claim nothing more.
        const shadowDir = mkdtempSync(join(tmpdir(), 'supamec-skill-shadow-'))
        const gateRes = await (async () => {
          try {
            writeFileSync(join(shadowDir, 'SKILL.md'), raw, 'utf8')
            return await promoteSkillCandidateWithGate({
              db,
              owner: proposal.owner,
              slug,
              candidatePath: candPath,
              targetPath: destPath,
              trigger: 'owner_confirmed',
              sandboxProbe: () => runSkillShadowReplaySandbox({
                workDir: shadowDir,
                slug,
                ...(this.shadowCommand ? { command: this.shadowCommand } : {}),
                ...(this.shadowArgs ? { args: this.shadowArgs } : {}),
                ...(this.shadowSandboxRunner ? { commandRunner: this.shadowSandboxRunner } : {}),
                ...(this.shadowBinaryResolver ? { binaryResolver: this.shadowBinaryResolver } : {}),
                ...(this.shadowPlatform ? { platform: this.shadowPlatform } : {}),
              }),
              nowMs,
            })
          } finally {
            rmSync(shadowDir, { recursive: true, force: true })
          }
        })()
        if (!gateRes.promoted) {
          return { applied: false, detail: `${gateRes.status}:${gateRes.reason}` }
        }
        const promotedContent = readFileSync(destPath, 'utf8').replace(/^status:\s*candidate$/mu, 'status: active')
        writeFileAtomically(destPath, promotedContent)
        if (this.skillLoader) {
          await Promise.resolve(this.skillLoader.reload())
        }
        return { applied: true, skillPath: destPath, detail: `promoted_skill_${slug}` }
      }

      case 'disclosure_rule': {
        if (!db) return { applied: false, detail: 'missing_db' }
        const pattern = String(payload.pattern ?? '').trim()
        if (!pattern || !isSafeDisclosureRegex(pattern)) {
          return { applied: false, detail: 'invalid_or_redos_unsafe_pattern' }
        }
        const scopeKey = String(payload.scopeKey ?? proposal.scopeKey ?? '*')
        const label = String(payload.label ?? 'approved_disclosure_rule')
        const action = payload.action === 'redact' ? 'redact' : 'hard_block'
        const createdAt = new Date(nowMs).toISOString()
        if (this.policyGate) {
          this.policyGate.upsertDisclosureRule({ owner: proposal.owner, scopeKey, pattern, label, action, createdAt })
        } else {
          this.store.claims.upsertDisclosureRule({ owner: proposal.owner, scopeKey, pattern, label, action, createdAt })
        }
        return { applied: true, detail: `disclosure_rule_upserted:${pattern}` }
      }

      case 'initiative_demotion': {
        // Demotion only ever lowers: initiative off for this contact, and its actions back to ask.
        const contactRef = String(payload.contactRef ?? proposal.scopeKey)
        const dialScope = contactRef.includes(':') ? contactRef : `contact:${contactRef}`
        const current = this.policyGate?.resolveDials(proposal.owner, [dialScope]).autonomyLevel.value ?? 'ask'
        this.policyGate?.setDial(proposal.owner, dialScope, 'initiative', 0, nowMs)
        this.policyGate?.setDial(proposal.owner, dialScope, 'autonomyLevel', stricterLevel(current, 'ask'), nowMs)
        return { applied: true, detail: `demoted_initiative:${contactRef}` }
      }
    }
  }

  /**
   * Single transactional confirm + apply flow for API callers (`/api/proposals/:id/confirm` and `/api/learnings`).
   * Validates ownership & open status, applies side effect, and atomically marks `accepted` in SQLite.
   */
  async confirmAndApply(opts: {
    owner: string
    proposalId: string
    nowMs?: number
  }): Promise<{ proposal: ProposalRecord; execution: ProposalExecutionResult } | null> {
    const db = this.getDb()
    if (!db) throw new Error('Database unavailable for confirmAndApply')
    ensurePolicyAndChannelsSchema(db)
    const nowMs = opts.nowMs ?? Date.now()
    const row = db.prepare(`
      SELECT proposal_id, owner, kind, scope_key, payload_json, status, created_at, resolved_at
      FROM learning_proposals
      WHERE owner = ? AND proposal_id = ?
    `).get(opts.owner, opts.proposalId) as Record<string, unknown> | undefined
    if (!row) return null

    const currentStatus = String(row.status) as ProposalStatus
    if (currentStatus !== 'open') {
      throw new Error(`Proposal '${opts.proposalId}' is already '${currentStatus}'`)
    }

    const proposal: ProposalRecord = {
      proposalId: String(row.proposal_id),
      owner: String(row.owner),
      kind: String(row.kind) as ProposalKind,
      scopeKey: String(row.scope_key),
      payload: JSON.parse(String(row.payload_json ?? '{}')) as Record<string, unknown>,
      status: currentStatus,
      createdAt: Number(row.created_at),
      resolvedAt: row.resolved_at == null ? null : Number(row.resolved_at),
    }

    const acceptedProposal: ProposalRecord = {
      ...proposal,
      status: 'accepted',
      resolvedAt: nowMs,
    }
    const execution = await this.applyProposal(acceptedProposal, { nowMs })
    if (!execution.applied) {
      return { proposal, execution }
    }

    db.prepare(`
      UPDATE learning_proposals
      SET status = 'accepted', resolved_at = ?
      WHERE owner = ? AND proposal_id = ? AND status = 'open'
    `).run(nowMs, opts.owner, opts.proposalId)

    return { proposal: acceptedProposal, execution }
  }
}

export const KnowledgeProposalExecutor = ProposalApplier

export function applyProposal(
  proposal: ProposalRecord,
  deps: KnowledgeProposalExecutorDeps,
  opts?: { nowMs?: number },
): Promise<ProposalExecutionResult> {
  return new ProposalApplier(deps).applyProposal(proposal, opts)
}
