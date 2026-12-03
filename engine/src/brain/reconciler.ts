import { randomUUID } from 'node:crypto';
import type { BrainStore } from './store.js';
import {
  BRAIN_TRUST_RANK,
  WORK_PREDICATE_VOCABULARY,
  resolvePredicateSpec,
  type BrainAuthorKind,
  type BrainCitation,
  type BrainClaim,
  type BrainTrustTier,
  type ReconcileAction,
  type ReconcileEffect,
} from './types.js';

export const PROTECTED_BEHAVIOR_DOCS = new Set([
  'SOUL.md',
  'AUTONOMY.md',
  'CODING_SOUL.md',
]);

export interface WriteGateDecision {
  allowed: boolean;
  reason?: string;
}

/**
 * Enforces GBrain Write Gate + OpenClaw Anti-Echo Guard:
 * 1. `external_untrusted` can NEVER modify protected behavioral files.
 * 2. `twin_delegated` (messages sent by the twin on the user's behalf) can NEVER be learned
 *    back as `self` preferences/rules/statements (prevents self-reinforcing drift).
 */
export function evaluateBrainWriteGate(opts: {
  targetFile?: string;
  authorKind: BrainAuthorKind;
  trustTier: BrainTrustTier;
  isSelfPreferenceOrRule?: boolean;
}): WriteGateDecision {
  if (opts.targetFile && PROTECTED_BEHAVIOR_DOCS.has(opts.targetFile)) {
    if (opts.trustTier === 'external_untrusted' || opts.trustTier === 'tool_observed') {
      return {
        allowed: false,
        reason: `Write Gate: ${opts.trustTier} content cannot modify protected file ${opts.targetFile}`,
      };
    }
  }
  if (opts.authorKind === 'twin_delegated' && opts.isSelfPreferenceOrRule) {
    return {
      allowed: false,
      reason: 'Anti-Echo Gate: twin-delegated outbound message cannot be ingested as user self-authored preference/fact',
    };
  }
  return { allowed: true };
}

export interface IncomingClaimCandidate {
  subjectId: string;
  predicate: string;
  qualifier?: string;
  value: string;
  holderId?: string;
  effect?: ReconcileEffect;
  authorKind: BrainAuthorKind;
  trustTier: BrainTrustTier;
  confidence?: number;
  occurredAt: number;
  citations: BrainCitation[];
}

export interface ReconcileOutcome {
  action: ReconcileAction;
  claim: BrainClaim | null;
  supersededClaimIds: string[];
  contestedClaimIds: string[];
  opId?: string;
  reason: string;
}

function mergeCitations(existing: BrainCitation[], incoming: BrainCitation[]): BrainCitation[] {
  const seen = new Set(existing.map((c) => JSON.stringify(c)));
  const merged = [...existing];
  for (const c of incoming) {
    const key = JSON.stringify(c);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(c);
    }
  }
  return merged;
}

/**
 * Slot-Keyed Bi-Temporal Claim Reconciler (`research-memory-agents.md` §9.3).
 *
 * - LLM classifies effect (`repeats | changes | ends | unrelated`) within slot `(subject, predicate, qualifier)`.
 * - Code (NOT LLM) determines temporal validity intervals using `occurredAt`, preventing out-of-order
 *   backfilled messages from overwriting newer active facts!
 * - `ends` on `current_role` cascades termination to `owner_of / primary_dri / oncall_for / reviewer_for`.
 */
export class ClaimReconciler {
  private readonly store: BrainStore;

  constructor(store: BrainStore) {
    this.store = store;
  }

