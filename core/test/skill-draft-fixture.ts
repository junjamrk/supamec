import assert from 'node:assert/strict'
import { z } from 'zod'
import { distillSkillCandidatesAsync } from '../knowledge/curator/skill-distiller.ts'
import type { Store } from '../storage/store.ts'
import type { SkillCandidateResult } from '../knowledge/curator/schemas.ts'

// 候选正文只在推敲时发给模型，周报和学习动态只保留摘要。
export async function previewSkillDraft(store: Store, slug: string, nowMs: number, owner = 'owner') {
  const draftInput = z.object({ slug: z.literal(slug), baseSkillMarkdown: z.string() })
  const drafts: string[] = []
  const preview = await distillSkillCandidatesAsync({
    claims: store.claims, owner, brain: 'work', db: store.rawDb, nowMs,
    enableHarness2Compose: true,
    triageModel: {
      model: 'fixture',
      async turn(request) {
        for (const message of request.messages) {
          if (message.role !== 'user' || !message.content.startsWith('{')) continue
          const parsed = draftInput.safeParse(JSON.parse(message.content))
          if (parsed.success) drafts.push(parsed.data.baseSkillMarkdown)
        }
        return {
          text: request.usageContext?.purpose === 'pattern_name' ? slug : '{}',
          toolCalls: [], model: 'fixture', latencyMs: 1,
          usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 },
        }
      },
    },
  })
  assert.equal(drafts.length, 1)
  const [draftMarkdown] = drafts
  assert.ok(draftMarkdown)
  return { preview, draftMarkdown }
}

// 旧库里的提案仍可读。新轨迹只供回放，不能自动创建待批项目。
export function insertLegacySkillDraft(
  store: Store, owner: string, summary: SkillCandidateResult, skillMarkdown: string, createdAt: number,
) {
  assert.equal(summary.state, 'proposed')
  assert.equal(Object.hasOwn(summary, 'skillMarkdown'), false)
  const scopeKey = 'skill:' + summary.slug
  assert.deepEqual(store.ops.listLearningProposals(owner, { kind: 'skill_promote', scopeKey }), [])
  store.ops.insertLearningProposal({
    owner, proposalId: 'legacy-' + summary.slug, kind: 'skill_promote', scopeKey,
    payload: { ...summary, skillMarkdown }, createdAt,
  })
}
