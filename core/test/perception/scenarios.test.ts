import assert from 'node:assert/strict'
import test from 'node:test'
import { runGrayZoneTierBScenario } from './eval/gray-zone.ts'
import { runGoldChaosBenchmark } from './eval/gold-chaos-suite.ts'
import { RecordedReplayModelAdapter } from './eval/recorded-model.ts'

test('Gold Chaos scenarios retain decisions, commitments, focus and audience boundaries', async () => {
  await runGoldChaosBenchmark()
})

test('Recorded gray-zone decisions link the target PR and reject its distractor', async () => {
  const recordedAdapter = new RecordedReplayModelAdapter({
    disentangle_dla_sc: (prompt) => {
      const parsed = JSON.parse(prompt) as {
        activeThreads: Array<{ threadRef: string; recentTail: string[] }>
        ambiguousMessages: Array<{ eventId: string; text: string }>
      }
      const gatewayThread =
        parsed.activeThreads.find((t) => t.recentTail.some((line) => line.includes('入口网关')))?.threadRef ?? 'T1'
      return {
        assignments: parsed.ambiguousMessages.map((m) => ({
          eventId: m.eventId,
          targetThreadRef: gatewayThread,
        })),
      }
    },
    artifact_judge: (prompt) => {
      const parsed = JSON.parse(prompt) as {
        episodeDigest?: string
        incomingEpisode?: { digest?: string }
        candidates?: Array<{ situationId?: string; artifactKey?: string; title?: string }>
      }
      const digestText = parsed.episodeDigest ?? parsed.incomingEpisode?.digest ?? ''
      if (!/证书|握手|网关/iu.test(digestText)) {
        return { selectedSituationId: 'NONE', selectedArtifactKey: 'NONE', confidence: 0.9, rationale: 'Unrelated topic' }
      }
      const match = parsed.candidates?.find((c) =>
        /tls|handshake|gateway#502/iu.test(`${c.title ?? ''} ${c.artifactKey ?? ''}`),
      )
      return {
        selectedSituationId: match?.situationId ?? 'NONE',
        selectedArtifactKey: match?.artifactKey ?? 'NONE',
        confidence: 0.92,
        rationale: 'Certificate handshake renegotiation matches TLS gateway PR #502',
      }
    },
  })

  const recordedResult = await runGrayZoneTierBScenario(recordedAdapter)
  assert.equal(recordedResult.dlaScInvoked, true, 'Gray-zone chat must invoke Tier-B DLA+SC model port')
  assert.equal(recordedResult.disentangledSubthreads, 2, 'Ambiguous message must attach to T1 leaving 2 clean subthreads')
  assert.equal(recordedResult.linkedTargetPr, true, 'Target keepalive PR #502 must be linked')
  assert.equal(recordedResult.rejectedDistractorPr, true, 'Distractor billing PR #501 must be excluded')
})
