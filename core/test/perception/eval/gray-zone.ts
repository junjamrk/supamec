import { PerceptionEngine } from '../../../perception/engine.ts'
import { noAction, replayReading } from './recorded-model.ts'

export async function runMatchingScenario() {
  const engine = new PerceptionEngine({ defaultOwner: 'u_owner' })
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

  // Two topics are active. Neither the speaker nor timing disambiguates the follow-up.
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

  const room = 'oc_gray_room'
  const count = () => engine.db.prepare('SELECT count(DISTINCT situation_id) AS n FROM situation_episodes WHERE stream_id=?')
    .get(room)?.n
  const tail = { stream: room, eventId: 'gz_3_ambig' }
  const before = count()
  let calls = 0
  const labels = await replayReading([
    { id: 'topic', evidence: '刚抓包确认是上游证书握手重协商卡住了。 A: 入口网关 B: 订单慢查询', answers: { ...noAction, same_matter: 'A' } },
    { id: 'artifact', evidence: '证书握手重协商。 A: export invoice B: TLS handshake', answers: { ...noAction, same_matter: 'B' } },
  ], async () => { calls++ })
  if (labels.topic?.same_matter === 'A') engine.graph.bindReading('u_owner', tail, { stream: room, eventId: 'gz_1' }, baseTs + 9_000)
  if (labels.artifact?.same_matter === 'B') engine.graph.bindReading('u_owner', tail, {
    kind: 'artifact', stream: 'pr:infra/gateway#502', eventId: 'gz_art_target',
  }, baseTs + 9_000)
  const after = count()
  const ctx = engine.pullContext({ owner: 'u_owner', focusQuery: '入口网关 证书握手', caller: 'owner' })
  const linkedTargetPr = ctx.relatedArtifacts.some(
    (a) => a.artifactKey === 'pr:infra/gateway#502' && a.trustTier !== 'candidate_weak',
  )
  const rejectedDistractorPr = !ctx.relatedArtifacts.some(
    (a) => a.artifactKey === 'pr:infra/gateway#501' && a.trustTier !== 'candidate_weak',
  )

  engine.close()
  return { calls, before, after, linkedTargetPr, rejectedDistractorPr }
}
