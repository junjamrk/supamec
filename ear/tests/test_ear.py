"""Comprehensive stdlib-only unittest suite for spy-ear (`ear.py` and `grill.py`)."""

from __future__ import annotations

import io
import json
import math
import os
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock
from pathlib import Path
from typing import Any

# Ensure `ear/` directory is importable regardless of test runner CWD
EAR_DIR = str(Path(__file__).resolve().parent.parent)
if EAR_DIR not in sys.path:
    sys.path.insert(0, EAR_DIR)

from ear import (  # noqa: E402
    ASRResult,
    AudioTeeCapture,
    CapturePipelineRunner,
    DualTrackPipeline,
    EnergyVAD,
    MeetingSilenceMonitor,
    MlxWhisperAdapter,
    PauseEOU,
    SAMPLE_RATE,
    THEM_NO_FRAME_ALERT_MESSAGE,
    ZERO_RMS_ALERT_MESSAGE,
    ZeroRMSMonitor,
    build_arg_parser,
    build_audiotee_command,
    compute_pcm16_rms,
    install_signal_handlers,
    load_ear_config,
    load_grill_prompt,
    resolve_process_pids,
    restore_signal_handlers,
)
from grill import (  # noqa: E402
    ADVISOR_LABELS,
    CodexAppServerClient,
    DEFAULT_GRILL_INSTRUCTIONS,
    GrillConfig,
    GrillDecision,
    GrillEngine,
    MAX_WHISPER_CHARS,
    TranscriptTurn,
    WHISPER_ICONS,
    enforce_whisper_length,
    estimate_tokens,
    parse_grill_decision,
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


class _FakeProcess:
    def __init__(self, chunks: list[bytes], returncode: int = 0) -> None:
        self.stdout = io.BytesIO(b"".join(chunks))
        self.stderr = io.BytesIO(b"")
        self._returncode = returncode
        self._terminated = False

    def poll(self) -> int:
        return self._returncode

    def wait(self, timeout: float | None = None) -> int:
        return self._returncode

    def terminate(self) -> None:
        self._terminated = True

    def kill(self) -> None:
        self._terminated = True


class TestZeroRMSAndAudioPipeline(unittest.TestCase):
    def test_zero_rms_10s_self_check_alerts_once_and_recovers(self) -> None:
        monitor = ZeroRMSMonitor(threshold=1e-4, duration_s=10.0)
        silent = make_pcm16(0, 0.2)
        loud = make_pcm16(8000, 0.2)
        self.assertEqual(compute_pcm16_rms(silent), 0.0)
        self.assertGreater(compute_pcm16_rms(loud), 0.1)

        for sec in range(0, 10):
            ev = monitor.observe(compute_pcm16_rms(silent), float(sec))
            self.assertIsNone(ev)
        self.assertFalse(monitor.is_alerted)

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
        self.assertIsNone(monitor.observe(compute_pcm16_rms(loud), 17.0))

    def test_meeting_120s_silence_signals_end(self) -> None:
        silence_mon = MeetingSilenceMonitor(duration_s=120.0)
        self.assertFalse(silence_mon.observe(0.0, 0.0))
        self.assertFalse(silence_mon.observe(0.0, 119.5))
        self.assertTrue(silence_mon.observe(0.0, 120.0))
        self.assertFalse(silence_mon.observe(0.0, 130.0))

    def test_p1_14_pre_meeting_silence_does_not_terminate_and_active_silence_flushes_first(self) -> None:
        # 1) Pre-meeting silence at T-10 (started_at = 1000.0) must NEVER terminate early
        mon = MeetingSilenceMonitor(duration_s=120.0, meeting_started_at_s=1000.0)
        self.assertFalse(mon.observe(0.0, 400.0))
        self.assertFalse(mon.observe(0.0, 700.0))  # 5 min of pre-meeting silence -> still not armed
        self.assertFalse(mon.observe(0.0, 999.0))
        self.assertFalse(mon.is_armed)

        # At t=1000.0 meeting starts -> arms now; silence counts from 1000.0, not 400.0
        self.assertFalse(mon.observe(0.0, 1000.0))
        self.assertTrue(mon.is_armed)
        self.assertFalse(mon.observe(0.0, 1119.0))
        self.assertTrue(mon.observe(0.0, 1120.0))

        # 2) wait_for_audio=True stays unarmed until first non-silent frame
        mon_wait = MeetingSilenceMonitor(duration_s=120.0, wait_for_audio=True)
        self.assertFalse(mon_wait.observe(0.0, 0.0))
        self.assertFalse(mon_wait.observe(0.0, 500.0))
        self.assertFalse(mon_wait.is_armed)
        self.assertFalse(mon_wait.observe(0.2, 505.0))
        self.assertTrue(mon_wait.is_armed)
        self.assertFalse(mon_wait.observe(0.0, 506.0))
        self.assertTrue(mon_wait.observe(0.0, 626.0))

        # 3) Active silence flushes uncommitted buffered speech BEFORE posting ended=True
        with tempfile.TemporaryDirectory() as tmpdir:
            event_order: list[str] = []
            asr = StubASR([ASRResult(text="会议最后一项待办我周四前完成", confidence=0.95)])

            class NeverCompleteEOU:
                def is_turn_complete(self, pcm16: bytes, silence_s: float, transcript: str = "") -> bool:
                    return False

            pipeline = DualTrackPipeline(
                meeting_id="mtg-flush",
                meeting_dir=Path(tmpdir),
                asr=asr,
                vad=EnergyVAD(rms_threshold=0.01),
                eou=NeverCompleteEOU(),
                on_transcript=lambda entry: event_order.append(f"transcript:{entry['text']}"),
                on_ear_status=lambda ev: event_order.append(f"status:ended={ev.get('ended')}"),
                on_meeting_ended=lambda mid: event_order.append(f"ended_cb:{mid}"),
                meeting_started_at_s=100.0,
                silence_end_s=120.0,
            )

            speech = make_pcm16(8000, 0.2)
            # Low ambient noise floor (> 1e-4 zero-RMS threshold, < 1e-3 silence-end threshold)
            quiet_silence = make_pcm16(15, 0.2)

            # Speech buffered on Them & Me tracks (uncommitted because EOU never fires)
            pipeline.process_frame("them", speech, 100.0)  # arms silence monitor
            pipeline.process_frame("me", speech, 101.0)
            # Silence starts on Them track
            pipeline.process_frame("them", quiet_silence, 102.0)
            self.assertEqual(event_order, [])
            # Silence reaches 120s -> MUST flush buffered turns BEFORE posting ended=True
            pipeline.process_frame("them", quiet_silence, 222.0)

            self.assertIn("status:ended=True", event_order)
            transcript_indices = [i for i, ev in enumerate(event_order) if ev.startswith("transcript:")]
            self.assertEqual(len(transcript_indices), 2)
            ended_idx = event_order.index("status:ended=True")
            for t_idx in transcript_indices:
                self.assertLess(t_idx, ended_idx)
            lines = (Path(tmpdir) / "transcript.jsonl").read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(lines), 2)

    def test_p0_11_audiotee_pid_resolution_command_startup_failure_and_silent_eof(self) -> None:
        # 1) PID resolution from ps output (injectable)
        ps_output = "\n".join(
            [
                "  101 /sbin/launchd",
                " 2401 /Applications/Lark.app/Contents/MacOS/Lark",
                " 2499 /Applications/Lark.app/Contents/Frameworks/Lark Helper.app/Contents/MacOS/Lark Helper",
                " 5510 /Applications/zoom.us.app/Contents/MacOS/zoom.us",
            ]
        )
        pids = resolve_process_pids(
            ["Lark", "zoom.us"],
            run_cmd=lambda cmd: (0, ps_output) if cmd[0] == "ps" else (1, ""),
        )
        self.assertEqual(pids, [2401, 2499, 5510])

        # 2) Upstream audiotee invocation uses ONLY --sample-rate & --include-processes (no --process/--channels/--format)
        cmd = build_audiotee_command(pids, audiotee_bin="audiotee", sample_rate=16000)
        self.assertEqual(cmd, ["audiotee", "--sample-rate", "16000", "--include-processes", "2401", "2499", "5510"])
        for forbidden in ("--process", "--channels", "--format"):
            self.assertNotIn(forbidden, cmd)

        # No PIDs -> clean system-wide invocation
        self.assertEqual(build_audiotee_command([], sample_rate=16000), ["audiotee", "--sample-rate", "16000"])

        # 3) Startup failure (missing binary / OSError) immediately calls on_error
        errors_start: list[str] = []

        def failing_popen(*_a: Any, **_kw: Any) -> Any:
            raise FileNotFoundError("audiotee not found")

        cap_fail = AudioTeeCapture(
            apps=["Lark"],
            pid_resolver=lambda _apps: [2401],
            popen_fn=failing_popen,
            on_error=errors_start.append,
        )
        self.assertEqual(list(cap_fail.frames()), [])
        self.assertEqual(len(errors_start), 1)
        self.assertIn("启动失败", errors_start[0])

        # 4) Unexpected non-zero exit & silent EOF immediately report alert
        errors_exit: list[str] = []
        cap_exit = AudioTeeCapture(
            apps=["Lark"],
            pid_resolver=lambda _apps: [2401],
            popen_fn=lambda *_a, **_kw: _FakeProcess(chunks=[], returncode=2),
            on_error=errors_exit.append,
        )
        self.assertEqual(list(cap_exit.frames()), [])
        self.assertEqual(len(errors_exit), 1)
        self.assertIn("code=2", errors_exit[0])

        errors_eof: list[str] = []
        cap_eof = AudioTeeCapture(
            apps=["Lark"],
            pid_resolver=lambda _apps: [2401],
            popen_fn=lambda *_a, **_kw: _FakeProcess(chunks=[], returncode=0),
            on_error=errors_eof.append,
        )
        self.assertEqual(list(cap_eof.frames()), [])
        self.assertEqual(len(errors_eof), 1)
        self.assertIn("静默退出", errors_eof[0])

        # 5) Independent 10s no-frame watchdog reports ear.status ok=False while Me track still works!
        with tempfile.TemporaryDirectory() as tmpdir:
            statuses: list[dict[str, Any]] = []
            posted: list[dict[str, Any]] = []
            pipeline = DualTrackPipeline(
                meeting_id="mtg-watchdog",
                meeting_dir=Path(tmpdir),
                asr=StubASR([ASRResult(text="麦克风轨道仍然正常", confidence=0.95)]),
                on_ear_status=statuses.append,
                on_transcript=posted.append,
                started_monitoring_at_s=100.0,
                zero_rms_window_s=10.0,
            )
            self.assertIsNone(pipeline.check_them_health(105.0))
            alert_ev = pipeline.check_them_health(110.5)
            self.assertIsNotNone(alert_ev)
            assert alert_ev is not None
            self.assertFalse(alert_ev["ok"])
            self.assertEqual(alert_ev["alert"], THEM_NO_FRAME_ALERT_MESSAGE)
            # Does not spam on subsequent ticks
            self.assertIsNone(pipeline.check_them_health(115.0))

            # Me track continues working unaffected while Them track is down
            pipeline.process_frame("me", make_pcm16(8000, 0.2), 116.0)
            turn = pipeline.process_frame("me", make_pcm16(0, 0.2), 117.0)
            self.assertIsNotNone(turn)
            self.assertEqual(len(posted), 1)
            self.assertEqual(posted[0]["track"], "me")

    def test_p1_15_ear_config_json_and_prompt_file_loading(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg_path = Path(tmpdir) / "ear-config.json"
            prompt_path = Path(tmpdir) / "custom-grill.md"
            cfg_path.write_text(
                json.dumps(
                    {
                        "apps": ["zoom.us", "CustomMeet"],
                        "my_names": ["Bob", "老王"],
                        "grill": {
                            "cadence_s": 22,
                            "max_per_min": 2,
                            "max_per_hour": 6,
                            "topic_cooldown_min": 4,
                            "min_conf": 0.85,
                            "max_latency_s": 4.0,
                        },
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            prompt_path.write_text("# Custom Grill System Prompt\nAlways default to NO_OP.", encoding="utf-8")

            # Verify CLI parser accepts --config-json, --prompt-file, --started-at, --wait-for-audio
            parser = build_arg_parser()
            ns = parser.parse_args(
                [
                    "--meeting-id",
                    "mtg-cfg",
                    "--meeting-dir",
                    tmpdir,
                    "--config-json",
                    str(cfg_path),
                    "--prompt-file",
                    str(prompt_path),
                    "--started-at",
                    "1700000000000",
                    "--wait-for-audio",
                ]
            )
            self.assertEqual(ns.started_at, 1700000000000.0)
            self.assertTrue(ns.wait_for_audio)

            loaded = load_ear_config(config_json=ns.config_json, cli_app=ns.app, cli_my_names=ns.my_names)
            self.assertEqual(loaded.apps, ("zoom.us", "CustomMeet"))
            self.assertEqual(loaded.grill_config.my_names, ("Bob", "老王"))
            self.assertEqual(loaded.grill_config.cadence_s, 22.0)
            self.assertEqual(loaded.grill_config.max_per_min, 2)
            self.assertEqual(loaded.grill_config.max_per_hour, 6)
            self.assertEqual(loaded.grill_config.topic_cooldown_min, 4.0)
            self.assertEqual(loaded.grill_config.min_conf, 0.85)
            self.assertEqual(loaded.grill_config.max_latency_s, 4.0)

            prompt_text = load_grill_prompt(ns.prompt_file)
            self.assertIn("Custom Grill System Prompt", prompt_text)

            # Default prompt loads engine/prompts/grill-meeting.md
            default_prompt = load_grill_prompt(None)
            self.assertIn("NO_OP", default_prompt)
            self.assertIn("conflict", default_prompt)

            # Non-default my_names, cadence_s, and grill_reasoning_effort loading
            nested_cfg = load_ear_config(
                config_json=json.dumps({"codex": {"grill_reasoning_effort": "minimal"}})
            )
            self.assertEqual(nested_cfg.grill_config.reasoning_effort, "minimal")
            top_cfg = load_ear_config(config_json=json.dumps({"grill_reasoning_effort": "medium"}))
            self.assertEqual(top_cfg.grill_config.reasoning_effort, "medium")

            clock = FakeClock()
            backend = StubGrillBackend(lambda _p: GrillDecision(action="NO_OP"))
            engine = GrillEngine(meeting_id="mtg-cfg", backend=backend, config=loaded.grill_config, clock=clock)
            # 18s chatter (< 22s custom cadence) -> NOT evaluated
            engine.on_turn(
                TranscriptTurn(
                    meeting_id="mtg-cfg",
                    track="them",
                    text="嗯嗯这个方案背景大家都清楚",
                    confidence=0.95,
                    started_at=int((clock.now - 18.0) * 1000),
                    ended_at=int(clock.now * 1000),
                )
            )
            self.assertEqual(len(backend.prompts), 0)
            # Custom name "老王" triggers immediately
            clock.advance(2.0)
            engine.on_turn(
                TranscriptTurn(
                    meeting_id="mtg-cfg",
                    track="them",
                    text="老王怎么看这个改动",
                    confidence=0.95,
                    started_at=int((clock.now - 2.0) * 1000),
                    ended_at=int(clock.now * 1000),
                )
            )
            self.assertEqual(len(backend.prompts), 1)

    def test_mlx_whisper_enforces_condition_on_previous_text_false(self) -> None:
        captured: dict[str, Any] = {}

        def fake_mlx_transcribe(audio: Any, **kwargs: Any) -> dict[str, Any]:
            captured["audio"] = audio
            captured["kwargs"] = kwargs
            return {"text": "测试转写结果", "segments": [{"no_speech_prob": 0.05}], "language": "zh"}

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
                    ASRResult(text="模糊杂音", confidence=0.35),
                    ASRResult(text="QPS 目前峰值是 2000", confidence=0.92),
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

            pipeline.process_frame("them", speech, 1.0)
            pipeline.process_frame("them", speech, 1.2)
            out1 = pipeline.process_frame("them", silence, 2.0)
            self.assertIsNone(out1)
            self.assertEqual(len(posted_turns), 0)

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

    def test_p0_11_audiotee_stderr_drain_and_slow_consumer_no_false_alarm(self) -> None:
        # 1) Real subprocess writing >128KB to stderr BEFORE writing PCM stdout MUST NOT block!
        script = (
            "import sys; "
            "sys.stderr.buffer.write(b'log-line\\n' * 20000); sys.stderr.buffer.flush(); "
            "sys.stdout.buffer.write(b'\\x01\\x02' * 320); sys.stdout.buffer.flush()"
        )
        cap = AudioTeeCapture(
            pids=[],
            popen_fn=lambda _cmd, **kw: subprocess.Popen([sys.executable, "-c", script], **kw),
        )
        chunks = list(cap.frames())
        self.assertGreater(sum(len(c) for c in chunks), 0)
        self.assertTrue(any("log-line" in line for line in cap.stderr_lines))

        # 2) Slow ASR/Grill consumer MUST NOT trigger false 10s no-frame watchdog while capture frames arrive!
        with tempfile.TemporaryDirectory() as tmpdir:
            statuses: list[dict[str, Any]] = []
            speech = make_pcm16(8000, 0.05)
            quiet = make_pcm16(15, 0.05)

            class SlowASR:
                def transcribe(self, pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> ASRResult:
                    # Exceeds the 0.12s watchdog window on purpose!
                    time.sleep(0.22)
                    return ASRResult(text="慢速转写完成", confidence=0.95)

            class SteadySource:
                def __init__(self) -> None:
                    self._stop = threading.Event()

                def frames(self):
                    # Emit speech burst -> quiet pause (triggers SlowASR), then keep emitting frames every 25ms
                    yield speech
                    yield quiet
                    for _ in range(14):
                        if self._stop.is_set():
                            break
                        time.sleep(0.025)
                        yield quiet

                def stop(self) -> None:
                    self._stop.set()

            pipeline = DualTrackPipeline(
                meeting_id="mtg-slow-asr",
                meeting_dir=Path(tmpdir),
                asr=SlowASR(),
                vad=EnergyVAD(rms_threshold=0.01),
                eou=PauseEOU(pause_threshold_s=0.0),
                on_ear_status=statuses.append,
                zero_rms_window_s=0.12,
                started_monitoring_at_s=time.time(),
            )
            runner = CapturePipelineRunner(
                pipeline=pipeline,
                them_source=SteadySource(),
                me_source=None,
            )
            runner.run_until_stopped(poll_interval_s=0.03)

            no_frame_alerts = [
                s for s in statuses if not s.get("ok") and s.get("alert") == THEM_NO_FRAME_ALERT_MESSAGE
            ]
            self.assertEqual(no_frame_alerts, [])
            lines = (Path(tmpdir) / "transcript.jsonl").read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(lines), 1)

    def test_p1_14_sigterm_graceful_drain_flushes_buffered_speech(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            posted: list[dict[str, Any]] = []
            stop_event = threading.Event()
            speech = make_pcm16(8000, 0.2)

            class NeverCompleteEOU:
                def is_turn_complete(self, pcm16: bytes, silence_s: float, transcript: str = "") -> bool:
                    return False

            class StreamingSource:
                def __init__(self, first_sent: threading.Event) -> None:
                    self._stop = threading.Event()
                    self._first_sent = first_sent

                def frames(self):
                    yield speech
                    self._first_sent.set()
                    while not self._stop.is_set():
                        time.sleep(0.02)

                def stop(self) -> None:
                    self._stop.set()

            first_sent = threading.Event()
            pipeline = DualTrackPipeline(
                meeting_id="mtg-sigterm",
                meeting_dir=Path(tmpdir),
                asr=StubASR([ASRResult(text="SIGTERM 退出前已刷盘的话轮", confidence=0.96)]),
                vad=EnergyVAD(rms_threshold=0.01),
                eou=NeverCompleteEOU(),
                on_transcript=posted.append,
            )
            runner = CapturePipelineRunner(
                pipeline=pipeline,
                them_source=StreamingSource(first_sent),
                me_source=None,
                stop_event=stop_event,
            )

            prev = install_signal_handlers(stop_event)
            try:
                def _send_sigterm_after_capture() -> None:
                    first_sent.wait(timeout=2.0)
                    time.sleep(0.04)
                    os.kill(os.getpid(), signal.SIGTERM)

                killer = threading.Thread(target=_send_sigterm_after_capture, daemon=True)
                killer.start()
                runner.run_until_stopped(poll_interval_s=0.02)
                killer.join(timeout=2.0)
            finally:
                restore_signal_handlers(prev)

            self.assertTrue(stop_event.is_set())
            self.assertEqual(len(posted), 1)
            self.assertEqual(posted[0]["text"], "SIGTERM 退出前已刷盘的话轮")
            lines = (Path(tmpdir) / "transcript.jsonl").read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(lines), 1)

    def test_r3_27_worker_processing_older_frame_never_regresses_arrival_heartbeat(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            statuses: list[dict[str, Any]] = []
            pipeline = DualTrackPipeline(
                meeting_id="mtg-r3-27",
                meeting_dir=Path(tmpdir),
                asr=StubASR([ASRResult(text="历史排队帧", confidence=0.95)]),
                on_ear_status=statuses.append,
                zero_rms_window_s=10.0,
                started_monitoring_at_s=90.0,
            )

            # Capture reader records fresh arrival heartbeat at t = 120.0
            pipeline.record_them_frame_arrival(120.0)
            self.assertEqual(pipeline.last_them_frame_at_s, 120.0)

            # Out-of-order / older arrival cannot regress monotonic heartbeat
            pipeline.record_them_frame_arrival(115.0)
            self.assertEqual(pipeline.last_them_frame_at_s, 120.0)

            # Worker thread dequeues & processes an older queued frame stamped t = 100.0
            pipeline.process_frame("them", make_pcm16(8000, 0.2), 100.0)
            self.assertEqual(pipeline.last_them_frame_at_s, 120.0)

            # Watchdog at t = 125.0 (only 5s since 120.0, NOT 25s since 100.0!) MUST NOT alert
            self.assertIsNone(pipeline.check_them_health(125.0))
            self.assertEqual(statuses, [])

            # Advancing arrival monotonically works as expected
            pipeline.record_them_frame_arrival(125.0)
            self.assertEqual(pipeline.last_them_frame_at_s, 125.0)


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

        engine.on_turn(self._make_turn(clock, "嗯嗯 明白 挺好的", duration_s=4.0))
        clock.advance(5.0)
        engine.on_turn(self._make_turn(clock, "对对 这个背景大家都清楚", duration_s=5.0))
        self.assertEqual(len(backend.prompts), 0)

        clock.advance(6.0)
        engine.on_turn(self._make_turn(clock, "我们继续往下看下一个议题", duration_s=6.0))
        self.assertEqual(len(backend.prompts), 1)

        clock.advance(3.0)
        engine.on_turn(self._make_turn(clock, "目前峰值 QPS 是 2000", duration_s=2.0))
        self.assertEqual(len(backend.prompts), 2)

        clock.advance(3.0)
        engine.on_turn(self._make_turn(clock, "这块我们后续看情况再对一下", duration_s=2.0))
        self.assertEqual(len(backend.prompts), 3)

        clock.advance(3.0)
        engine.on_turn(self._make_turn(clock, "争取周四之前完成上线", duration_s=2.0))
        self.assertEqual(len(backend.prompts), 4)

        clock.advance(3.0)
        engine.on_turn(self._make_turn(clock, "Alice 你那边排期怎么看？", duration_s=2.0))
        self.assertEqual(len(backend.prompts), 5)

        clock.advance(3.0)
        engine.on_turn(self._make_turn(clock, "周四上线 QPS 5000", track="me", duration_s=20.0))
        self.assertEqual(len(backend.prompts), 5)

    def test_noop_confidence_and_latency_filters(self) -> None:
        clock = FakeClock()
        emitted: list[dict[str, Any]] = []

        engine = GrillEngine(
            meeting_id="mtg-1",
            backend=StubGrillBackend(lambda _p: GrillDecision(action="NO_OP")),
            on_whisper=emitted.append,
            clock=clock,
        )
        self.assertIsNone(engine.on_turn(self._make_turn(clock, "QPS 2000")))
        self.assertEqual(len(emitted), 0)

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

        self.assertIsNotNone(engine.on_turn(self._make_turn(clock, "周四直接全量上线")))
        clock.advance(30.0)
        self.assertIsNone(engine.on_turn(self._make_turn(clock, "周五接着推全量")))

        for i in range(7):
            clock.advance(70.0)
            self.assertIsNotNone(engine.on_turn(self._make_turn(clock, f"第 {i + 2} 个排期周四上线")))
        self.assertEqual(len(emitted), 8)

        clock.advance(70.0)
        self.assertIsNone(engine.on_turn(self._make_turn(clock, "第 9 个排期周五上线")))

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
        clock2.advance(120.0)
        self.assertIsNone(engine2.on_turn(self._make_turn(clock2, "还是后续再对一下")))
        clock2.advance(70.0)
        self.assertIsNotNone(engine2.on_turn(self._make_turn(clock2, "尽量后续跟进")))
        self.assertEqual(len(emitted2), 2)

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
        engine3.on_turn(self._make_turn(clock3, "如果上线异常，我们的回滚方案具体是什么？", track="me"))
        clock3.advance(15.0)
        self.assertIsNone(engine3.on_turn(self._make_turn(clock3, "周四上线收益预计提升 20%")))
        clock3.advance(65.0)
        self.assertIsNotNone(engine3.on_turn(self._make_turn(clock3, "周五全量上线收益提升 30%")))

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
        huge_context = "风控网关服务接口规范说明。" * 800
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

    def test_p0_10_codex_app_server_ack_first_interleaved_and_no_double_count(self) -> None:
        sent_buf = io.StringIO()
        whisper_json = json.dumps(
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
        half = len(whisper_json) // 2

        # Real app-server ordering: initialize ack -> thread/start ack -> turn/start ack FIRST ->
        # interleaved other-turn AND other-thread notifications -> matching item/agentMessage/delta chunks ->
        # item/completed (same full text, must NOT double-count!) -> matching turn/completed!
        responses = [
            json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"serverInfo": {"name": "codex-mock"}}}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "result": {"thread": {"id": "th_grill_01"}}}),
            json.dumps({"jsonrpc": "2.0", "id": 3, "result": {"turn": {"id": "turn_100", "status": "inProgress"}}}),
            # Interleaved notification from a DIFFERENT turn -> must be ignored!
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "item/agentMessage/delta",
                    "params": {
                        "threadId": "th_grill_01",
                        "turnId": "turn_other",
                        "delta": '{"action":"WHISPER","kind":"gap","text":"WRONG"}',
                    },
                }
            ),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "turn/completed",
                    "params": {"threadId": "th_grill_01", "turnId": "turn_other", "status": "completed"},
                }
            ),
            # Interleaved completion with matching turnId but WRONG threadId -> must be ignored!
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "turn/completed",
                    "params": {"threadId": "th_other_thread", "turnId": "turn_100", "status": "failed"},
                }
            ),
            # Matching turn deltas
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "item/agentMessage/delta",
                    "params": {"threadId": "th_grill_01", "turnId": "turn_100", "delta": whisper_json[:half]},
                }
            ),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "item/agentMessage/delta",
                    "params": {"threadId": "th_grill_01", "turnId": "turn_100", "delta": whisper_json[half:]},
                }
            ),
            # Matching item/completed repeating full message -> must NOT corrupt/duplicate JSON
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "item/completed",
                    "params": {
                        "threadId": "th_grill_01",
                        "turnId": "turn_100",
                        "item": {"type": "agentMessage", "text": whisper_json},
                    },
                }
            ),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "turn/completed",
                    "params": {"threadId": "th_grill_01", "turnId": "turn_100", "status": "completed"},
                }
            ),
        ]
        recv_buf = io.StringIO("\n".join(responses) + "\n")

        client = CodexAppServerClient(
            reasoning_effort="low",
            system_instructions="CUSTOM_PROMPT_INSTRUCTIONS",
            stdin_stream=sent_buf,
            stdout_stream=recv_buf,
        )
        decision = client.evaluate("会议上下文：PRD 写 QPS 5k；Them 说 QPS 2k")

        self.assertEqual(decision.action, "WHISPER")
        self.assertEqual(decision.kind, "conflict")
        self.assertEqual(decision.topic, "qps_baseline")
        self.assertAlmostEqual(decision.confidence, 0.91)

        sent_frames = [json.loads(line) for line in sent_buf.getvalue().strip().splitlines()]
        self.assertEqual(
            [f["method"] for f in sent_frames],
            ["initialize", "initialized", "thread/start", "turn/start"],
        )
        # `initialized` is a JSON-RPC notification (no id)
        self.assertNotIn("id", sent_frames[1])
        self.assertEqual(sent_frames[2]["params"]["instructions"], "CUSTOM_PROMPT_INSTRUCTIONS")
        self.assertEqual(sent_frames[2]["params"]["developerInstructions"], "CUSTOM_PROMPT_INSTRUCTIONS")
        self.assertEqual(sent_frames[3]["params"]["threadId"], "th_grill_01")
        # P0-10 / P1-15: official codex app-server turn/start field is `effort` (NOT `reasoningEffort`)
        self.assertEqual(sent_frames[3]["params"]["effort"], "low")
        self.assertNotIn("reasoningEffort", sent_frames[3]["params"])

    def test_p0_10_missing_ack_turn_id_returns_noop_and_resets(self) -> None:
        sent_buf = io.StringIO()
        responses = [
            json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"serverInfo": {"name": "codex-mock"}}}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "result": {"thread": {"id": "th_missing_turn"}}}),
            # Ack lacks turnId / turn.id -> MUST fail turn as NO_OP and reset, never accept following completion!
            json.dumps({"jsonrpc": "2.0", "id": 3, "result": {"status": "inProgress"}}),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "item/agentMessage/delta",
                    "params": {
                        "threadId": "th_missing_turn",
                        "turnId": "unrelated_turn",
                        "delta": '{"action":"WHISPER","kind":"conflict","text":"不应接受","confidence":0.95,"topic":"x"}',
                    },
                }
            ),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "turn/completed",
                    "params": {"threadId": "th_missing_turn", "turnId": "unrelated_turn", "status": "completed"},
                }
            ),
        ]
        client = CodexAppServerClient(
            stdin_stream=sent_buf,
            stdout_stream=io.StringIO("\n".join(responses) + "\n"),
        )
        decision = client.evaluate("QPS 2000")
        self.assertEqual(decision.action, "NO_OP")
        self.assertGreaterEqual(client.recovery_count, 1)
        self.assertIn("turn_id", client.last_error or "")

    def test_r3_34_terminal_ack_without_thread_id_does_not_short_circuit(self) -> None:
        # 1) Ack has status="completed" + turnId, but NO threadId -> MUST NOT short-circuit;
        # must wait for correlated turn/completed notification carrying both threadId & turnId!
        sent_buf = io.StringIO()
        responses = [
            json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"serverInfo": {"name": "codex-mock"}}}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "result": {"thread": {"id": "th_r3_34"}}}),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 3,
                    "result": {
                        "turn": {
                            "id": "turn_sync_no_tid",
                            "status": "completed",
                            "outputText": json.dumps(
                                {
                                    "action": "WHISPER",
                                    "kind": "gap",
                                    "text": "ACK_SHORTCUT_SHOULD_NOT_WIN",
                                    "confidence": 0.99,
                                    "topic": "wrong",
                                }
                            ),
                        }
                    },
                }
            ),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "item/agentMessage/delta",
                    "params": {
                        "threadId": "th_r3_34",
                        "turnId": "turn_sync_no_tid",
                        "delta": json.dumps(
                            {
                                "action": "WHISPER",
                                "kind": "owner",
                                "text": "关联通知返回的真实结果？",
                                "confidence": 0.92,
                                "topic": "correlated_owner",
                            },
                            ensure_ascii=False,
                        ),
                    },
                }
            ),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "turn/completed",
                    "params": {
                        "threadId": "th_r3_34",
                        "turnId": "turn_sync_no_tid",
                        "status": "completed",
                    },
                }
            ),
        ]
        client = CodexAppServerClient(
            stdin_stream=sent_buf,
            stdout_stream=io.StringIO("\n".join(responses) + "\n"),
        )
        decision = client.evaluate("后续再跟进")
        self.assertEqual(decision.action, "WHISPER")
        self.assertEqual(decision.kind, "owner")
        self.assertEqual(decision.text, "关联通知返回的真实结果？")
        self.assertEqual(decision.topic, "correlated_owner")

        # 2) If stream ends after threadless terminal ack without correlated turn/completed -> NO_OP + reset!
        eof_responses = responses[:3]
        client_eof = CodexAppServerClient(
            stdin_stream=io.StringIO(),
            stdout_stream=io.StringIO("\n".join(eof_responses) + "\n"),
        )
        decision_eof = client_eof.evaluate("后续再跟进")
        self.assertEqual(decision_eof.action, "NO_OP")
        self.assertGreaterEqual(client_eof.recovery_count, 1)

    def test_p0_10_codex_app_server_failed_turn_returns_noop(self) -> None:
        sent_buf = io.StringIO()
        responses = [
            json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"serverInfo": {"name": "codex-mock"}}}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "result": {"threadId": "th_fail"}}),
            json.dumps({"jsonrpc": "2.0", "id": 3, "result": {"turnId": "turn_fail"}}),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "item/agentMessage/delta",
                    "params": {
                        "threadId": "th_fail",
                        "turnId": "turn_fail",
                        "delta": '{"action":"WHISPER","kind":"gap","text":"不该发出","confidence":0.95,"topic":"x"}',
                    },
                }
            ),
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": "turn/completed",
                    "params": {
                        "threadId": "th_fail",
                        "turnId": "turn_fail",
                        "status": "failed",
                        "error": "context cancelled",
                    },
                }
            ),
        ]
        client = CodexAppServerClient(
            stdin_stream=sent_buf,
            stdout_stream=io.StringIO("\n".join(responses) + "\n"),
        )
        decision = client.evaluate("test failed turn")
        self.assertEqual(decision.action, "NO_OP")

    def test_p0_10_codex_app_server_read_deadline_timeout_does_not_block(self) -> None:
        # Use real OS pipes so `selectors.DefaultSelector` exercises non-blocking read deadline!
        r_in, w_in = os.pipe()
        r_out, w_out = os.pipe()
        try:
            stdin_f = os.fdopen(w_in, "w", encoding="utf-8", buffering=1)
            stdout_f = os.fdopen(r_out, "rb", buffering=0)
            server_in = os.fdopen(r_in, "r", encoding="utf-8", buffering=1)
            server_out = os.fdopen(w_out, "wb", buffering=0)

            def stalled_server() -> None:
                try:
                    # Respond to initialize
                    server_in.readline()
                    server_out.write(b'{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n')
                    server_out.flush()
                    # Consume initialized notification
                    server_in.readline()
                    # Respond to thread/start
                    server_in.readline()
                    server_out.write(b'{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"th_stall"}}}\n')
                    server_out.flush()
                    # Ack turn/start, then STALL forever (never send turn/completed)
                    server_in.readline()
                    server_out.write(b'{"jsonrpc":"2.0","id":3,"result":{"turn":{"id":"turn_stall"}}}\n')
                    server_out.flush()
                    time.sleep(0.5)
                except Exception:
                    pass
                finally:
                    try:
                        server_in.close()
                        server_out.close()
                    except Exception:
                        pass

            t = threading.Thread(target=stalled_server, daemon=True)
            t.start()

            client = CodexAppServerClient(
                stdin_stream=stdin_f,
                stdout_stream=stdout_f,  # type: ignore[arg-type]
                read_timeout_s=0.15,
            )
            t0 = time.monotonic()
            decision = client.evaluate("QPS 2000")
            elapsed = time.monotonic() - t0

            self.assertEqual(decision.action, "NO_OP")
            self.assertLess(elapsed, 0.45)
            self.assertGreaterEqual(client.recovery_count, 1)
            self.assertIsNotNone(client.last_error)

            stdin_f.close()
            stdout_f.close()
            t.join(timeout=1.0)
        finally:
            for fd in (r_in, w_in, r_out, w_out):
                try:
                    os.close(fd)
                except OSError:
                    pass

    def test_r27_p0_2_me_presentation_keeps_meeting_alive_across_120s_remote_silence(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            ended_ids: list[str] = []
            pipeline = DualTrackPipeline(
                meeting_id="mtg-r27-p0-2",
                meeting_dir=Path(tmpdir),
                asr=StubASR([]),
                vad=EnergyVAD(rms_threshold=0.01),
                eou=PauseEOU(pause_threshold_s=1.0),
                on_meeting_ended=ended_ids.append,
                silence_end_s=120.0,
            )
            me_speech = make_pcm16(7000, 0.2)
            them_silence = make_pcm16(0, 0.2)

            # 150 seconds of continuous local `Me` speech while `Them` is completely silent MUST NOT end meeting!
            for sec in range(0, 150):
                t = float(sec)
                pipeline.process_frame("them", them_silence, t)
                pipeline.process_frame("me", me_speech, t + 0.05)
            self.assertEqual(ended_ids, [], "Continuous Me speech MUST NOT trigger 120s meeting end")

            # Once BOTH tracks go silent for >= 120s after t=150, meeting ends cleanly!
            pipeline.process_frame("them", them_silence, 151.0)
            pipeline.process_frame("me", them_silence, 151.05)
            pipeline.process_frame("them", them_silence, 272.0)
            self.assertEqual(ended_ids, ["mtg-r27-p0-2"])

    def test_r27_p1_10_p1_11_and_model_propagation(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            statuses: list[dict[str, Any]] = []
            calls = {"asr": 0, "post": 0}

            class FlakyASR:
                def transcribe(self, pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> ASRResult:
                    calls["asr"] += 1
                    if calls["asr"] == 1:
                        raise RuntimeError("No module named 'sherpa_onnx'")
                    return ASRResult(text=f"第{calls['asr']}句有效发言", confidence=0.95)

            class FlakyEngineClient:
                def __init__(self) -> None:
                    self.received: list[dict[str, Any]] = []

                def post_ear_status(
                    self,
                    meeting_id: str,
                    ok: bool,
                    alert: str | None = None,
                    ended: bool = False,
                ) -> dict[str, Any] | None:
                    return {}

                def post_transcript(self, meeting_id: str, entry: dict[str, Any]) -> dict[str, Any] | None:
                    calls["post"] += 1
                    # Fail the first POST, succeed afterwards!
                    if calls["post"] == 1:
                        return None
                    self.received.append(entry)
                    return {"ok": True}

            flaky_client = FlakyEngineClient()
            pipeline = DualTrackPipeline(
                meeting_id="mtg-r27-asr",
                meeting_dir=Path(tmpdir),
                asr=FlakyASR(),
                vad=EnergyVAD(rms_threshold=0.01),
                eou=PauseEOU(pause_threshold_s=0.5),
                engine_client=flaky_client,
                on_ear_status=statuses.append,
            )
            speech = make_pcm16(8000, 0.2)
            silence = make_pcm16(200, 0.2)

            # Turn 1: ASR raises -> emits ok=False ear_alert!
            pipeline.process_frame("them", speech, 1.0)
            out1 = pipeline.process_frame("them", silence, 2.0)
            self.assertIsNone(out1)
            self.assertTrue(any(not s.get("ok") and "sherpa_onnx" in str(s.get("alert")) for s in statuses))

            # Turn 2: ASR succeeds (clears alert -> ok=True), first HTTP POST fails (queued in _unsent_transcripts)
            pipeline.process_frame("them", speech, 3.0)
            out2 = pipeline.process_frame("them", silence, 4.0)
            self.assertIsNotNone(out2)
            self.assertTrue(any(s.get("ok") is True for s in statuses))
            self.assertEqual(len(flaky_client.received), 0)

            # Turn 3: Retries Turn 2 AND posts Turn 3 -> BOTH delivered!
            pipeline.process_frame("them", speech, 5.0)
            out3 = pipeline.process_frame("them", silence, 6.0)
            self.assertIsNotNone(out3)
            self.assertEqual([t["text"] for t in flaky_client.received], ["第2句有效发言", "第3句有效发言"])

            # Verify codex.model propagation in load_ear_config & CodexAppServerClient
            cfg = load_ear_config(json.dumps({"codex": {"model": "codex-mini-test", "grill_reasoning_effort": "low"}}))
            self.assertEqual(cfg.grill_config.model, "codex-mini-test")
            app_client = CodexAppServerClient(model=cfg.grill_config.model)
            self.assertEqual(app_client._command, ["codex", "-m", "codex-mini-test", "app-server"])

    def test_r28_hum_termination_me_failure_alert_and_empty_apps_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            # 1) R28 P1-3: 150s of silent remote audio + local 60 Hz hum (RMS ~0.00216, non-speech) MUST terminate meeting!
            ended_ids: list[str] = []
            pipeline = DualTrackPipeline(
                meeting_id="mtg-r28-hum",
                meeting_dir=Path(tmpdir),
                asr=StubASR([]),
                vad=EnergyVAD(rms_threshold=0.01),
                eou=PauseEOU(pause_threshold_s=1.0),
                on_meeting_ended=ended_ids.append,
                silence_end_s=120.0,
            )
            them_silence = make_pcm16(0, 0.2)
            # Amplitude 71 => RMS = 71 / 32768 = 0.002166 (>= 1e-3 silence threshold, < 0.01 VAD threshold)
            me_hum = make_pcm16(71, 0.2)
            for sec in range(0, 150):
                t = float(sec)
                pipeline.process_frame("them", them_silence, t)
                pipeline.process_frame("me", me_hum, t + 0.05)
            self.assertEqual(ended_ids, ["mtg-r28-hum"], "Quiet non-speech mic hum MUST NOT block 120s meeting termination")

            # 2) R28 P1-4: Microphone (`me`) capture failure MUST emit an `ok=False` status alert!
            me_statuses: list[dict[str, Any]] = []
            pipeline2 = DualTrackPipeline(
                meeting_id="mtg-r28-me-err",
                meeting_dir=Path(tmpdir) / "m2",
                asr=StubASR([]),
                on_ear_status=me_statuses.append,
            )

            class BrokenMicSource:
                def frames(self):
                    raise OSError("input device unavailable")
                    yield b""  # pragma: no cover

            class ShortThemSource:
                def frames(self):
                    yield make_pcm16(500, 0.05)

            runner = CapturePipelineRunner(
                pipeline=pipeline2,
                them_source=ShortThemSource(),
                me_source=BrokenMicSource(),
            )
            runner.run_until_stopped(poll_interval_s=0.02)
            self.assertTrue(
                any(not s.get("ok") and "input device unavailable" in str(s.get("alert")) for s in me_statuses),
                "Broken microphone source MUST emit ok=False ear_alert",
            )

            # 3) R28 P1-5: Empty `meeting.apps` MUST fail closed in `load_ear_config` AND `AudioTeeCapture`!
            with self.assertRaises(ValueError):
                load_ear_config(json.dumps({"meeting": {"apps": []}}))
            cap_empty = AudioTeeCapture(apps=())
            with self.assertRaises(RuntimeError):
                cap_empty.resolve_command()

            # 4) R29 #3: `zero_rms_monitor` recovery on `them` MUST NOT emit `ok=True` when `me` mic
            # (or ASR) still has an active failure — it MUST re-surface the remaining active alert!
            multi_statuses: list[dict[str, Any]] = []
            pipeline3 = DualTrackPipeline(
                meeting_id="mtg-r29-multi-alert",
                meeting_dir=Path(tmpdir) / "m3",
                asr=StubASR([]),
                on_ear_status=multi_statuses.append,
            )
            pipeline3.report_me_failure("麦克风采集异常：input device unavailable")
            silent_them = make_pcm16(0, 0.2)
            active_them = make_pcm16(3000, 0.2)
            pipeline3.process_frame("them", silent_them, 0.0)
            pipeline3.process_frame("them", silent_them, 10.2)
            # Now zero_rms_monitor recovers on nonzero `them` frame while `me` mic is STILL broken:
            pipeline3.process_frame("them", active_them, 10.5)
            self.assertFalse(
                any(s.get("ok") is True for s in multi_statuses),
                f"R29 #3: zero_rms_monitor recovery MUST NOT emit ok=True while me mic is broken: {multi_statuses}",
            )
            self.assertEqual(multi_statuses[-1]["ok"], False)
            self.assertIn("input device unavailable", str(multi_statuses[-1].get("alert")))

    def test_r30_capture_ordering_tx_serialization_storage_error_retry_and_slow_asr_shutdown(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            # 1) R30 P0-4: A nonzero `me` frame queued BEFORE `OSError("mic unplugged")` MUST NOT clear the terminal mic failure!
            p04_statuses: list[dict[str, Any]] = []
            reader_done = threading.Event()
            allow_worker = threading.Event()

            class GatedVAD:
                def is_speech(self, pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> bool:
                    allow_worker.wait(timeout=2.0)
                    return EnergyVAD().is_speech(pcm16, sample_rate)

            class OneFrameThenUnplugMic:
                def frames(self):
                    yield make_pcm16(5000, 0.05)
                    raise OSError("mic unplugged")

            class EmptyThem:
                def frames(self):
                    reader_done.wait(timeout=2.0)
                    if False:
                        yield b""

            p04_pipe = DualTrackPipeline(
                meeting_id="mtg-r30-p04",
                meeting_dir=Path(tmpdir) / "p04",
                asr=StubASR([]),
                vad=GatedVAD(),
                on_ear_status=p04_statuses.append,
            )
            p04_runner = CapturePipelineRunner(
                pipeline=p04_pipe,
                them_source=EmptyThem(),
                me_source=OneFrameThenUnplugMic(),
            )
            p04_runner.start()
            # Wait until `me` reader has exited with `OSError("mic unplugged")` BEFORE worker drains the queued frame
            deadline = time.monotonic() + 2.0
            while p04_runner._t_me is not None and p04_runner._t_me.is_alive() and time.monotonic() < deadline:
                time.sleep(0.01)
            allow_worker.set()
            reader_done.set()
            p04_runner.shutdown(drain_timeout_s=2.0)
            self.assertTrue(len(p04_statuses) >= 1)
            self.assertFalse(
                any(s.get("ok") is True for s in p04_statuses),
                f"R30 P0-4: pre-failure queued frame MUST NOT emit ok=True after mic reader crashed: {p04_statuses}",
            )
            self.assertEqual(p04_statuses[-1]["ok"], False)
            self.assertIn("mic unplugged", str(p04_statuses[-1].get("alert")))

            # 2) R30 P0-5 & P1-4: Delayed recovery POST MUST NOT overwrite newer failure, AND failed status POST MUST retry!
            post_entered = threading.Event()
            release_post = threading.Event()

            class ControlledStatusClient:
                def __init__(self) -> None:
                    self.events: list[tuple[bool, str | None]] = []
                    self.drop_next = False
                    self.delay_true = False

                def post_ear_status(
                    self,
                    meeting_id: str,
                    ok: bool,
                    alert: str | None = None,
                    ended: bool = False,
                ) -> dict[str, Any] | None:
                    if self.drop_next:
                        self.drop_next = False
                        return None
                    if ok and self.delay_true:
                        self.delay_true = False
                        post_entered.set()
                        release_post.wait(timeout=2.0)
                    self.events.append((ok, alert))
                    return {"ok": True}

                def post_transcript(self, meeting_id: str, entry: dict[str, Any]) -> dict[str, Any] | None:
                    return {"ok": True}

            ctrl = ControlledStatusClient()
            p05_pipe = DualTrackPipeline(
                meeting_id="mtg-r30-p05",
                meeting_dir=Path(tmpdir) / "p05",
                asr=StubASR([]),
                engine_client=ctrl,
                started_monitoring_at_s=0.0,
            )
            # P1-4: Drop the first watchdog alert at 11s -> subsequent check at 12s MUST retry and deliver it!
            ctrl.drop_next = True
            p05_pipe.check_them_health(11.0)
            self.assertEqual(ctrl.events, [])
            p05_pipe.check_them_health(12.0)
            self.assertEqual(len(ctrl.events), 1)
            self.assertEqual(ctrl.events[-1][0], False)

            # P0-5: Delay recovery POST on worker thread while `mic down` arrives concurrently -> final state MUST be `(False, "mic down")`!
            ctrl.delay_true = True
            t_rec = threading.Thread(target=p05_pipe.process_frame, args=("them", make_pcm16(4000, 0.05), 13.0))
            t_rec.start()
            self.assertTrue(post_entered.wait(timeout=2.0))
            t_mic = threading.Thread(target=p05_pipe.report_me_failure, args=("mic down",))
            t_mic.start()
            time.sleep(0.03)
            release_post.set()
            t_rec.join(timeout=2.0)
            t_mic.join(timeout=2.0)
            self.assertEqual(ctrl.events[-1], (False, "mic down"), f"R30 P0-5: final delivered status MUST be (False, 'mic down'), got {ctrl.events}")

            # 3) R30 P0-6: Subsequent VAD call MUST NOT clear a persistent `IsADirectoryError` transcript write failure!
            p06_statuses: list[dict[str, Any]] = []
            p06_pipe = DualTrackPipeline(
                meeting_id="mtg-r30-p06",
                meeting_dir=Path(tmpdir) / "p06",
                asr=StubASR([ASRResult(text="测试落盘失败保持告警", confidence=0.95)]),
                vad=EnergyVAD(rms_threshold=0.01),
                eou=PauseEOU(pause_threshold_s=0.5),
                on_ear_status=p06_statuses.append,
            )
            p06_pipe.transcript_path.mkdir(parents=True, exist_ok=True)  # Point transcript_path at a directory!
            p06_pipe.process_frame("them", make_pcm16(7000, 0.2), 0.0)
            p06_pipe.process_frame("them", make_pcm16(0, 0.2), 1.0)
            p06_pipe.process_frame("them", make_pcm16(7000, 0.2), 2.0)
            self.assertTrue(len(p06_statuses) >= 1)
            self.assertFalse(
                any(s.get("ok") is True for s in p06_statuses),
                f"R30 P0-6: VAD speech frame MUST NOT clear persistent directory storage error: {p06_statuses}",
            )
            self.assertEqual(p06_statuses[-1]["ok"], False)

            # 4) R30 P0-7: Graceful default `shutdown()` MUST wait for an in-flight >10s ASR turn instead of losing the final utterance!
            asr_started = threading.Event()

            class SlowFinalASR:
                def transcribe(self, pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> ASRResult:
                    asr_started.set()
                    time.sleep(0.35)
                    return ASRResult(text="最后一句慢速识别完整保留", confidence=0.96)

            class SpeechThenSilenceSource:
                def frames(self):
                    yield make_pcm16(7000, 0.2)
                    time.sleep(0.02)
                    yield make_pcm16(0, 0.2)
                    time.sleep(5.0)

            clock_val = {"t": 0.0}

            def step_clock() -> float:
                clock_val["t"] += 1.0
                return clock_val["t"]

            p07_dir = Path(tmpdir) / "p07"
            p07_pipe = DualTrackPipeline(
                meeting_id="mtg-r30-p07",
                meeting_dir=p07_dir,
                asr=SlowFinalASR(),
                vad=EnergyVAD(rms_threshold=0.01),
                eou=PauseEOU(pause_threshold_s=0.5),
            )
            p07_runner = CapturePipelineRunner(
                pipeline=p07_pipe,
                them_source=SpeechThenSilenceSource(),
                clock=step_clock,
            )
            p07_runner.start()
            self.assertTrue(asr_started.wait(timeout=2.0))
            # Pass drain_timeout_s=0.1 while ASR takes 0.35s (mirrors default 10s drain_timeout_s vs 12s ASR, since worker_drain_timeout_s = max(drain*3, ...))
            p07_runner.shutdown(drain_timeout_s=0.1, worker_drain_timeout_s=2.0)
            saved_lines = (p07_dir / "transcript.jsonl").read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(saved_lines), 1)
            self.assertIn("最后一句慢速识别完整保留", saved_lines[0])

    def test_r31_close_epipe_257_turns_ended_retry_unacked_recovery_fresh_restart_and_async_status(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            # 1) R31 P1-3: `EPIPE` raised on `fh.close()` MUST retain the turn in `_unwritten_transcripts` and keep storage alert active!
            p13_dir = Path(tmpdir) / "p13"
            p13_dir.mkdir(parents=True, exist_ok=True)
            p13_pipe = DualTrackPipeline(
                meeting_id="mtg-r31-p13",
                meeting_dir=p13_dir,
                asr=StubASR([]),
            )
            real_target = p13_dir / "real-transcript.jsonl"
            fail_close = {"on": True}

            class CloseFailingWriter:
                def __init__(self) -> None:
                    self._buf: list[str] = []

                def __enter__(self):
                    return self

                def write(self, s: str) -> int:
                    self._buf.append(s)
                    return len(s)

                def flush(self) -> None:
                    pass

                def __exit__(self, exc_type, exc, tb) -> bool:
                    if fail_close["on"]:
                        raise BrokenPipeError(32, "Broken pipe on close")
                    with real_target.open("a", encoding="utf-8") as rfh:
                        for chunk in self._buf:
                            rfh.write(chunk)
                    return False

            class ProxyTranscriptPath:
                def open(self, *args, **kwargs):
                    return CloseFailingWriter()

            p13_pipe.transcript_path = ProxyTranscriptPath()  # type: ignore[assignment]
            p13_pipe.commit_turn(
                TranscriptTurn(
                    meeting_id="mtg-r31-p13",
                    track="them",
                    text="第一句关闭报错不能丢",
                    confidence=0.95,
                    started_at=1000,
                    ended_at=2000,
                    speaker="Them",
                )
            )
            self.assertEqual(len(p13_pipe._unwritten_transcripts), 1)
            self.assertIsNotNone(p13_pipe._storage_error)
            fail_close["on"] = False
            p13_pipe.commit_turn(
                TranscriptTurn(
                    meeting_id="mtg-r31-p13",
                    track="them",
                    text="第二句恢复写入一并落盘",
                    confidence=0.95,
                    started_at=3000,
                    ended_at=4000,
                    speaker="Them",
                )
            )
            persisted_p13 = [json.loads(l)["text"] for l in real_target.read_text(encoding="utf-8").splitlines() if l.strip()]
            self.assertEqual(persisted_p13, ["第一句关闭报错不能丢", "第二句恢复写入一并落盘"])
            self.assertIsNone(p13_pipe._storage_error)

            # 2) R31 P1-4: 257 turns committed during disk + HTTP outage MUST retain ALL 257 turns (including turn 0)!
            p14_dir = Path(tmpdir) / "p14"
            p14_posts: list[str] = []
            outage = {"on": True}

            class OutageClient:
                def post_ear_status(self, meeting_id: str, ok: bool, alert: str | None = None, ended: bool = False):
                    return {"ok": True}

                def post_transcript(self, meeting_id: str, entry: dict[str, Any]):
                    if outage["on"]:
                        return None
                    p14_posts.append(entry["text"])
                    return {"ok": True}

            p14_pipe = DualTrackPipeline(
                meeting_id="mtg-r31-p14",
                meeting_dir=p14_dir,
                asr=StubASR([]),
                engine_client=OutageClient(),  # type: ignore[arg-type]
            )
            p14_pipe.transcript_path.mkdir(parents=True, exist_ok=True)
            for idx in range(257):
                p14_pipe.commit_turn(
                    TranscriptTurn(
                        meeting_id="mtg-r31-p14",
                        track="them",
                        text=f"turn-{idx}",
                        confidence=0.95,
                        started_at=idx * 100,
                        ended_at=idx * 100 + 50,
                        speaker="Them",
                    )
                )
            self.assertEqual(len(p14_pipe._unwritten_transcripts), 257)
            self.assertEqual(len(p14_pipe._unsent_transcripts), 257)
            p14_pipe.transcript_path.rmdir()
            outage["on"] = False
            p14_pipe.flush_unsent_transcripts()
            disk_257 = [json.loads(l)["text"] for l in p14_pipe.transcript_path.read_text(encoding="utf-8").splitlines() if l.strip()]
            self.assertEqual(len(disk_257), 257)
            self.assertEqual(disk_257[0], "turn-0")
            self.assertEqual(disk_257[-1], "turn-256")
            self.assertEqual(len(p14_posts), 257)
            self.assertEqual(p14_posts[0], "turn-0")

            # 3) R31 P1-5, P1-6 & P1-7:
            # - P1-6: Acked alert -> receiver applies recovery while dropping HTTP ack -> recurring same alert MUST re-send!
            # - P1-7: Fresh pipeline started while receiver holds `mic down` MUST send `ok=True` on healthy frames!
            # - P1-5: Dropped first `ended=True` POST on silence termination MUST retry and deliver `ended=True` on shutdown!
            class ReceiverStateSim:
                def __init__(self) -> None:
                    self.state: tuple[bool, str | None, bool] = (True, None, False)
                    self.drop_recovery_ack = False
                    self.drop_first_ended = True

                def post_ear_status(self, meeting_id: str, ok: bool, alert: str | None = None, ended: bool = False):
                    if ended and self.drop_first_ended:
                        self.drop_first_ended = False
                        return None
                    self.state = (ok, alert, ended)
                    if ok and not ended and self.drop_recovery_ack:
                        self.drop_recovery_ack = False
                        return None
                    return {"ok": True}

                def post_transcript(self, meeting_id: str, entry: dict[str, Any]):
                    return {"ok": True}

            sim = ReceiverStateSim()
            p16_pipe = DualTrackPipeline(
                meeting_id="mtg-r31-sim",
                meeting_dir=Path(tmpdir) / "p16",
                asr=StubASR([]),
                engine_client=sim,  # type: ignore[arg-type]
                started_monitoring_at_s=0.0,
            )
            p16_pipe.check_them_health(11.0)
            self.assertEqual(sim.state[0], False)
            sim.drop_recovery_ack = True
            p16_pipe.record_them_frame_arrival(12.0)
            p16_pipe.process_frame("them", make_pcm16(4000, 0.05), 12.0)
            self.assertEqual(sim.state[0], True)  # Receiver applied recovery before dropping ack!
            # Now audio stops again -> watchdog at 25s MUST re-send `ok=False`!
            p16_pipe.check_them_health(25.0)
            self.assertEqual(sim.state[0], False, "R31 P1-6: recurring alert after unacked recovery MUST re-send!")

            # P1-7 & P1-5: Leave receiver at `(False, "mic down", False)`, start a FRESH pipeline + runner,
            # verify healthy frames clear `mic down` (`(True, None, False)`), and then 121s silence with
            # `drop_first_ended=True` retries and ends at `(True, None, True)`!
            sim.state = (False, "mic down", False)
            p17_only = DualTrackPipeline(
                meeting_id="mtg-r31-sim",
                meeting_dir=Path(tmpdir) / "p17_only",
                asr=StubASR([]),
                engine_client=sim,  # type: ignore[arg-type]
            )
            p17_only.process_frame("them", make_pcm16(4000, 0.05), 1.0)
            p17_only.process_frame("me", make_pcm16(4000, 0.05), 1.2)
            self.assertEqual(sim.state, (True, None, False), "R31 P1-7: fresh pipeline MUST clear stale mic down on healthy frames!")

            sim.state = (False, "mic down", False)
            sim.drop_first_ended = True
            stop_ev = threading.Event()
            fresh_pipe = DualTrackPipeline(
                meeting_id="mtg-r31-sim",
                meeting_dir=Path(tmpdir) / "p17",
                asr=StubASR([ASRResult(text="开场发言", confidence=0.95)]),
                engine_client=sim,  # type: ignore[arg-type]
                on_meeting_ended=lambda _m: stop_ev.set(),
            )

            class SilenceTerminationSource:
                def frames(self):
                    yield make_pcm16(4000, 0.05)
                    yield make_pcm16(0, 0.05)
                    yield make_pcm16(0, 0.05)

            ts_seq = iter([1.0, 2.0, 125.0, 126.0, 127.0])
            fresh_runner = CapturePipelineRunner(
                pipeline=fresh_pipe,
                them_source=SilenceTerminationSource(),
                stop_event=stop_ev,
                clock=lambda: next(ts_seq, 128.0),
            )
            fresh_runner.run_until_stopped(poll_interval_s=0.02)
            self.assertEqual(sim.state, (True, None, True), f"R31 P1-5/P1-7: fresh pipeline + dropped first ended POST MUST end at (True, None, True), got {sim.state}")

            # 4) R31 P1-8: Slow blocking status POSTs MUST run asynchronously off `_worker_loop` with ZERO dropped audio frames!
            class SlowStatusClient:
                def post_ear_status(self, meeting_id: str, ok: bool, alert: str | None = None, ended: bool = False):
                    time.sleep(0.25)
                    return None

                def post_transcript(self, meeting_id: str, entry: dict[str, Any]):
                    return {"ok": True}

            p18_pipe = DualTrackPipeline(
                meeting_id="mtg-r31-p18",
                meeting_dir=Path(tmpdir) / "p18",
                asr=StubASR([]),
                engine_client=SlowStatusClient(),  # type: ignore[arg-type]
            )

            class BurstAudioSource:
                def frames(self):
                    for _ in range(30):
                        yield make_pcm16(0, 0.02)
                        time.sleep(0.003)

            t_clock = {"v": 0.0}

            def burst_clock() -> float:
                t_clock["v"] += 1.0
                return t_clock["v"]

            p18_runner = CapturePipelineRunner(
                pipeline=p18_pipe,
                them_source=BurstAudioSource(),
                max_queue_size=8,
                clock=burst_clock,
            )
            p18_runner.run_until_stopped(poll_interval_s=0.02)
            self.assertEqual(p18_runner.dropped_frames, 0, "R31 P1-8: slow status POSTs MUST NOT block audio worker or drop frames")

    def test_r32_multi_utterance_drain_partial_flag_pipe_prefix_isolation_and_dead_them_no_false_end(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            # 1) R32 P1-6: 3 queued utterances whose total ASR duration exceeds `per_item_timeout` (e.g. 3 * 0.25s = 0.75s > 0.4s per_item_timeout)
            # MUST ALL 3 complete cleanly with `partial_shutdown == False` because worker makes progress on every utterance!
            class PerTurnSlowASR:
                def __init__(self) -> None:
                    self.n = 0

                def transcribe(self, pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> ASRResult:
                    self.n += 1
                    time.sleep(0.22)
                    return ASRResult(text=f"第{self.n}句完整落盘", confidence=0.95)

            class ThreeUtterancesSource:
                def frames(self):
                    for _ in range(3):
                        yield make_pcm16(7000, 0.2)
                        yield make_pcm16(0, 0.2)

            c_val = {"t": 0.0}

            def step_c() -> float:
                c_val["t"] += 1.0
                return c_val["t"]

            p16_dir = Path(tmpdir) / "r32_p16"
            p16_pipe = DualTrackPipeline(
                meeting_id="mtg-r32-p16",
                meeting_dir=p16_dir,
                asr=PerTurnSlowASR(),
                vad=EnergyVAD(rms_threshold=0.01),
                eou=PauseEOU(pause_threshold_s=0.5),
            )
            p16_runner = CapturePipelineRunner(
                pipeline=p16_pipe,
                them_source=ThreeUtterancesSource(),
                clock=step_c,
            )
            p16_runner.start()
            time.sleep(0.05)
            p16_runner.shutdown(drain_timeout_s=0.1, worker_drain_timeout_s=0.45)
            self.assertFalse(p16_runner.partial_shutdown)
            lines_3 = [json.loads(l)["text"] for l in (p16_dir / "transcript.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
            self.assertEqual(lines_3, ["第1句完整落盘", "第2句完整落盘", "第3句完整落盘"])

            # 2) R32 P1-9: Partial prefix written before `BlockingIOError` on a non-seekable sink MUST isolate retry with `\n`!
            raw_sink: list[str] = []
            fail_partial = {"once": True}

            class PartialPipeWriter:
                def __enter__(self):
                    return self

                def write(self, s: str) -> int:
                    if fail_partial["once"]:
                        fail_partial["once"] = False
                        raw_sink.append(s[:18])  # Write broken prefix without trailing `\n`!
                        raise BlockingIOError("pipe full mid-record")
                    raw_sink.append(s)
                    return len(s)

                def flush(self) -> None:
                    pass

                def __exit__(self, exc_type, exc, tb) -> bool:
                    return False

            class PipePathProxy:
                def open(self, *args, **kwargs):
                    return PartialPipeWriter()

            p19_pipe = DualTrackPipeline(
                meeting_id="mtg-r32-p19",
                meeting_dir=Path(tmpdir) / "r32_p19",
                asr=StubASR([]),
            )
            p19_pipe.transcript_path = PipePathProxy()  # type: ignore[assignment]
            p19_pipe.commit_turn(
                TranscriptTurn(
                    meeting_id="mtg-r32-p19",
                    track="them",
                    text="半行中断后重试独立成行",
                    confidence=0.95,
                    started_at=1000,
                    ended_at=2000,
                    speaker="Them",
                )
            )
            self.assertEqual(len(p19_pipe._unwritten_transcripts), 1)
            p19_pipe.flush_unsent_transcripts()
            self.assertEqual(len(p19_pipe._unwritten_transcripts), 0)
            combined_stream = "".join(raw_sink)
            valid_objs = []
            for ln in combined_stream.splitlines():
                ln = ln.strip()
                if not ln:
                    continue
                try:
                    valid_objs.append(json.loads(ln))
                except Exception:
                    pass
            self.assertEqual(len(valid_objs), 1, f"R32 P1-9: retried JSON record MUST be on its own clean parseable line, got: {combined_stream!r}")
            self.assertEqual(valid_objs[0]["text"], "半行中断后重试独立成行")

            # 3) R32 P1-10: Terminal `them` capture failure + silent `me` frames at 1s, 2s, 123s with 0 remote frames MUST NOT emit `ended: True`!
            ended_events: list[dict[str, Any]] = []
            p110_pipe = DualTrackPipeline(
                meeting_id="mtg-r32-p110",
                meeting_dir=Path(tmpdir) / "r32_p110",
                asr=StubASR([]),
                on_ear_status=ended_events.append,
            )
            p110_pipe.report_them_failure("系统音频采集启动失败")
            silent_me = make_pcm16(0, 0.05)
            p110_pipe.process_frame("me", silent_me, 1.0)
            p110_pipe.process_frame("me", silent_me, 2.0)
            p110_pipe.process_frame("me", silent_me, 123.0)
            self.assertFalse(
                any(ev.get("ended") is True for ev in ended_events),
                f"R32 P1-10: dead remote capture with silent mic MUST NOT end scheduled meeting: {ended_events}",
            )

    def test_r33_shutdown_asr_error_partial_flag_non_speech_them_hiss_and_new_file_enospc_truncate(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            # 1) R33 P1-7: Buffered speech + `asr.transcribe()` raising during `shutdown()` flush MUST set `partial_shutdown = True`!
            class RaisingASR:
                def transcribe(self, pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> ASRResult:
                    raise RuntimeError("ONNX model OOM during shutdown flush")

            class NeverCompleteEOU:
                def is_turn_complete(self, pcm16: bytes, silence_s: float, transcript: str = "") -> bool:
                    return False

            p17_pipe = DualTrackPipeline(
                meeting_id="mtg-r33-p17",
                meeting_dir=Path(tmpdir) / "r33_p17",
                asr=RaisingASR(),
                vad=EnergyVAD(rms_threshold=0.01),
                eou=NeverCompleteEOU(),
            )
            p17_pipe.process_frame("them", make_pcm16(8000, 0.2), 1.0)
            p17_runner = CapturePipelineRunner(pipeline=p17_pipe, them_source=None, me_source=None)
            p17_runner.shutdown(drain_timeout_s=0.1)
            self.assertIsNotNone(p17_pipe._asr_error)
            self.assertTrue(
                p17_runner.partial_shutdown,
                "R33 P1-7: ASR exception losing buffered utterance during shutdown MUST set partial_shutdown = True",
            )

            # 2) R33 P1-8: Scheduled meeting + 1 non-speech `them` hiss frame (`amplitude=100`, `rms >= 0.001`, `is_speech=False`)
            # -> `report_them_failure` -> silent `me` frames at t=2 and t=123 MUST NOT emit `ended=True`!
            r33_ended: list[dict[str, Any]] = []
            p18_pipe = DualTrackPipeline(
                meeting_id="mtg-r33-p18",
                meeting_dir=Path(tmpdir) / "r33_p18",
                asr=StubASR([]),
                vad=EnergyVAD(rms_threshold=0.02),  # amplitude=100 (~0.00305) is non-speech!
                on_ear_status=r33_ended.append,
                meeting_started_at_s=0.0,
            )
            p18_pipe.record_them_frame_arrival(1.0)
            p18_pipe.process_frame("them", make_pcm16(100, 0.05), 1.0)
            p18_pipe.report_them_failure("audiotee process exited unexpectedly")
            silent_me = make_pcm16(0, 0.05)
            p18_pipe.process_frame("me", silent_me, 2.0)
            p18_pipe.process_frame("me", silent_me, 123.0)
            self.assertFalse(
                any(ev.get("ended") is True for ev in r33_ended),
                f"R33 P1-8: non-speech remote hiss before terminal remote failure MUST NOT allow silent mic to end meeting: {r33_ended}",
            )

            # 3) R33 P1-9: Absent `transcript.jsonl` + `ENOSPC` after first 8 bytes on initial append -> retry MUST produce clean JSONL!
            p19_dir = Path(tmpdir) / "r33_p19"
            p19_dir.mkdir(parents=True, exist_ok=True)
            real_jsonl = p19_dir / "transcript.jsonl"
            self.assertFalse(real_jsonl.exists())
            enospc_once = {"first": True}
            real_open = Path.open

            class PartialRealFileWrapper:
                def __init__(self, fh):
                    self._fh = fh

                def __enter__(self):
                    self._fh.__enter__()
                    return self

                def write(self, s: str) -> int:
                    if enospc_once["first"]:
                        enospc_once["first"] = False
                        self._fh.write(s[:8])
                        self._fh.flush()
                        raise OSError(28, "No space left on device")
                    return self._fh.write(s)

                def flush(self) -> None:
                    self._fh.flush()

                def __exit__(self, exc_type, exc, tb) -> bool:
                    return self._fh.__exit__(exc_type, exc, tb)

            def patched_open(self_path, mode="r", *args, **kwargs):
                fh = real_open(self_path, mode, *args, **kwargs)
                if self_path == real_jsonl and "a" in mode:
                    return PartialRealFileWrapper(fh)
                return fh

            p19_pipe = DualTrackPipeline(
                meeting_id="mtg-r33-p19",
                meeting_dir=p19_dir,
                asr=StubASR([]),
            )
            with unittest.mock.patch.object(Path, "open", patched_open):
                p19_pipe.commit_turn(
                    TranscriptTurn(
                        meeting_id="mtg-r33-p19",
                        track="them",
                        text="captured",
                        confidence=0.95,
                        started_at=1000,
                        ended_at=2000,
                        speaker="Them",
                    )
                )
                self.assertEqual(len(p19_pipe._unwritten_transcripts), 1)
                p19_pipe.flush_unsent_transcripts()
                self.assertEqual(len(p19_pipe._unwritten_transcripts), 0)

            disk_lines = [ln for ln in real_jsonl.read_text(encoding="utf-8").splitlines() if ln.strip()]
            self.assertEqual(len(disk_lines), 1, f"R33 P1-9: expected exactly 1 clean JSONL line, got {disk_lines!r}")
            self.assertEqual(json.loads(disk_lines[0])["text"], "captured")

    def test_r34_double_truncate_failure_clean_overwrite_and_dropped_frames_partial_shutdown(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            # 1) R34 P1-4: Absent `transcript.jsonl` + `ENOSPC` after 8 bytes + BOTH immediate AND retry `os.truncate` failing
            # -> retry MUST either cleanly overwrite via `unlink`/`open("w")` (zero corrupt line) OR flag `has_unpersisted_data() == True`!
            p14_dir = Path(tmpdir) / "r34_p14"
            p14_dir.mkdir(parents=True, exist_ok=True)
            p14_jsonl = p14_dir / "transcript.jsonl"
            enospc_state = {"first": True}
            real_open = Path.open

            class PartialEightByteWriter:
                def __init__(self, fh):
                    self._fh = fh

                def __enter__(self):
                    self._fh.__enter__()
                    return self

                def write(self, s: str) -> int:
                    if enospc_state["first"]:
                        enospc_state["first"] = False
                        self._fh.write(s[:8])
                        self._fh.flush()
                        raise OSError(28, "No space left on device")
                    return self._fh.write(s)

                def flush(self) -> None:
                    self._fh.flush()

                def __exit__(self, exc_type, exc, tb) -> bool:
                    return self._fh.__exit__(exc_type, exc, tb)

            def patched_open_r34(self_path, mode="r", *args, **kwargs):
                fh = real_open(self_path, mode, *args, **kwargs)
                if self_path == p14_jsonl and ("a" in mode or "w" in mode):
                    return PartialEightByteWriter(fh)
                return fh

            p14_pipe = DualTrackPipeline(
                meeting_id="mtg-r34-p14",
                meeting_dir=p14_dir,
                asr=StubASR([]),
            )
            with (
                unittest.mock.patch.object(Path, "open", patched_open_r34),
                unittest.mock.patch("os.truncate", side_effect=OSError(28, "truncate failed twice")),
            ):
                p14_pipe.commit_turn(
                    TranscriptTurn(
                        meeting_id="mtg-r34-p14",
                        track="them",
                        text="double-truncate-clean",
                        confidence=0.95,
                        started_at=1000,
                        ended_at=2000,
                        speaker="Them",
                    )
                )
                p14_pipe.flush_unsent_transcripts()

            lines_out = [ln for ln in p14_jsonl.read_text(encoding="utf-8").splitlines() if ln.strip()]
            self.assertEqual(len(lines_out), 1, f"R34 P1-4: unlink/open('w') fallback MUST leave zero corrupt prefix lines, got {lines_out!r}")
            self.assertEqual(json.loads(lines_out[0])["text"], "double-truncate-clean")
            self.assertFalse(p14_pipe.has_unpersisted_data())

            # Also verify when BOTH `os.truncate`, `Path.unlink`, AND `open("w")` fail (append-only fault),
            # `has_unpersisted_data()` MUST remain `True` (`partial_shutdown = True`)!
            p14b_dir = Path(tmpdir) / "r34_p14b"
            p14b_dir.mkdir(parents=True, exist_ok=True)
            p14b_jsonl = p14b_dir / "transcript.jsonl"
            enospc_b = {"first": True}

            def patched_open_append_only(self_path, mode="r", *args, **kwargs):
                if self_path == p14b_jsonl and "w" in mode:
                    raise PermissionError("append-only file rejects mode w")
                fh = real_open(self_path, mode, *args, **kwargs)
                if self_path == p14b_jsonl and "a" in mode:
                    class AppendOnlyPartial(PartialEightByteWriter):
                        def write(self_inner, s: str) -> int:
                            if enospc_b["first"]:
                                enospc_b["first"] = False
                                self_inner._fh.write(s[:8])
                                self_inner._fh.flush()
                                raise OSError(28, "ENOSPC")
                            return self_inner._fh.write(s)
                    return AppendOnlyPartial(fh)
                return fh

            p14b_pipe = DualTrackPipeline(
                meeting_id="mtg-r34-p14b",
                meeting_dir=p14b_dir,
                asr=StubASR([]),
            )
            with (
                unittest.mock.patch.object(Path, "open", patched_open_append_only),
                unittest.mock.patch.object(Path, "unlink", side_effect=PermissionError("unlink blocked")),
                unittest.mock.patch("os.truncate", side_effect=OSError(28, "truncate blocked")),
            ):
                p14b_pipe.commit_turn(
                    TranscriptTurn(
                        meeting_id="mtg-r34-p14b",
                        track="them",
                        text="append-only-isolated",
                        confidence=0.95,
                        started_at=1000,
                        ended_at=2000,
                        speaker="Them",
                    )
                )
                p14b_pipe.flush_unsent_transcripts()

            self.assertTrue(
                p14b_pipe.has_unpersisted_data(),
                "R34 P1-4: uncleaned corrupt prefix line MUST keep has_unpersisted_data() == True",
            )

            # 2) R34 P1-5: Queue overflow evicting speech frames (`dropped_frames=40`) MUST set `partial_shutdown = True`!
            worker_gate = threading.Event()
            entered_first = threading.Event()

            class StallingVAD:
                def __init__(self) -> None:
                    self._first = True

                def is_speech(self, pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> bool:
                    if self._first:
                        self._first = False
                        entered_first.set()
                        worker_gate.wait(timeout=5.0)
                    return compute_pcm16_rms(pcm16) >= 0.01

            p15_pipe = DualTrackPipeline(
                meeting_id="mtg-r34-p15",
                meeting_dir=Path(tmpdir) / "r34_p15",
                asr=StubASR([ASRResult(text="speech", confidence=0.95)]),
                vad=StallingVAD(),
            )
            p15_runner = CapturePipelineRunner(pipeline=p15_pipe, them_source=None, me_source=None)
            p15_runner.start()
            p15_runner._enqueue_frame(("them", make_pcm16(0, 0.05), 0.0))
            self.assertTrue(entered_first.wait(timeout=2.0))
            for idx in range(40):
                p15_runner._enqueue_frame(("them", make_pcm16(8000, 0.05), 1.0 + idx * 0.05))
            for idx in range(256):
                p15_runner._enqueue_frame(("them", make_pcm16(0, 0.05), 5.0 + idx * 0.05))
            self.assertEqual(p15_runner.dropped_frames, 40)
            worker_gate.set()
            p15_runner.shutdown(drain_timeout_s=0.5)
            self.assertTrue(
                p15_runner.partial_shutdown,
                "R34 P1-5: dropped capture frames MUST mark partial_shutdown = True (exit code 2)",
            )

    def test_r35_prefix_rewrite_partial_failure_preserves_committed_row_and_mic_overflow_sets_partial_shutdown(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            # 1) R35 P1-5: Start with 1 committed valid JSONL row -> fail append #2 after 8 bytes -> reject both truncations
            # -> fail `wb` temp rewrite after 8 bytes -> allow next retry to succeed!
            # Original row MUST stay intact, new row MUST be valid JSONL, and `partial_shutdown` MUST be False!
            p15_dir = Path(tmpdir) / "r35_p15"
            p15_dir.mkdir(parents=True, exist_ok=True)
            p15_jsonl = p15_dir / "transcript.jsonl"
            p15_pipe = DualTrackPipeline(
                meeting_id="mtg-r35-p15",
                meeting_dir=p15_dir,
                asr=StubASR([]),
            )
            p15_pipe.commit_turn(
                TranscriptTurn(
                    meeting_id="mtg-r35-p15",
                    track="them",
                    text="row1_committed",
                    confidence=0.95,
                    started_at=1000,
                    ended_at=2000,
                    speaker="Them",
                )
            )
            self.assertEqual(len(p15_pipe._unwritten_transcripts), 0)

            fault_state = {"fail_append": True, "fail_wb": True}
            real_open = Path.open

            class FaultyWriter:
                def __init__(self, fh, is_wb: bool):
                    self._fh = fh
                    self._is_wb = is_wb

                def __enter__(self):
                    self._fh.__enter__()
                    return self

                def write(self, data):
                    if not self._is_wb and fault_state["fail_append"]:
                        fault_state["fail_append"] = False
                        self._fh.write(data[:8])
                        self._fh.flush()
                        raise OSError(28, "ENOSPC on append")
                    if self._is_wb and fault_state["fail_wb"]:
                        fault_state["fail_wb"] = False
                        self._fh.write(data[:8])
                        self._fh.flush()
                        raise OSError(28, "ENOSPC on wb rewrite")
                    return self._fh.write(data)

                def flush(self) -> None:
                    self._fh.flush()

                def __exit__(self, exc_type, exc, tb) -> bool:
                    return self._fh.__exit__(exc_type, exc, tb)

            def patched_open_r35(self_path, mode="r", *args, **kwargs):
                fh = real_open(self_path, mode, *args, **kwargs)
                if self_path.parent == p15_dir and ("a" in mode or "wb" in mode):
                    return FaultyWriter(fh, is_wb=("wb" in mode))
                return fh

            with (
                unittest.mock.patch.object(Path, "open", patched_open_r35),
                unittest.mock.patch("os.truncate", side_effect=OSError(28, "truncate blocked")),
            ):
                p15_pipe.commit_turn(
                    TranscriptTurn(
                        meeting_id="mtg-r35-p15",
                        track="them",
                        text="row2_recovered",
                        confidence=0.95,
                        started_at=3000,
                        ended_at=4000,
                        speaker="Them",
                    )
                )
                # Retry 1: `wb` temp rewrite fails after 8 bytes (without destroying row1 in transcript.jsonl!)
                p15_pipe.flush_unsent_transcripts()
                self.assertEqual(len(p15_pipe._unwritten_transcripts), 1)
                # Retry 2: succeeds via atomic temp rewrite + os.replace!
                p15_pipe.flush_unsent_transcripts()
                self.assertEqual(len(p15_pipe._unwritten_transcripts), 0)

            rows_after = [json.loads(ln)["text"] for ln in p15_jsonl.read_text(encoding="utf-8").splitlines() if ln.strip()]
            self.assertEqual(rows_after, ["row1_committed", "row2_recovered"], f"R35 P1-5: both committed and retried rows MUST survive intact, got {rows_after!r}")
            self.assertFalse(p15_pipe.has_unpersisted_data())

            # 2) R35 P1-7: Feed real `MicrophoneCapture` 40 `RawInputStream.read()` results with `overflowed=True`
            # -> `dropped_frames == 40` and `partial_shutdown == True`!
            from ear import MicrophoneCapture

            mic_cap = MicrophoneCapture()

            class FakeRawInputStream:
                def __init__(self, **kwargs):
                    self._reads = 0

                def __enter__(self):
                    return self

                def __exit__(self, exc_type, exc, tb):
                    return False

                def read(self, blocksize: int):
                    self._reads += 1
                    if self._reads >= 40:
                        mic_cap.stop()
                    return (b"\x00\x00" * blocksize, True)

            fake_sd = type("FakeSoundDevice", (), {"RawInputStream": FakeRawInputStream})()
            p17_pipe = DualTrackPipeline(
                meeting_id="mtg-r35-p17",
                meeting_dir=Path(tmpdir) / "r35_p17",
                asr=StubASR([]),
            )
            p17_runner = CapturePipelineRunner(pipeline=p17_pipe, them_source=None, me_source=mic_cap)
            with unittest.mock.patch.dict(sys.modules, {"sounddevice": fake_sd}):
                p17_runner.run_until_stopped(poll_interval_s=0.02)
            self.assertEqual(p17_runner.dropped_frames, 40, "R35 P1-7: driver overflow MUST increment dropped_frames")
            self.assertTrue(p17_runner.partial_shutdown, "R35 P1-7: driver overflow MUST set partial_shutdown = True")

    def test_r36_stale_prefix_snapshot_invalidation_and_terminal_mic_failure_partial_shutdown(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            # 1) R36 P1-7: Commit A -> partially fail B's append & fail temp rewrite, let exception-handler truncate
            # succeed -> retry B cleanly ([A, B]) -> partially fail C's append & deny truncate so atomic replacement runs
            # -> final file MUST be [A, B, C] (never [A, C]!) and has_unpersisted_data() === False!
            p17_dir = Path(tmpdir) / "r36_p17"
            p17_pipe = DualTrackPipeline(
                meeting_id="mtg-r36-p17",
                meeting_dir=p17_dir,
                asr=StubASR([]),
            )
            p17_pipe.commit_turn(
                TranscriptTurn(
                    meeting_id="mtg-r36-p17",
                    track="them",
                    text="row_A",
                    confidence=0.95,
                    started_at=1000,
                    ended_at=2000,
                    speaker="Them",
                )
            )
            real_open = Path.open
            real_truncate = os.truncate
            phase = {"step": "fail_B_append"}

            class R36Writer:
                def __init__(self, fh):
                    self._fh = fh

                def __enter__(self):
                    self._fh.__enter__()
                    return self

                def __exit__(self, exc_type, exc, tb):
                    return self._fh.__exit__(exc_type, exc, tb)

                def write(self, data):
                    st = phase["step"]
                    if st == "fail_B_append" and isinstance(data, str) and "row_B" in data:
                        self._fh.write(data[:10])
                        self._fh.flush()
                        raise OSError(28, "No space left during B append")
                    if st == "fail_B_tmp" and isinstance(data, (bytes, bytearray)):
                        self._fh.write(data[:6])
                        self._fh.flush()
                        raise OSError(28, "No space left during B tmp rewrite")
                    if st == "fail_C_append" and isinstance(data, str) and "row_C" in data:
                        self._fh.write(data[:10])
                        self._fh.flush()
                        raise OSError(28, "No space left during C append")
                    return self._fh.write(data)

                def flush(self):
                    return self._fh.flush()

            def patched_open_r36(self_path, mode="r", *args, **kwargs):
                fh = real_open(self_path, mode, *args, **kwargs)
                if self_path.parent == p17_dir and ("a" in mode or "wb" in mode):
                    return R36Writer(fh)
                return fh

            def patched_truncate_r36(path_arg, length):
                st = phase["step"]
                # Block initial rollback truncate during fail_B_tmp (so _clean_prefix_snapshot = [A] is cached!),
                # then allow exception-handler truncate after temp rewrite fails!
                if st == "fail_B_tmp":
                    phase["step"] = "allow_B_exc_truncate"
                    raise OSError(1, "pre-rewrite truncate denied")
                if st == "deny_C_truncate":
                    raise OSError(1, "C truncate denied")
                return real_truncate(path_arg, length)

            with (
                unittest.mock.patch.object(Path, "open", patched_open_r36),
                unittest.mock.patch("os.truncate", side_effect=patched_truncate_r36),
            ):
                # Partially fail B append while denying exception-handler truncate so _had_partial_write = True
                phase["step"] = "fail_B_append"
                with unittest.mock.patch("os.truncate", side_effect=OSError(1, "B append truncate denied")):
                    p17_pipe.commit_turn(
                        TranscriptTurn(
                            meeting_id="mtg-r36-p17",
                            track="them",
                            text="row_B",
                            confidence=0.95,
                            started_at=2000,
                            ended_at=3000,
                            speaker="Them",
                        )
                    )
                # Flush 1: pre-rewrite truncate denied -> caches _clean_prefix_snapshot=[A] -> temp rewrite fails -> exc truncate SUCCEEDS!
                phase["step"] = "fail_B_tmp"
                p17_pipe.flush_unsent_transcripts()
                self.assertIsNone(p17_pipe._clean_prefix_snapshot, "R36 P1-7: exc-handler truncate MUST clear _clean_prefix_snapshot")

                # Flush 2: B succeeds cleanly -> file now has [row_A, row_B]
                phase["step"] = "ok_B"
                p17_pipe.flush_unsent_transcripts()
                self.assertEqual(len(p17_pipe._unwritten_transcripts), 0)

                # Partially fail C append with truncate denied
                phase["step"] = "fail_C_append"
                with unittest.mock.patch("os.truncate", side_effect=OSError(1, "C append truncate denied")):
                    p17_pipe.commit_turn(
                        TranscriptTurn(
                            meeting_id="mtg-r36-p17",
                            track="them",
                            text="row_C",
                            confidence=0.95,
                            started_at=3000,
                            ended_at=4000,
                            speaker="Them",
                        )
                    )
                # Flush C with truncate denied so atomic replacement runs!
                phase["step"] = "deny_C_truncate"
                p17_pipe.flush_unsent_transcripts()

            final_rows = [
                json.loads(ln)["text"]
                for ln in (p17_dir / "transcript.jsonl").read_text(encoding="utf-8").splitlines()
                if ln.strip()
            ]
            self.assertEqual(final_rows, ["row_A", "row_B", "row_C"], f"R36 P1-7: row_B MUST NOT be erased by stale snapshot, got {final_rows!r}")
            self.assertFalse(p17_pipe.has_unpersisted_data())

            # 2) R36 P1-9: Terminal microphone failure (`OSError("input device disconnected")`) while `Them` supplies a frame
            # MUST set `runner.partial_shutdown == True` even when `dropped_frames == 0`!
            class DisconnectingMicSource:
                def frames(self):
                    raise OSError("input device disconnected")
                    yield b""  # pragma: no cover

                def stop(self) -> None:
                    pass

            class OneFrameThemSource:
                def __init__(self, runner_ref_holder: dict[str, Any]) -> None:
                    self._holder = runner_ref_holder

                def frames(self):
                    yield make_pcm16(0, 0.2)
                    time.sleep(0.05)
                    if "runner" in self._holder:
                        self._holder["runner"].stop_event.set()

                def stop(self) -> None:
                    pass

            holder: dict[str, Any] = {}
            p19_pipe = DualTrackPipeline(
                meeting_id="mtg-r36-p19",
                meeting_dir=Path(tmpdir) / "r36_p19",
                asr=StubASR([]),
            )
            p19_runner = CapturePipelineRunner(
                pipeline=p19_pipe,
                them_source=OneFrameThemSource(holder),
                me_source=DisconnectingMicSource(),
            )
            holder["runner"] = p19_runner
            p19_runner.run_until_stopped(poll_interval_s=0.02)
            self.assertEqual(p19_runner.dropped_frames, 0)
            self.assertTrue(p19_pipe.has_capture_failure(), "R36 P1-9: terminal mic error MUST set has_capture_failure()")
            self.assertTrue(p19_runner.partial_shutdown, "R36 P1-9: terminal mic failure MUST set partial_shutdown = True")

            # 3) R37 P1-6: Real `install_signal_handlers(stop_event, signal_box)` records SIGTERM (`15`) so `main()`
            # returns `143` (`128 + SIGTERM`) instead of `0`, allowing `MeetingJobRunner` to distinguish unsolicited
            # external `SIGTERM` from natural 120s silence auto-end!
            from ear import install_signal_handlers, restore_signal_handlers
            import signal as py_signal

            sig_stop = threading.Event()
            sig_box: dict[str, Any] = {}
            prev_h = install_signal_handlers(sig_stop, sig_box)
            try:
                os.kill(os.getpid(), py_signal.SIGTERM)
                self.assertTrue(sig_stop.wait(timeout=1.0))
                self.assertEqual(sig_box.get("signum"), int(py_signal.SIGTERM))
                self.assertEqual(128 + int(sig_box["signum"]), 143)
            finally:
                restore_signal_handlers(prev_h)

    def test_v2_runtime_advisor_kinds_relaxed_length_and_talking_points(self) -> None:
        # 1) Verify all Runtime Advisor kinds, icons, labels, and relaxed <=90 char limit
        self.assertEqual(WHISPER_ICONS["fact_check"], "⚡")
        self.assertEqual(WHISPER_ICONS["stance"], "🧭")
        self.assertEqual(WHISPER_ICONS["mentioned"], "🎯")
        self.assertEqual(WHISPER_ICONS["qa_reply"], "💬")
        self.assertEqual(ADVISOR_LABELS["fact_check"], "事实纠偏")
        self.assertEqual(ADVISOR_LABELS["stance"], "拍板立场")
        self.assertEqual(ADVISOR_LABELS["mentioned"], "点名替答")
        self.assertEqual(ADVISOR_LABELS["qa_reply"], "会中问答")
        self.assertEqual(MAX_WHISPER_CHARS["fact_check"], 90)
        self.assertEqual(MAX_WHISPER_CHARS["stance"], 90)
        self.assertEqual(MAX_WHISPER_CHARS["qa_reply"], 90)
        self.assertIn("fact_check", DEFAULT_GRILL_INSTRUCTIONS)
        self.assertIn("stance", DEFAULT_GRILL_INSTRUCTIONS)
        self.assertIn("talking_points", DEFAULT_GRILL_INSTRUCTIONS)

        # 60-char conclusion (> old rigid 35-char limit, <= new 90-char limit) MUST NOT be truncated!
        sixty_char_fact = (
            "be-flow 仓库 MR !4521 显示限流阈值实际是 5000 QPS 且未开启自动降级，与对方说的 2000 QPS 存在偏差"
        )
        self.assertGreater(len(sixty_char_fact), 35)
        self.assertLessEqual(len(sixty_char_fact), 90)
        self.assertEqual(enforce_whisper_length("fact_check", sixty_char_fact), sixty_char_fact)

        # Over-90-char conclusion truncates gracefully to <= 90 chars with ellipsis
        long_stance = "建议采用先灰度 5% 流量观察 24 小时再分批切流的折中方案，前提是先补齐配置中心一键回滚开关、监控告警基线以及明确值班研发负责人与止损阈值，避免周五晚间全量变更引发连锁超时事故造成严重线上资损风险"
        self.assertGreater(len(long_stance), 90)
        clipped = enforce_whisper_length("stance", long_stance)
        self.assertLessEqual(len(clipped), 90)
        self.assertTrue(clipped.endswith("…"))

        # 2) parse_grill_decision parses new kinds + talking_points + source_quote cleanly
        raw_json = json.dumps(
            {
                "action": "WHISPER",
                "kind": "stance",
                "text": "建议先灰度 5% 观察 P99 再放量，条件是补齐一键回滚开关",
                "confidence": 0.93,
                "topic": "灰度切流方案",
                "source_quote": "我们直接今晚切 100% 流量上新版",
                "talking_points": [
                    "先灰度 5% 验证 P99 和错误率",
                    "要求补齐配置中心一键回滚开关",
                    "放量窗口避开晚高峰",
                ],
            },
            ensure_ascii=False,
        )
        parsed = parse_grill_decision(raw_json)
        self.assertEqual(parsed.action, "WHISPER")
        self.assertEqual(parsed.kind, "stance")
        self.assertEqual(len(parsed.talking_points), 3)
        self.assertEqual(parsed.source_quote, "我们直接今晚切 100% 流量上新版")

        # 3) Stance/architecture keyword bypasses 15s wait and emits talking_points in payload
        clock = FakeClock()
        emitted: list[dict[str, Any]] = []
        backend = StubGrillBackend(lambda _p: parsed)
        engine = GrillEngine(
            meeting_id="mtg-v2-advisor",
            backend=backend,
            on_whisper=emitted.append,
            clock=clock,
        )
        res = engine.on_turn(self._make_turn(clock, "这块是直接切流还是先灰度兜底，需要拍个板", duration_s=2.0))
        self.assertIsNotNone(res)
        assert res is not None
        self.assertEqual(res["kind"], "stance")
        self.assertEqual(res["icon"], "🧭")
        self.assertEqual(res["talking_points"], list(parsed.talking_points))
        self.assertEqual(len(emitted), 1)

        # 4) Engine-driven qa_reply helper emits 💬 whisper with talking_points
        qa_payload = engine.emit_qa_reply(
            "MR !4521 已在昨晚合并，当前灰度比例 10%，无 P0 告警。",
            source_quote="bytedcli codebase mr view 4521",
            topic="会中查证",
            talking_points=["MR !4521 已合入主干", "当前灰度 10% 指标平稳"],
        )
        self.assertIsNotNone(qa_payload)
        assert qa_payload is not None
        self.assertEqual(qa_payload["kind"], "qa_reply")
        self.assertEqual(qa_payload["icon"], "💬")
        self.assertEqual(len(qa_payload["talking_points"]), 2)
        self.assertEqual(len(emitted), 2)

    def test_v2_context_path_periodic_hot_reload_feeds_new_facts_into_prompt(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            ctx_file = Path(tmpdir) / "context.md"
            ctx_file.write_text("# 会前背景\n初始结论：QPS 基线为 2000。\n", encoding="utf-8")

            clock = FakeClock(start=1_700_000_000.0)
            backend = StubGrillBackend(
                lambda p: GrillDecision(
                    action="WHISPER",
                    kind="fact_check",
                    text="代码与压测报告显示实际瓶颈在 Redis 连接池上限 500，不是 QPS 2000",
                    confidence=0.94,
                    topic="redis_pool_fact",
                    source_quote="bytedcli 实时查证：redis.max_conns = 500",
                    talking_points=("线上配置 max_conns=500", "建议先扩容连接池再压测"),
                )
                if "redis.max_conns = 500" in p
                else GrillDecision(action="NO_OP")
            )

            cfg = load_ear_config(
                json.dumps({"meeting": {"grill": {"context_reload_interval_s": 8.0, "cadence_s": 15.0}}})
            )
            self.assertEqual(cfg.grill_config.context_reload_interval_s, 8.0)

            engine = GrillEngine(
                meeting_id="mtg-hot-ctx",
                backend=backend,
                config=cfg.grill_config,
                context_path=ctx_file,
                clock=clock,
            )
            self.assertEqual(engine.context_reload_count, 1)

            # Turn 1: initial context.md is included, returns NO_OP
            out1 = engine.on_turn(self._make_turn(clock, "目前 QPS 2000 应该没问题", duration_s=2.0))
            self.assertIsNone(out1)
            self.assertIn("初始结论：QPS 基线为 2000", backend.prompts[-1])

            # Engine writes new bytedcli/code fact into context.md mid-meeting
            ctx_file.write_text(
                "# 会中实时查证补充\n- bytedcli 实时查证：redis.max_conns = 500，压测 2500 QPS 已触发连接池耗尽。\n",
                encoding="utf-8",
            )

            # Within reload interval (+3s < 8s): throttled, does not re-read yet
            clock.advance(3.0)
            self.assertFalse(engine.reload_context_if_changed(clock.now))

            # After reload interval (+6s => total +9s >= 8s): automatically hot-reloads on next turn!
            clock.advance(6.0)
            out2 = engine.on_turn(self._make_turn(clock, "我们把 QPS 压到 3000 应该没瓶颈", duration_s=2.0))
            self.assertIsNotNone(out2)
            assert out2 is not None
            self.assertEqual(engine.context_reload_count, 2)
            self.assertIn("redis.max_conns = 500", backend.prompts[-1])
            self.assertEqual(out2["kind"], "fact_check")
            self.assertEqual(out2["icon"], "⚡")
            self.assertGreater(len(out2["text"]), 30)
            self.assertEqual(len(out2["talking_points"]), 2)

            # Missing context file later must NEVER crash GrillEngine
            ctx_file.unlink()
            clock.advance(10.0)
            self.assertFalse(engine.reload_context_if_changed(clock.now))


if __name__ == "__main__":
    unittest.main()
