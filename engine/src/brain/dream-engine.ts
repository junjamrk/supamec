import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RoleRouter } from '../providers/role-router.js';
import type { EvalQuestion, NightlyDreamGateVerdict, PersonalEvalHarness } from './eval-harness.js';
import type { OpenLoopEngine } from './loops.js';
import { MemoryMarkdownProjector, verifyCompiledTruthCitations } from './projector.js';
import type { ClaimReconciler } from './reconciler.js';
import type { BrainStore } from './store.js';

export type DreamLayerKind = 'L0_realtime' | 'L1_micro' | 'L2_nightly' | 'L3_weekly';

export interface DreamRunRecord {
  id: string;
  layer: DreamLayerKind;
  branchName?: string;
  status: 'committed' | 'rolled_back' | 'skipped';
  supersededCount: number;
  maxLossRatio: number;
  beforeAccuracy?: number;
  afterAccuracy?: number;
  regressions: string[];
  reason: string;
  proposalsQueued: number;
  createdAt: number;
}

export interface NightlyDreamOptions {
  nowMs?: number;
  onAcPower?: boolean;
  isSystemIdle?: boolean;
  force?: boolean;
  maxSupersedeCap?: number;
  maxEntityLossRatio?: number;
  evalQuestions?: EvalQuestion[];
  /**
   * Optional candidate consolidation pass (e.g., `deep` model synthesizer or fault-injection test mutator)
   * executed inside the transactional SQLite SAVEPOINT + `dream/YYYY-MM-DD` Git branch!
   */
  candidateMutator?: (ctx: {
    store: BrainStore;
    reconciler: ClaimReconciler;
    memoryDir: string;
    nowMs: number;
  }) => Promise<void> | void;
}

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function getUtc8DateStr(ms: number): string {
  const d = new Date(ms + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

const PROTECTED_DOC_NAMES = ['SOUL.md', 'AUTONOMY.md', 'CODING_SOUL.md'] as const;

/**
 * M4 Four-Layer Dream Consolidation Engine with 90% Eval Gate (`Blueprint §6.1 & §6.3`):
 *
 * - `L0_realtime`: Zero-LLM thread state machine + watermark updates.
 * - `L1_micro`: Runs after 10m clue silence / 15m idle (`fast` incremental episode extraction).
 * - `L2_nightly`: Runs at 01:30 on AC power & idle inside `dream/YYYY-MM-DD` Git branch + SQLite `SAVEPOINT`:
 *     1. Protects `SOUL.md`, `AUTONOMY.md`, `CODING_SOUL.md` from direct mutation.
 *     2. Enforces `<= 50` single-night claim supersessions & `<= 25%` per-entity compiledTruth loss.
 *     3. Enforces GBrain `quote_verify` on every compiledTruth sentence.
 *     4. Runs the Personal Eval Suite: rolls back BOTH SQLite and Git atomically if `citedAccuracy < 90%`
 *        OR `>= 2` previously passing questions regress!
 * - `L3_weekly`: Sunday structural hygiene (homonym disambiguation proposals, oversized page split proposals,
 *   cross-session insight mining — queued exclusively for Morning Briefing approval).
 */
export class DreamConsolidationEngine {
  private readonly store: BrainStore;
  private readonly reconciler: ClaimReconciler;
  private readonly loops: OpenLoopEngine;
  private readonly projector: MemoryMarkdownProjector;
  private readonly harness: PersonalEvalHarness;
  private readonly evalYamlPath: string;
  private readonly router?: RoleRouter;
  private readonly onQueueMorningProposal?: (proposal: {
    title: string;
    rationale: string;
    suggestedAction: string;
    nowMs: number;
  }) => void;

  constructor(opts: {
    store: BrainStore;
    reconciler: ClaimReconciler;
    loops: OpenLoopEngine;
    projector: MemoryMarkdownProjector;
    harness: PersonalEvalHarness;
    evalYamlPath: string;
    router?: RoleRouter;
    onQueueMorningProposal?: (proposal: {
      title: string;
      rationale: string;
      suggestedAction: string;
      nowMs: number;
    }) => void;
  }) {
    this.store = opts.store;
    this.reconciler = opts.reconciler;
    this.loops = opts.loops;
    this.projector = opts.projector;
    this.harness = opts.harness;
    this.evalYamlPath = opts.evalYamlPath;
    this.router = opts.router;
    this.onQueueMorningProposal = opts.onQueueMorningProposal;

    this.initSchema();
  }

  private initSchema(): void {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS v1_dream_runs (
        id TEXT PRIMARY KEY,
        layer TEXT NOT NULL,
        branch_name TEXT,
        status TEXT NOT NULL,
        superseded_count INTEGER NOT NULL DEFAULT 0,
        max_loss_ratio REAL NOT NULL DEFAULT 0,
        before_accuracy REAL,
        after_accuracy REAL,
        regressions_json TEXT NOT NULL DEFAULT '[]',
        reason TEXT NOT NULL,
        proposals_queued INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_v1_dream_runs_created ON v1_dream_runs(created_at DESC);
    `);
  }

  /**
   * L1 Micro-Dream: triggers when clue has been quiet >= 10m OR system idle >= 15m.
   */
  async runMicroDream(opts: {
    clueQuietMs?: number;
    systemIdleMs?: number;
    force?: boolean;
    nowMs?: number;
  } = {}): Promise<DreamRunRecord> {
    const now = opts.nowMs ?? Date.now();
    const eligible =
      Boolean(opts.force) ||
      (opts.clueQuietMs ?? 0) >= 10 * 60_000 ||
      (opts.systemIdleMs ?? 0) >= 15 * 60_000;

    if (!eligible) {
      return this.recordRun({
        layer: 'L1_micro',
        status: 'skipped',
        supersededCount: 0,
        maxLossRatio: 0,
        regressions: [],
        reason: 'Clue quiet (<10m) and system idle (<15m) thresholds not met',
        proposalsQueued: 0,
        createdAt: now,
      });
    }

    const dirtyEpisodes = this.store.db
      .prepare(`SELECT * FROM brain_episodes WHERE dirty = 1 ORDER BY ended_at ASC LIMIT 25`)
      .all() as Array<Record<string, unknown>>;

    let supersededCount = 0;
    let extractedCount = 0;

    for (const ep of dirtyEpisodes) {
      const epId = String(ep.id);
      const summary = String(ep.summary_text ?? '');
      const endedAt = Number(ep.ended_at ?? now);

      // Deterministic structured fact extraction (`<entity>的<predicate>是<value>` or `<entity>负责<module>`)
      const ownerMatch = summary.match(/([\u4e00-\u9fa5A-Za-z0-9_-]{2,16})\s*负责\s*([A-Za-z0-9_-]{2,32})/);
      if (ownerMatch?.[1] && ownerMatch[2]) {
        const subjectName = ownerMatch[1];
        const modValue = ownerMatch[2];
        const ent = this.store.resolveOrCreateEntity({
          kind: 'person',
          slug: `person_${subjectName}`,
          displayName: subjectName,
          nowMs: endedAt,
        });
        const res = this.reconciler.reconcile(
          {
            subjectId: ent.id,
            predicate: 'owns_module',
            qualifier: modValue,
            value: modValue,
            authorKind: 'peer',
            trustTier: 'internal_trusted',
            confidence: 0.85,
            occurredAt: endedAt,
            citations: [
              {
                kind: 'discourse',
                anchor: {
                  sourceKind: 'feishu_msg',
                  externalId: epId,
                  speaker: subjectName,
                  occurredAt: endedAt,
                  quote: summary.slice(0, 120),
                },
              },
            ],
          },
          now,
        );
        if (res.action === 'SUPERSEDE') supersededCount += 1;
        if (res.action === 'ADD' || res.action === 'SUPERSEDE') extractedCount += 1;
      }

      this.store.db.prepare(`UPDATE brain_episodes SET dirty = 0 WHERE id = ?`).run(epId);
    }

    return this.recordRun({
      layer: 'L1_micro',
      status: 'committed',
      supersededCount,
      maxLossRatio: 0,
      regressions: [],
      reason: `Processed ${dirtyEpisodes.length} episode(s), extracted ${extractedCount} claim(s)`,
      proposalsQueued: 0,
      createdAt: now,
    });
  }

  /**
   * Checks whether current local clock (UTC+8) is in the 01:30 Nightly Dream window, on AC power, and idle.
   */
  isNightlyWindowEligible(opts: { nowMs?: number; onAcPower?: boolean; isSystemIdle?: boolean }): boolean {
    if (opts.onAcPower === false || opts.isSystemIdle === false) return false;
    const now = opts.nowMs ?? Date.now();
    const local = new Date(now + 8 * 3600 * 1000);
    const hh = local.getUTCHours();
    const mm = local.getUTCMinutes();
    const totalMinutes = hh * 60 + mm;
    // 01:15 – 02:30 UTC+8 window around 01:30
    return totalMinutes >= 75 && totalMinutes <= 150;
  }

  /**
   * L2 Nightly Dream (`dream/YYYY-MM-DD` branch + SQLite `SAVEPOINT` + `quote_verify` + 90% Eval Gate).
   */
  async runNightlyDream(opts: NightlyDreamOptions = {}): Promise<DreamRunRecord & { verdict?: NightlyDreamGateVerdict }> {
    const now = opts.nowMs ?? Date.now();
    const maxSupersedeCap = opts.maxSupersedeCap ?? 50;
    const maxEntityLossRatio = opts.maxEntityLossRatio ?? 0.25;

    if (!opts.force && !this.isNightlyWindowEligible(opts)) {
      return this.recordRun({
        layer: 'L2_nightly',
        status: 'skipped',
        supersededCount: 0,
        maxLossRatio: 0,
        regressions: [],
        reason: 'Outside 01:30 AC-power idle window',
        proposalsQueued: 0,
        createdAt: now,
      });
    }

    // 1. Snapshot protected准则 files (`SOUL.md`, `AUTONOMY.md`, `CODING_SOUL.md`)
    const protectedSnapshots = new Map<string, string>();
    for (const name of PROTECTED_DOC_NAMES) {
      const fullPath = join(this.projector.memoryDir, name);
      if (existsSync(fullPath)) {
        protectedSnapshots.set(fullPath, readFileSync(fullPath, 'utf8'));
      }
    }

    // 2. Load eval suite & baseline score BEFORE Dream mutations
    const evalQuestions =
      opts.evalQuestions ?? this.harness.loadQuestionsFromFile(this.evalYamlPath);
    const beforeReport =
      evalQuestions.length > 0
        ? await this.harness.evaluateBrainV1(evalQuestions, {
            nowMs: now,
            useLlmReader: false,
            useLlmJudge: false,
          })
        : undefined;

    // Snapshot pre-Dream entity compiledTruth lengths & supersede count
    const preEntityTruthLengths = new Map<string, number>();
    for (const ent of this.store.listEntities()) {
      preEntityTruthLengths.set(ent.id, ent.compiledTruth.trim().length);
    }
    const preSupersededCount = this.countSupersededClaims();

    const dateStr = getUtc8DateStr(now);
    const branchName = `dream/${dateStr}`;
    const preDreamMainSha = this.projector.getCurrentGitHead();

    // 3. Enter isolated Git dream branch + transactional SQLite SAVEPOINT!
    this.projector.checkoutDreamBranch(branchName);
    this.store.db.exec(`SAVEPOINT sp_dream_l2`);

    let maxObservedLoss = 0;
    let proposalsQueued = 0;

    const rollbackAll = (reason: string, extra?: { afterAccuracy?: number; regressions?: string[]; verdict?: NightlyDreamGateVerdict }) => {
      try {
        this.store.db.exec(`ROLLBACK TO SAVEPOINT sp_dream_l2; RELEASE SAVEPOINT sp_dream_l2;`);
      } catch {
        // savepoint already released
      }
      // Restore protected files before resetting git branch
      for (const [fullPath, originalContent] of protectedSnapshots.entries()) {
        writeFileSync(fullPath, originalContent, 'utf8');
      }
      this.projector.abortDreamBranch(preDreamMainSha, branchName);

      const rec = this.recordRun({
        layer: 'L2_nightly',
        branchName,
        status: 'rolled_back',
        supersededCount: 0,
        maxLossRatio: maxObservedLoss,
        beforeAccuracy: beforeReport?.citedAccuracy,
        afterAccuracy: extra?.afterAccuracy,
        regressions: extra?.regressions ?? [],
        reason,
        proposalsQueued: 0,
        createdAt: now,
      });
      return { ...rec, verdict: extra?.verdict };
    };

    try {
      // Step A: Sync manual human edits on disk first
      for (const ent of this.store.listEntities()) {
        this.projector.syncManualEditsForEntity(ent, now);
      }

      // Step B: Check open commitments against recent evidence -> propose `fulfilled_proposed`
      const openLoops = this.store.listOpenLoops({ statuses: ['open'] });
      const recentEvidence = this.store.listEvidence({ limit: 80 });
      for (const loop of openLoops) {
        const hit = recentEvidence.find(
          (ev) =>
            ev.occurredAt > loop.openedAt &&
            /(?:已完成|已上线|已合入|搞定了|发你了|压测过了)/.test(ev.content) &&
            (ev.channelKey === loop.channelKey ||
              (loop.counterpartyName && ev.content.includes(loop.counterpartyName))),
        );
        if (hit) {
          this.loops.proposeFulfillment(loop.id, hit.id, hit.content.slice(0, 120), now);
          proposalsQueued += 1;
        }
      }

      // Step C: Execute candidate Dream consolidation mutator (if provided)
      if (opts.candidateMutator) {
        await opts.candidateMutator({
          store: this.store,
          reconciler: this.reconciler,
          memoryDir: this.projector.memoryDir,
          nowMs: now,
        });
      }

      // Guardrail 1: Protected准则 files (`SOUL.md`, `AUTONOMY.md`, `CODING_SOUL.md`) MUST NOT change!
      for (const [fullPath, originalContent] of protectedSnapshots.entries()) {
        const currentDisk = existsSync(fullPath) ? readFileSync(fullPath, 'utf8') : '';
        if (sha256(currentDisk) !== sha256(originalContent)) {
          return rollbackAll(
            `Protected behavioral file modified during Dream (${fullPath.split('/').pop()}) — direct mutation forbidden`,
          );
        }
      }

      // Guardrail 2: Single-night supersede cap (`<= 50`)
      const postSupersededCount = this.countSupersededClaims();
      const nightSupersededDelta = Math.max(0, postSupersededCount - preSupersededCount);
      if (nightSupersededDelta > maxSupersedeCap) {
        return rollbackAll(
          `Single-night superseded claims (${nightSupersededDelta}) exceeded safety cap (${maxSupersedeCap})`,
        );
      }

      // Step D & Guardrail 3: Compile & `quote_verify` dirty entity truths + check `<= 25%` loss cap!
      for (const ent of this.store.listEntities()) {
        const activeClaims = this.store.listClaimsForEntity(ent.id);
        const validIds = new Set(activeClaims.map((c) => c.id));

        let nextTruth = ent.compiledTruth.trim();
        if (!nextTruth && activeClaims.length > 0) {
          nextTruth = activeClaims
            .slice(0, 6)
            .map((c) => `${c.predicate}${c.qualifier ? ` (${c.qualifier})` : ''}: ${c.value} [^c:${c.id}]`)
            .join('\n');
        }

        if (nextTruth) {
          const verified = verifyCompiledTruthCitations(nextTruth, validIds);
          nextTruth = verified.verifiedText;
        }

        const prevLen = preEntityTruthLengths.get(ent.id) ?? 0;
        if (prevLen > 20) {
          const lossRatio = Math.max(0, (prevLen - nextTruth.length) / prevLen);
          if (lossRatio > maxObservedLoss) {
            maxObservedLoss = lossRatio;
          }
          if (lossRatio > maxEntityLossRatio) {
            return rollbackAll(
              `Entity "${ent.displayName}" compiledTruth lost ${(lossRatio * 100).toFixed(1)}% (> ${(
                maxEntityLossRatio * 100
              ).toFixed(0)}% single-night loss cap)`,
            );
          }
        }

        if (nextTruth !== ent.compiledTruth) {
          this.store.updateEntityCompiledTruth(ent.id, nextTruth, { dirty: true, nowMs: now });
        }
      }

      // Project updated entity pages onto `dream/YYYY-MM-DD` branch
      this.projector.projectAllDirtyEntities(now);
      this.projector.commitAll(`chore(dream): nightly consolidation ${dateStr}`);

      // Step E & Guardrail 4: Run 90% Personal Eval Gate + McNemar `<2` Regression Gate!
      let verdict: NightlyDreamGateVerdict | undefined;
      let afterAccuracy: number | undefined;
      if (evalQuestions.length > 0 && beforeReport) {
        const afterReport = await this.harness.evaluateBrainV1(evalQuestions, {
          nowMs: now,
          useLlmReader: false,
          useLlmJudge: false,
        });
        afterAccuracy = afterReport.citedAccuracy;
        verdict = this.harness.evaluateNightlyDreamGate(beforeReport, afterReport);
        if (verdict.shouldRollback) {
          return rollbackAll(verdict.reason, {
            afterAccuracy,
            regressions: verdict.regressions,
            verdict,
          });
        }
      }

      // ALL GATES PASSED -> Commit SQLite SAVEPOINT & merge `dream/YYYY-MM-DD` into `main`!
      this.store.db.exec(`RELEASE SAVEPOINT sp_dream_l2`);
      this.projector.mergeDreamBranchToMain(branchName);

      if (proposalsQueued > 0) {
        this.onQueueMorningProposal?.({
          title: `夜梦检出 ${proposalsQueued} 项承诺疑似已履约`,
          rationale: '近 24h 对话或提交中出现完成信号，等待你在早报中确认销账',
          suggestedAction: '在早间简报确认关闭对应 OpenLoop',
          nowMs: now,
        });
      }

      const committedRec = this.recordRun({
        layer: 'L2_nightly',
        branchName,
        status: 'committed',
        supersededCount: nightSupersededDelta,
        maxLossRatio: maxObservedLoss,
        beforeAccuracy: beforeReport?.citedAccuracy,
        afterAccuracy,
        regressions: verdict?.regressions ?? [],
        reason: verdict?.reason ?? 'Nightly Dream committed cleanly',
        proposalsQueued,
        createdAt: now,
      });
      return { ...committedRec, verdict };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return rollbackAll(`Unhandled exception during Nightly Dream: ${msg}`);
    }
  }

  /**
   * L3 Weekly Dream: Sunday structural hygiene (homonym disambiguation proposals, oversized entity
   * split suggestions, and cross-session insight mining — NEVER auto-merging homonyms!).
   */
  runWeeklyDream(opts: { nowMs?: number; force?: boolean } = {}): DreamRunRecord & {
    homonymProposals: Array<{ entityAId: string; entityBId: string; displayName: string }>;
    splitProposals: Array<{ entityId: string; displayName: string; claimCount: number }>;
  } {
    const now = opts.nowMs ?? Date.now();
    const localDay = new Date(now + 8 * 3600 * 1000).getUTCDay(); // 0 = Sunday
    if (!opts.force && localDay !== 0) {
      const skipped = this.recordRun({
        layer: 'L3_weekly',
        status: 'skipped',
        supersededCount: 0,
        maxLossRatio: 0,
        regressions: [],
        reason: 'Weekly Dream runs on Sunday (UTC+8)',
        proposalsQueued: 0,
        createdAt: now,
      });
      return { ...skipped, homonymProposals: [], splitProposals: [] };
    }

    const people = this.store.listEntities('person');
    const byName = new Map<string, typeof people>();
    for (const p of people) {
      const key = p.displayName.trim().toLowerCase();
      const bucket = byName.get(key) ?? [];
      bucket.push(p);
      byName.set(key, bucket);
    }

    const homonymProposals: Array<{ entityAId: string; entityBId: string; displayName: string }> = [];
    let proposalsQueued = 0;

    for (const [, group] of byName.entries()) {
      if (group.length >= 2) {
        const a = group[0]!;
        const b = group[1]!;
        const propId = `merge_prop_${a.id}_${b.id}`;
        this.store.db
          .prepare(
            `INSERT OR IGNORE INTO brain_entity_merge_proposals (
              id, entity_a_id, entity_b_id, reason, status, created_at
            ) VALUES (?, ?, ?, ?, 'pending', ?)`,
          )
          .run(propId, a.id, b.id, `同名人物实体「${a.displayName}」待人工消歧或合并`, now);
        homonymProposals.push({ entityAId: a.id, entityBId: b.id, displayName: a.displayName });
        this.onQueueMorningProposal?.({
          title: `周梦同名人物消歧建议：「${a.displayName}」（${a.slug} vs ${b.slug}）`,
          rationale: '检测到多个同名人物实体且无相同精确 open_id，按铁律未自动合并',
          suggestedAction: '确认是否为同一人或补充部门备注区分',
          nowMs: now,
        });
        proposalsQueued += 1;
      }
    }

    const splitProposals: Array<{ entityId: string; displayName: string; claimCount: number }> = [];
    for (const ent of this.store.listEntities()) {
      const claims = this.store.listClaimsForEntity(ent.id);
      const qualifiers = new Set(claims.map((c) => c.qualifier).filter(Boolean));
      if (claims.length > 12 && qualifiers.size >= 3) {
        splitProposals.push({
          entityId: ent.id,
          displayName: ent.displayName,
          claimCount: claims.length,
        });
        this.onQueueMorningProposal?.({
          title: `周梦拆页建议：实体「${ent.displayName}」含 ${claims.length} 条跨子域事实`,
          rationale: `覆盖 ${qualifiers.size} 个独立子模块限定符，拆分后可提升召回信噪比`,
          suggestedAction: '批准拆分为独立子模块实体页',
          nowMs: now,
        });
        proposalsQueued += 1;
      }
    }

    const rec = this.recordRun({
      layer: 'L3_weekly',
      status: 'committed',
      supersededCount: 0,
      maxLossRatio: 0,
      regressions: [],
      reason: `Weekly Dream found ${homonymProposals.length} homonym pair(s) and ${splitProposals.length} split candidate(s)`,
      proposalsQueued,
      createdAt: now,
    });
    return { ...rec, homonymProposals, splitProposals };
  }

  listDreamRuns(limit = 20): DreamRunRecord[] {
    const rows = this.store.db
      .prepare(`SELECT * FROM v1_dream_runs ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      layer: r.layer as DreamLayerKind,
      branchName: r.branch_name ? String(r.branch_name) : undefined,
      status: r.status as DreamRunRecord['status'],
      supersededCount: Number(r.superseded_count ?? 0),
      maxLossRatio: Number(r.max_loss_ratio ?? 0),
      beforeAccuracy: typeof r.before_accuracy === 'number' ? r.before_accuracy : undefined,
      afterAccuracy: typeof r.after_accuracy === 'number' ? r.after_accuracy : undefined,
      regressions: JSON.parse(String(r.regressions_json ?? '[]')) as string[],
      reason: String(r.reason),
      proposalsQueued: Number(r.proposals_queued ?? 0),
      createdAt: Number(r.created_at),
    }));
  }

  private countSupersededClaims(): number {
    const row = this.store.db
      .prepare(`SELECT COUNT(*) AS cnt FROM brain_claims WHERE status = 'superseded'`)
      .get() as { cnt: number };
    return Number(row.cnt ?? 0);
  }

  private recordRun(input: Omit<DreamRunRecord, 'id'>): DreamRunRecord {
    const rec: DreamRunRecord = {
      id: `dream_${randomUUID().slice(0, 10)}`,
      ...input,
    };
    this.store.db
      .prepare(
        `INSERT INTO v1_dream_runs (
          id, layer, branch_name, status, superseded_count, max_loss_ratio,
          before_accuracy, after_accuracy, regressions_json, reason,
          proposals_queued, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.layer,
        rec.branchName ?? null,
        rec.status,
        rec.supersededCount,
        rec.maxLossRatio,
        rec.beforeAccuracy ?? null,
        rec.afterAccuracy ?? null,
        JSON.stringify(rec.regressions),
        rec.reason,
        rec.proposalsQueued,
        rec.createdAt,
      );
    return rec;
  }
}
