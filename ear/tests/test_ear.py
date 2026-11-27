"""Comprehensive stdlib-only unittest suite for spy-ear (`ear.py` and `grill.py`)."""

from __future__ import annotations

import io
import json
import math
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

# Ensure `ear/` directory is importable regardless of test runner CWD
EAR_DIR = str(Path(__file__).resolve().parent.parent)
if EAR_DIR not in sys.path:
    sys.path.insert(0, EAR_DIR)

from ear import (  # noqa: E402
    ASRResult,
    DualTrackPipeline,
    EnergyVAD,
    MeetingSilenceMonitor,
    MlxWhisperAdapter,
    PauseEOU,
    SAMPLE_RATE,
    ZERO_RMS_ALERT_MESSAGE,
    ZeroRMSMonitor,
    compute_pcm16_rms,
)
from grill import (  # noqa: E402
    CodexAppServerClient,
    GrillConfig,
    GrillDecision,
    GrillEngine,
    TranscriptTurn,
    WHISPER_ICONS,
    estimate_tokens,
)


def make_pcm16(amplitude: int, duration_s: float = 0.2, sample_rate: int = SAMPLE_RATE) -> bytes:
    """Generate deterministic mono 16kHz PCM16 sine wave (or silence if amplitude == 0)."""
    count = int(sample_rate * duration_s)
    if amplitude == 0:
        return b"\x00\x00" * count
    samples = [
        max(-32768, min(32767, int(amplitude * math.sin(2.0 * math.pi * 440.0 * i / sample_rate))))
        for i in range(count)
    ]
    return struct.pack(f"<{count}h", *samples)