  reconcile(input: IncomingClaimCandidate, nowMs = Date.now()): ReconcileOutcome {
    const spec = resolvePredicateSpec(input.predicate);
    const qualifier = (input.qualifier ?? '').trim();
    const cleanValue = input.value.trim();

    // 1. Write Gate & Anti-Echo check
    const isSelfSubject = input.subjectId === 'ent_self' || spec.predicate === 'preference';
    const gate = evaluateBrainWriteGate({
      authorKind: input.authorKind,
      trustTier: input.trustTier,
      isSelfPreferenceOrRule: isSelfSubject,
    });
    if (!gate.allowed) {
      return {
        action: 'NOOP',
        claim: null,
        supersededClaimIds: [],
        contestedClaimIds: [],
        reason: gate.reason ?? 'Blocked by Write Gate',
      };
    }

    // 2. Tombstone check (never resurrect forgotten claims)
    if (this.store.isTombstoned(input.subjectId, spec.predicate, qualifier, cleanValue)) {
      return {
        action: 'NOOP',
        claim: null,
        supersededClaimIds: [],
        contestedClaimIds: [],
        reason: 'Claim matches user tombstone (forgotten)',
      };
    }

    const activeSlotClaims = this.store.listClaimsForSlot(input.subjectId, spec.predicate, qualifier, false);

    // 3. Handle explicit termination (`effect === 'ends'`), including cascade on role transfer
    if (input.effect === 'ends') {
      const endedIds: string[] = [];
      for (const cur of activeSlotClaims) {
        if (input.occurredAt >= cur.validFrom) {
          this.store.updateClaim(cur.id, {
            validTo: input.occurredAt,
            status: 'superseded',
            updatedAt: nowMs,
          });
          endedIds.push(cur.id);
        }
      }

      if (spec.predicate === 'current_role') {
        for (const [predKey, predSpec] of Object.entries(WORK_PREDICATE_VOCABULARY)) {
          if (!predSpec.cascadesOnRoleEnd) continue;
          const cascaded = this.store
            .listClaimsForEntity(input.subjectId)
            .filter((c) => c.predicate === predKey && c.status === 'active' && input.occurredAt >= c.validFrom);
          for (const c of cascaded) {
            this.store.updateClaim(c.id, {
              validTo: input.occurredAt,
              status: 'superseded',
              updatedAt: nowMs,
            });
            endedIds.push(c.id);
          }
        }
      }

      const op = this.store.recordMemoryOp({
        opType: 'SUPERSEDE',
        targetKind: 'claim',
        targetId: endedIds[0] ?? input.subjectId,
        beforeSnapshot: { endedIds },
        afterSnapshot: { endedAt: input.occurredAt },
        reason: `Terminated ${endedIds.length} claim(s) via ends effect`,
        createdAt: nowMs,
      });

      return {
        action: 'SUPERSEDE',
        claim: null,
        supersededClaimIds: endedIds,
        contestedClaimIds: [],
        opId: op.id,
        reason: `Ended ${endedIds.length} active claim(s)`,
      };
    }

    // 4. Exact or `repeats` match in same slot -> NOOP (append citation & reinforce confidence)
    const exactMatch = activeSlotClaims.find(
      (c) =>
        c.value.trim().toLowerCase() === cleanValue.toLowerCase() ||
        (input.effect === 'repeats' && activeSlotClaims.length === 1),
    );
    if (exactMatch) {
      const nextCitations = mergeCitations(exactMatch.citations, input.citations);
      const nextTrust =
        BRAIN_TRUST_RANK[input.trustTier] > BRAIN_TRUST_RANK[exactMatch.trustTier]
          ? input.trustTier
          : exactMatch.trustTier;
      const updated = this.store.updateClaim(exactMatch.id, {
        citations: nextCitations,
        trustTier: nextTrust,
        confidence: Math.min(1, exactMatch.confidence + 0.03),
        updatedAt: nowMs,
      });
      return {
        action: 'NOOP',
        claim: updated,
        supersededClaimIds: [],
        contestedClaimIds: [],
        reason: 'Reinforced existing claim in slot',
      };
    }

    // 5. Multi-valued predicate OR empty slot -> ADD
    if (spec.cardinality === 'multi' || activeSlotClaims.length === 0) {
      const newClaim: BrainClaim = {
        id: `clm_${randomUUID().slice(0, 12)}`,
        subjectId: input.subjectId,
        predicate: spec.predicate,
        qualifier,
        value: cleanValue,
        holderId: input.holderId,
        status: 'active',
        trustTier: input.trustTier,
        confidence: input.confidence ?? 0.9,
        validFrom: input.occurredAt,
        validTo: null,
        supersededBy: null,
        verifyState: 'ok',
        useCount: 0,
        lastUsedAt: null,
        lastVerifiedAt: nowMs,
        citations: input.citations,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      this.store.insertClaim(newClaim);
      const op = this.store.recordMemoryOp({
        opType: 'ADD',
        targetKind: 'claim',
        targetId: newClaim.id,
        beforeSnapshot: null,
        afterSnapshot: { claim: newClaim },
        reason: `Added ${spec.predicate} claim`,
        createdAt: nowMs,
      });
      return {
        action: 'ADD',
        claim: newClaim,
        supersededClaimIds: [],
        contestedClaimIds: [],
        opId: op.id,
        reason: 'Inserted new claim',
      };
    }

    // 6. Single-valued predicate with existing active claim(s) -> Trust & Temporal check!
    const newestActive = activeSlotClaims[0]!;

    // 6a. Lower trust attempting to overwrite `user_confirmed` OR `external_untrusted` conflict -> CONTEST
    if (
      input.trustTier === 'external_untrusted' ||
      (newestActive.trustTier === 'user_confirmed' &&
        BRAIN_TRUST_RANK[input.trustTier] < BRAIN_TRUST_RANK.user_confirmed)
    ) {
      const contestedNew: BrainClaim = {
        id: `clm_${randomUUID().slice(0, 12)}`,
        subjectId: input.subjectId,
        predicate: spec.predicate,
        qualifier,
        value: cleanValue,
        holderId: input.holderId,
        status: 'contested',
        trustTier: input.trustTier,
        confidence: input.confidence ?? 0.6,
        validFrom: input.occurredAt,
        validTo: null,
        supersededBy: null,
        verifyState: 'ok',
        useCount: 0,
        lastUsedAt: null,
        lastVerifiedAt: nowMs,
        citations: input.citations,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      this.store.insertClaim(contestedNew);
      this.store.updateClaim(newestActive.id, { status: 'contested', updatedAt: nowMs });
      const op = this.store.recordMemoryOp({
        opType: 'CONTEST',
        targetKind: 'claim',
        targetId: contestedNew.id,
        beforeSnapshot: { existingClaim: newestActive },
        afterSnapshot: { contestedClaim: contestedNew },
        reason: `Trust conflict on ${spec.predicate}: kept both as contested for user review`,
        createdAt: nowMs,
      });
      return {
        action: 'CONTEST',
        claim: contestedNew,
        supersededClaimIds: [],
        contestedClaimIds: [newestActive.id, contestedNew.id],
        opId: op.id,
        reason: 'Marked conflicting single-slot claims as contested',
      };
    }

    // 6b. Out-of-order historical backfill (`occurredAt < newestActive.validFrom`) ->
    //     Partition the timeline cleanly: clamp `validTo` to the earliest subsequent claim in this slot
    //     so single-valued slot history forms strictly non-overlapping intervals!
    if (input.occurredAt < newestActive.validFrom) {
      const allSlotHistory = this.store
        .listClaimsForSlot(input.subjectId, spec.predicate, qualifier, true)
        .filter((c) => c.status !== 'withdrawn')
        .sort((a, b) => a.validFrom - b.validFrom);

      const nextLater = allSlotHistory.find((c) => c.validFrom > input.occurredAt);
      const boundedValidTo = nextLater ? nextLater.validFrom : newestActive.validFrom;
      const newHistId = `clm_${randomUUID().slice(0, 12)}`;

      // If an even older historical claim currently spans across `input.occurredAt`, clamp its `validTo`
      for (const prev of allSlotHistory) {
        if (
          prev.validFrom < input.occurredAt &&
          (prev.validTo === null || prev.validTo > input.occurredAt)
        ) {
          this.store.updateClaim(prev.id, {
            validTo: input.occurredAt,
            supersededBy: newHistId,
            updatedAt: nowMs,
          });
        }
      }

      const historicalClaim: BrainClaim = {
        id: newHistId,
        subjectId: input.subjectId,
        predicate: spec.predicate,
        qualifier,
        value: cleanValue,
        holderId: input.holderId,
        status: 'superseded',
        trustTier: input.trustTier,
        confidence: input.confidence ?? 0.85,
        validFrom: input.occurredAt,
        validTo: boundedValidTo,
        supersededBy: (nextLater ?? newestActive).id,
        verifyState: 'ok',
        useCount: 0,
        lastUsedAt: null,
        lastVerifiedAt: nowMs,
        citations: input.citations,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      this.store.insertClaim(historicalClaim);
      const op = this.store.recordMemoryOp({
        opType: 'ADD',
        targetKind: 'claim',
        targetId: historicalClaim.id,
        beforeSnapshot: null,
        afterSnapshot: { historicalClaim },
        reason: 'Inserted out-of-order historical claim without overwriting newer active claim',
        createdAt: nowMs,
      });
      return {
        action: 'ADD',
        claim: historicalClaim,
        supersededClaimIds: [],
        contestedClaimIds: [],
        opId: op.id,
        reason: 'Recorded historical interval prior to active truth',
      };
    }

    // 6c. Newer evidence supersedes older active claim(s) -> SUPERSEDE (old rows preserved with valid_to!)
    const newClaimId = `clm_${randomUUID().slice(0, 12)}`;
    const beforeClaims = activeSlotClaims.map((c) => ({ ...c }));
    const supersededIds: string[] = [];

    for (const old of activeSlotClaims) {
      this.store.updateClaim(old.id, {
        status: 'superseded',
        validTo: input.occurredAt,
        supersededBy: newClaimId,
        updatedAt: nowMs,
      });
      supersededIds.push(old.id);
    }

    const newClaim: BrainClaim = {
      id: newClaimId,
      subjectId: input.subjectId,
      predicate: spec.predicate,
      qualifier,
      value: cleanValue,
      holderId: input.holderId,
      status: 'active',
      trustTier: input.trustTier,
      confidence: input.confidence ?? 0.92,
      validFrom: input.occurredAt,
      validTo: null,
      supersededBy: null,
      verifyState: 'ok',
      useCount: 0,
      lastUsedAt: null,
      lastVerifiedAt: nowMs,
      citations: input.citations,
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    this.store.insertClaim(newClaim);

    const op = this.store.recordMemoryOp({
      opType: 'SUPERSEDE',
      targetKind: 'claim',
      targetId: newClaim.id,
      beforeSnapshot: { previousActive: beforeClaims },
      afterSnapshot: { newActive: newClaim },
      reason: `Superseded ${supersededIds.length} older claim(s) on ${spec.predicate}`,
      createdAt: nowMs,
    });

    return {
      action: 'SUPERSEDE',
      claim: newClaim,
      supersededClaimIds: supersededIds,
      contestedClaimIds: [],
      opId: op.id,
      reason: `Superseded ${supersededIds.join(', ')}`,
    };
  }

  /**
   * Inline UI feedback (`[不对]` / `[忘掉]`) -> withdraws claim, writes tombstone, returns reversible opId.
   */
  forgetClaim(claimId: string, reason = 'user_forget', nowMs = Date.now()): BrainClaim | null {
    const cur = this.store.getClaim(claimId);
    if (!cur) return null;
    const before = { ...cur };
    const updated = this.store.updateClaim(claimId, {
      status: 'withdrawn',
      validTo: cur.validTo ?? nowMs,
      updatedAt: nowMs,
    });
    this.store.addTombstone(cur.subjectId, cur.predicate, cur.qualifier, cur.value, reason, nowMs);
    this.store.recordMemoryOp({
      opType: 'FORGET',
      targetKind: 'claim',
      targetId: claimId,
      beforeSnapshot: { claim: before },
      afterSnapshot: { status: 'withdrawn' },
      reason,
      createdAt: nowMs,
    });
    return updated;
  }

  /**
   * Reverts a `BrainMemoryOp` (Morning Note `[撤销]` or inline Undo).
   */
  undoMemoryOp(opId: string, nowMs = Date.now()): { ok: boolean; targetId?: string; reason: string } {
    const op = this.store.getMemoryOp(opId);
    if (!op) return { ok: false, reason: 'Memory op not found' };
    if (op.undone) return { ok: false, reason: 'Memory op already undone' };

    if (op.opType === 'ADD') {
      this.store.updateClaim(op.targetId, { status: 'withdrawn', updatedAt: nowMs });
    } else if (op.opType === 'SUPERSEDE') {
      this.store.updateClaim(op.targetId, { status: 'withdrawn', updatedAt: nowMs });
      const prevList = (op.beforeSnapshot?.previousActive as BrainClaim[] | undefined) ?? [];
      for (const prev of prevList) {
        this.store.updateClaim(prev.id, {
          status: prev.status,
          validTo: prev.validTo,
          supersededBy: prev.supersededBy,
          updatedAt: nowMs,
        });
      }
    } else if (op.opType === 'CONTEST') {
      this.store.updateClaim(op.targetId, { status: 'withdrawn', updatedAt: nowMs });
      const prev = op.beforeSnapshot?.existingClaim as BrainClaim | undefined;
      if (prev) {
        this.store.updateClaim(prev.id, { status: prev.status, updatedAt: nowMs });
      }
    } else if (op.opType === 'FORGET') {
      const prev = op.beforeSnapshot?.claim as BrainClaim | undefined;
      if (prev) {
        this.store.updateClaim(prev.id, {
          status: prev.status,
          validTo: prev.validTo,
          updatedAt: nowMs,
        });
      }
    }

    this.store.markMemoryOpUndone(opId);
    return { ok: true, targetId: op.targetId, reason: `Reverted ${op.opType} on ${op.targetId}` };
  }
}
