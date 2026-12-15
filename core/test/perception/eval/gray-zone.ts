import { PerceptionEngine } from '../../../perception/engine.ts'
import type { StructuredModelPort } from '../../../perception/types.ts'

export async function runGrayZoneTierBScenario(model: StructuredModelPort): Promise<{
  providerName: string
  isLiveModel: boolean
  dlaScInvoked: boolean
  judgeInvoked: boolean
  disentangledSubthreads: number
  linkedTargetPr: boolean
  rejectedDistractorPr: boolean
  latencyMs: number
}> {
  let dlaScCalls = 0
  let judgeCalls = 0
  const instrumentedModel: StructuredModelPort = {
    providerName: model.providerName,
    isLiveModel: model.isLiveModel,
    async generateStructured(req) {
      if (req.purpose === 'disentangle_dla_sc') dlaScCalls += 1
      if (req.purpose === 'artifact_judge') judgeCalls += 1
      return model.generateStructured(req)
    },
  }

  const t0 = performance.now()
  const engine = new PerceptionEngine({ defaultOwner: 'u_owner', model: instrumentedModel })
  engine.registerActor({ personId: 'u_owner', canonicalName: '马俊杰', isOwner: true })
  engine.registerActor({ personId: 'u_zhang', canonicalName: '张三', handles: ['szhang'] })
  engine.registerActor({ personId: 'u_li', canonicalName: '李四', handles: ['lisi'] })
  engine.registerActor({ personId: 'u_wang', canonicalName: '王五', handles: ['wangwu'] })

  const baseTs = Date.parse('2026-12-08T06:00:00Z')

  // Two active PRs in repo: one about TLS certificate handshake, one about billing CSV export
  await engine.ingest({
    kind: 'artifact',
    eventId: 'gz_art_distractor',
    owner: 'u_owner',
    artifactKey: 'pr:infra/gateway#501',
    artifactKind: 'pr',
    title: 'feat(billing): export monthly invoice csv report',
    authorId: 'wangwu',
    state: 'open',
    audienceScope: 'repo:infra/gateway',
    timestampMs: baseTs - 600_000,
  })
  await engine.ingest({
    kind: 'artifact',
    eventId: 'gz_art_target',
    owner: 'u_owner',
    artifactKey: 'pr:infra/gateway#502',
    artifactKind: 'pr',
    title: 'fix(tls): optimize gateway certificate handshake renegotiation',
    authorId: 'szhang',
    state: 'open',
    audienceScope: 'repo:infra/gateway',
    timestampMs: baseTs - 300_000,
  })

  // T1 (Gateway latency) & T2 (DB slow query) open concurrently in the same war-room without @mentions,
  // both mentioning @马俊杰 (`u_owner`). Then `u_owner` replies without @mention or replyTo ("刚抓包确认是上游证书握手重协商卡住了")
  // — `u_owner` is a participant in BOTH T1 & T2 within 8s (`score ~0.48` on both, `margin < 0.05` -> Stage-3 DLA+SC Gray Zone!)
  await engine.ingest({
    kind: 'chat',
    eventId: 'gz_1',
    owner: 'u_owner',
    streamId: 'oc_gray_room',
    audienceScope: 'group:oc_gray_room',
    senderId: 'u_zhang',
    isSelf: false,
    text: '@马俊杰 线上入口网关延迟飙升还在排查',
    mentions: ['u_owner'],
    timestampMs: baseTs,
  })
  await engine.ingest({
    kind: 'chat',
    eventId: 'gz_2',
    owner: 'u_owner',
    streamId: 'oc_gray_room',
    audienceScope: 'group:oc_gray_room',
    senderId: 'u_li',
    isSelf: false,
    text: '@马俊杰 线上订单落库慢查询延迟也在排查',
    mentions: ['u_owner'],
    timestampMs: baseTs + 4_000,
  })
  await engine.ingest({
    kind: 'chat',
    eventId: 'gz_3_ambig',
    owner: 'u_owner',
    streamId: 'oc_gray_room',
    audienceScope: 'group:oc_gray_room',
    senderId: 'u_owner',
    isSelf: true,
    text: '刚抓包确认是上游证书握手重协商卡住了，看下刚提的那个 PR',
    timestampMs: baseTs + 8_000,
  })

  await engine.flushWarmMicroBatch()

  const eps = engine.db
    .prepare("SELECT episode_id, clean_digest, disentangle_mode FROM situation_episodes WHERE stream_id = 'oc_gray_room'")
    .all() as Array<{ episode_id: string; clean_digest: string; disentangle_mode: string }>

  const ctx = engine.pullContext({ owner: 'u_owner', focusQuery: '入口网关 证书握手', caller: 'owner' })
  const linkedTargetPr = ctx.relatedArtifacts.some(
    (a) => a.artifactKey === 'pr:infra/gateway#502' && a.trustTier !== 'candidate_weak',
  )
  const rejectedDistractorPr = !ctx.relatedArtifacts.some(
    (a) => a.artifactKey === 'pr:infra/gateway#501' && a.trustTier !== 'candidate_weak',
  )

  engine.close()
  return {
    providerName: model.providerName,
    isLiveModel: model.isLiveModel,
    dlaScInvoked: dlaScCalls > 0,
    judgeInvoked: judgeCalls > 0,
    disentangledSubthreads: eps.length,
    linkedTargetPr,
    rejectedDistractorPr,
    latencyMs: Number((performance.now() - t0).toFixed(2)),
  }
}