class FakeClock:
    def __init__(self, start: float = 1_700_000_000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> float:
        self.now += seconds
        return self.now


class StubASR:
    def __init__(self, results: list[ASRResult]) -> None:
        self._results = list(results)
        self.calls = 0

    def transcribe(self, pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> ASRResult:
        idx = min(self.calls, len(self._results) - 1)
        self.calls += 1
        return self._results[idx]


class StubGrillBackend:
    def __init__(self, decision_fn: Any) -> None:
        self._decision_fn = decision_fn
        self.prompts: list[str] = []

    def evaluate(self, prompt: str) -> GrillDecision:
        self.prompts.append(prompt)
        return self._decision_fn(prompt)


class TestZeroRMSAndAudioPipeline(unittest.TestCase):
    def test_zero_rms_10s_self_check_alerts_once_and_recovers(self) -> None:
        monitor = ZeroRMSMonitor(threshold=1e-4, duration_s=10.0)
        silent = make_pcm16(0, 0.2)
        loud = make_pcm16(8000, 0.2)
        self.assertEqual(compute_pcm16_rms(silent), 0.0)
        self.assertGreater(compute_pcm16_rms(loud), 0.1)

        # Feed zero RMS for 0..9s -> no alert yet
        for sec in range(0, 10):
            ev = monitor.observe(compute_pcm16_rms(silent), float(sec))
            self.assertIsNone(ev)
        self.assertFalse(monitor.is_alerted)

        # At t=10.0s -> triggers alert once with exact permission text
        ev = monitor.observe(0.0, 10.0)
        self.assertIsNotNone(ev)
        assert ev is not None
        self.assertFalse(ev["ok"])
        self.assertEqual(ev["alert"], ZERO_RMS_ALERT_MESSAGE)
        self.assertTrue(monitor.is_alerted)

        # Subsequent zero frames do NOT spam alerts
        self.assertIsNone(monitor.observe(0.0, 11.0))
        self.assertIsNone(monitor.observe(0.0, 15.0))

        # Non-zero audio arrives -> emits recovery once
        rec = monitor.observe(compute_pcm16_rms(loud), 16.0)
        self.assertEqual(rec, {"ok": True})
        self.assertFalse(monitor.is_alerted)
        # Further non-zero frames stay quiet
        self.assertIsNone(monitor.observe(compute_pcm16_rms(loud), 17.0))

    def test_meeting_120s_silence_signals_end(self) -> None:
        silence_mon = MeetingSilenceMonitor(duration_s=120.0)
        self.assertFalse(silence_mon.observe(0.0, 0.0))
        self.assertFalse(silence_mon.observe(0.0, 119.5))
        self.assertTrue(silence_mon.observe(0.0, 120.0))
        # Does not re-trigger repeatedly
        self.assertFalse(silence_mon.observe(0.0, 130.0))

    def test_mlx_whisper_enforces_condition_on_previous_text_false(self) -> None:
        captured: dict[str, Any] = {}

        def fake_mlx_transcribe(audio: Any, **kwargs: Any) -> dict[str, Any]:
            captured["audio"] = audio
            captured["kwargs"] = kwargs
            return {"text": "测试转写结果", "segments": [{"no_speech_prob": 0.05}], "language": "zh"}

        # Even if caller attempts to pass condition_on_previous_text=True, adapter MUST force False
        adapter = MlxWhisperAdapter(
            transcribe_fn=fake_mlx_transcribe,
            extra_kwargs={"condition_on_previous_text": True, "language": "zh"},
        )
        res = adapter.transcribe(make_pcm16(6000, 0.5))
        self.assertEqual(res.text, "测试转写结果")
        self.assertGreater(res.confidence, 0.9)
        self.assertIn("condition_on_previous_text", captured["kwargs"])
        self.assertIs(captured["kwargs"]["condition_on_previous_text"], False)

    def test_pipeline_transcript_jsonl_persistence_and_low_confidence_drop(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            status_events: list[dict[str, Any]] = []
            posted_turns: list[dict[str, Any]] = []
            asr = StubASR(
                [
                    ASRResult(text="模糊杂音", confidence=0.35),  # should drop silently
                    ASRResult(text="QPS 目前峰值是 2000", confidence=0.92),  # should commit
                ]
            )
            pipeline = DualTrackPipeline(
                meeting_id="mtg-42",
                meeting_dir=Path(tmpdir),
                asr=asr,
                vad=EnergyVAD(rms_threshold=0.01),
                eou=PauseEOU(pause_threshold_s=0.6),
                on_ear_status=status_events.append,
                on_transcript=posted_turns.append,
            )

            speech = make_pcm16(8000, 0.2)
            silence = make_pcm16(0, 0.2)

            # Turn 1: low confidence -> dropped silently
            pipeline.process_frame("them", speech, 1.0)
            pipeline.process_frame("them", speech, 1.2)
            out1 = pipeline.process_frame("them", silence, 2.0)
            self.assertIsNone(out1)
            self.assertEqual(len(posted_turns), 0)

            # Turn 2: high confidence -> persisted to transcript.jsonl and posted
            pipeline.process_frame("them", speech, 3.0)
            pipeline.process_frame("them", speech, 3.2)
            out2 = pipeline.process_frame("them", silence, 4.0)
            self.assertIsNotNone(out2)
            assert out2 is not None
            self.assertEqual(out2.text, "QPS 目前峰值是 2000")
            self.assertEqual(len(posted_turns), 1)

            lines = (Path(tmpdir) / "transcript.jsonl").read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(lines), 1)
            parsed = json.loads(lines[0])
            self.assertEqual(parsed["meeting_id"], "mtg-42")
            self.assertEqual(parsed["track"], "them")
            self.assertEqual(parsed["text"], "QPS 目前峰值是 2000")


class TestGrillEngine(unittest.TestCase):
    def _make_turn(
        self,
        clock: FakeClock,
        text: str,
        track: str = "them",
        duration_s: float = 3.0,
    ) -> TranscriptTurn:
        end_ms = int(clock.now * 1000)
        start_ms = int((clock.now - duration_s) * 1000)
        return TranscriptTurn(
            meeting_id="mtg-1",
            track=track,
            text=text,
            confidence=0.95,
            started_at=start_ms,
            ended_at=end_ms,
        )

    def test_cadence_gate_triggers_on_15s_or_keywords_and_skips_chatter(self) -> None:
        clock = FakeClock()
        backend = StubGrillBackend(lambda _p: GrillDecision(action="NO_OP"))
        engine = GrillEngine(
            meeting_id="mtg-1",
            backend=backend,
            config=GrillConfig(cadence_s=15.0, my_names=("Alice", "我")),
            clock=clock,
        )

        # Short casual chatter (<15s, no keywords) -> skipped
        engine.on_turn(self._make_turn(clock, "嗯嗯 明白 挺好的", duration_s=4.0))
        clock.advance(5.0)
        engine.on_turn(self._make_turn(clock, "对对 这个背景大家都清楚", duration_s=5.0))
        self.assertEqual(len(backend.prompts), 0)

        # Third chatter pushes accumulated Them speech to 4 + 5 + 6 = 15s -> triggers evaluation
        clock.advance(6.0)
        engine.on_turn(self._make_turn(clock, "我们继续往下看下一个议题", duration_s=6.0))
        self.assertEqual(len(backend.prompts), 1)

        # Keyword triggers immediately even on 2s turns:
        # 1) Metric / number
        clock.advance(3.0)
        engine.on_turn(self._make_turn(clock, "目前峰值 QPS 是 2000", duration_s=2.0))
        self.assertEqual(len(backend.prompts), 2)

        # 2) Commitment / vague follow-up
        clock.advance(3.0)
        engine.on_turn(self._make_turn(clock, "这块我们后续看情况再对一下", duration_s=2.0))
        self.assertEqual(len(backend.prompts), 3)

        # 3) Schedule / date
        clock.advance(3.0)
        engine.on_turn(self._make_turn(clock, "争取周四之前完成上线", duration_s=2.0))
        self.assertEqual(len(backend.prompts), 4)

        # 4) User name / "你那边"
        clock.advance(3.0)
        engine.on_turn(self._make_turn(clock, "Alice 你那边排期怎么看？", duration_s=2.0))
        self.assertEqual(len(backend.prompts), 5)

        # Me track NEVER triggers evaluation directly
        clock.advance(3.0)
        engine.on_turn(self._make_turn(clock, "周四上线 QPS 5000", track="me", duration_s=20.0))
        self.assertEqual(len(backend.prompts), 5)

    def test_noop_confidence_and_latency_filters(self) -> None:
        clock = FakeClock()
        emitted: list[dict[str, Any]] = []

        # 1) NO_OP default drops
        engine = GrillEngine(
            meeting_id="mtg-1",
            backend=StubGrillBackend(lambda _p: GrillDecision(action="NO_OP")),
            on_whisper=emitted.append,
            clock=clock,
        )
        self.assertIsNone(engine.on_turn(self._make_turn(clock, "QPS 2000")))
        self.assertEqual(len(emitted), 0)

        # 2) Confidence < 0.8 drops
        engine_low_conf = GrillEngine(
            meeting_id="mtg-1",
            backend=StubGrillBackend(
                lambda _p: GrillDecision(
                    action="WHISPER", kind="conflict", text="QPS 基线不一致？", confidence=0.79, topic="qps"
                )
            ),
            on_whisper=emitted.append,
            clock=clock,
        )
        self.assertIsNone(engine_low_conf.on_turn(self._make_turn(clock, "QPS 2000")))
        self.assertEqual(len(emitted), 0)

        # 3) Latency > 5.0s drops
        def slow_eval(_p: str) -> GrillDecision:
            clock.advance(5.2)
            return GrillDecision(
                action="WHISPER", kind="conflict", text="QPS 基线不一致？", confidence=0.95, topic="qps"
            )

        engine_slow = GrillEngine(
            meeting_id="mtg-1",
            backend=StubGrillBackend(slow_eval),
            on_whisper=emitted.append,
            clock=clock,
        )
        self.assertIsNone(engine_slow.on_turn(self._make_turn(clock, "QPS 2000")))
        self.assertEqual(len(emitted), 0)

    def test_throttling_rate_limits_topic_cooldown_and_me_dedup(self) -> None:
        clock = FakeClock()
        emitted: list[dict[str, Any]] = []
        counter = {"n": 0}

        def next_decision(_p: str) -> GrillDecision:
            counter["n"] += 1
            return GrillDecision(
                action="WHISPER",
                kind="gap",
                text=f"追问第{counter['n']}题：回滚方案是什么？",
                confidence=0.92,
                topic=f"topic_{counter['n']}",
            )

        engine = GrillEngine(
            meeting_id="mtg-1",
            backend=StubGrillBackend(next_decision),
            config=GrillConfig(max_per_min=1, max_per_hour=8, topic_cooldown_min=3.0),
            on_whisper=emitted.append,
            clock=clock,
        )

        # 1st whisper passes
        w1 = engine.on_turn(self._make_turn(clock, "周四直接全量上线"))
        self.assertIsNotNone(w1)

        # 2nd whisper within 60s -> blocked by <=1/min
        clock.advance(30.0)
        w2 = engine.on_turn(self._make_turn(clock, "周五接着推全量"))
        self.assertIsNone(w2)

        # Advance 70s each time until 8/hr cap reached (7 more whispers -> total 8)
        for i in range(7):
            clock.advance(70.0)
            w = engine.on_turn(self._make_turn(clock, f"第 {i + 2} 个排期周四上线"))
            self.assertIsNotNone(w)
        self.assertEqual(len(emitted), 8)

        # 9th whisper within same hour -> blocked by <=8/hr
        clock.advance(70.0)
        w9 = engine.on_turn(self._make_turn(clock, "第 9 个排期周五上线"))
        self.assertIsNone(w9)

        # Topic cooldown (3 min) test on fresh engine
        clock2 = FakeClock()
        emitted2: list[dict[str, Any]] = []
        engine2 = GrillEngine(
            meeting_id="mtg-2",
            backend=StubGrillBackend(
                lambda _p: GrillDecision(
                    action="WHISPER",
                    kind="owner",
                    text="后续跟进没有 Owner，问是谁？",
                    confidence=0.91,
                    topic="风控回滚Owner",
                )
            ),
            on_whisper=emitted2.append,
            clock=clock2,
        )
        self.assertIsNotNone(engine2.on_turn(self._make_turn(clock2, "这块后续跟进一下")))
        # 2 minutes later (<3 min cooldown) -> suppressed even though >1 min
        clock2.advance(120.0)
        self.assertIsNone(engine2.on_turn(self._make_turn(clock2, "还是后续再对一下")))
        # 3.1 minutes after first (>=180s) -> allowed again
        clock2.advance(70.0)
        self.assertIsNotNone(engine2.on_turn(self._make_turn(clock2, "尽量后续跟进")))
        self.assertEqual(len(emitted2), 2)

        # Me-track deduplication (within 60s)
        clock3 = FakeClock()
        engine3 = GrillEngine(
            meeting_id="mtg-3",
            backend=StubGrillBackend(
                lambda _p: GrillDecision(
                    action="WHISPER",
                    kind="gap",
                    text="只讲收益，回滚方案是什么？",
                    confidence=0.93,
                    topic="回滚方案",
                )
            ),
            clock=clock3,
        )
        # User (`Me`) already asked about rollback 15s ago
        engine3.on_turn(self._make_turn(clock3, "如果上线异常，我们的回滚方案具体是什么？", track="me"))
        clock3.advance(15.0)
        self.assertIsNone(engine3.on_turn(self._make_turn(clock3, "周四上线收益预计提升 20%")))

        # After >60s window expires, whisper is no longer suppressed by old Me turn
        clock3.advance(65.0)
        w_after = engine3.on_turn(self._make_turn(clock3, "周五全量上线收益提升 30%"))
        self.assertIsNotNone(w_after)

    def test_all_four_whisper_kinds_icons_and_length_guards(self) -> None:
        cases = [
            ("conflict", "⚡", "他说 QPS 2k，PRD 写 5k：基线按哪个？", 35),
            ("gap", "❓", "只讲收益，回滚方案和成本边界是什么？", 35),
            ("owner", "👤", "“后续跟进”没有 Owner，问是谁、哪天？", 35),
            ("mentioned", "🎯", "被问排期：①依赖 Meego#88 ②预计周四提测 ③风险在联调阶段需要确认清楚并补充详细说明", 45),
        ]
        for kind, expected_icon, raw_text, max_len in cases:
            clock = FakeClock()
            engine = GrillEngine(
                meeting_id="mtg-kinds",
                backend=StubGrillBackend(
                    lambda _p, k=kind, t=raw_text: GrillDecision(
                        action="WHISPER", kind=k, text=t, confidence=0.9, topic=f"topic-{k}"
                    )
                ),
                clock=clock,
            )
            emitted = engine.on_turn(self._make_turn(clock, "QPS 2000 后续周四你那边确认"))
            self.assertIsNotNone(emitted)
            assert emitted is not None
            self.assertEqual(emitted["kind"], kind)
            self.assertEqual(emitted["icon"], expected_icon)
            self.assertEqual(WHISPER_ICONS[kind], expected_icon)
            self.assertLessEqual(len(emitted["text"]), max_len)

    def test_context_window_truncates_context_md_to_3k_tokens(self) -> None:
        clock = FakeClock()
        huge_context = "风控网关服务接口规范说明。" * 800  # > 9000 CJK chars / tokens
        backend = StubGrillBackend(lambda _p: GrillDecision(action="NO_OP"))
        engine = GrillEngine(
            meeting_id="mtg-ctx",
            backend=backend,
            context_md=huge_context,
            config=GrillConfig(context_max_tokens=3000),
            clock=clock,
        )
        engine.on_turn(self._make_turn(clock, "QPS 峰值 3000"))
        self.assertEqual(len(backend.prompts), 1)
        self.assertLessEqual(estimate_tokens(engine._truncated_context), 3000)

    def test_codex_app_server_jsonrpc_framing(self) -> None:
        sent_buf = io.StringIO()
        responses = [
            json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"serverInfo": {"name": "codex-mock"}}}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "result": {"thread": {"id": "th_grill_01"}}}),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "turn/delta",
                    "params": {
                        "delta": json.dumps(
                            {
                                "action": "WHISPER",
                                "kind": "conflict",
                                "text": "他说 QPS 2k，PRD 写 5k：按哪个？",
                                "confidence": 0.91,
                                "topic": "qps_baseline",
                                "source_quote": "目前峰值 QPS 是 2000",
                            },
                            ensure_ascii=False,
                        )
                    },
                }
            ),
            json.dumps({"jsonrpc": "2.0", "id": 3, "result": {"status": "completed"}}),
        ]
        recv_buf = io.StringIO("\n".join(responses) + "\n")

        client = CodexAppServerClient(
            reasoning_effort="low",
            stdin_stream=sent_buf,
            stdout_stream=recv_buf,
        )
        decision = client.evaluate("会议上下文：PRD 写 QPS 5k；Them 说 QPS 2k")

        self.assertEqual(decision.action, "WHISPER")
        self.assertEqual(decision.kind, "conflict")
        self.assertEqual(decision.topic, "qps_baseline")
        self.assertAlmostEqual(decision.confidence, 0.91)

        sent_frames = [json.loads(line) for line in sent_buf.getvalue().strip().splitlines()]
        self.assertEqual([f["method"] for f in sent_frames], ["initialize", "thread/start", "turn/start"])
        self.assertEqual(sent_frames[1]["params"]["reasoningEffort"], "low")
        self.assertEqual(sent_frames[2]["params"]["threadId"], "th_grill_01")
        self.assertEqual(sent_frames[2]["params"]["reasoningEffort"], "low")


if __name__ == "__main__":
    unittest.main()
