"""Dual-track local meeting audio capture, VAD, ASR, semantic EOU, and Grill pipeline (spy-ear).

Optional ML libraries (`sherpa_onnx`, `onnxruntime`, `mlx_whisper`, `sounddevice`) are imported
lazily behind clean adapter interfaces so unit tests and lightweight environments work using
only the Python standard library.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import queue
import signal
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, IO, Iterator, Optional, Protocol, Sequence

# Allow running both as `python3 ear/ear.py` and imported via `ear/tests`
_EAR_DIR = str(Path(__file__).resolve().parent)
if _EAR_DIR not in sys.path:
    sys.path.insert(0, _EAR_DIR)

from grill import (  # noqa: E402
    CodexAppServerClient,
    DEFAULT_GRILL_INSTRUCTIONS,
    GrillConfig,
    GrillEngine,
    TranscriptTurn,
)

SAMPLE_RATE = 16000
SAMPLE_WIDTH_BYTES = 2
ZERO_RMS_THRESHOLD = 1e-4
ZERO_RMS_WINDOW_S = 10.0
ZERO_RMS_ALERT_MESSAGE = "系统音频无输入，请检查屏幕与系统音频录制权限"
THEM_NO_FRAME_ALERT_MESSAGE = "系统音频采集无帧输入（audiotee 未运行或已中断），请检查权限与会议进程"
MEETING_SILENCE_END_S = 120.0
MIN_ASR_CONFIDENCE = 0.5
DEFAULT_MEETING_APPS: tuple[str, ...] = ("Lark", "Feishu", "zoom.us")


def compute_pcm16_rms(pcm16: bytes) -> float:
    """Compute normalized RMS in [0.0, 1.0] for little-endian 16-bit signed mono PCM."""
    sample_count = len(pcm16) // SAMPLE_WIDTH_BYTES
    if sample_count <= 0:
        return 0.0
    usable = pcm16[: sample_count * SAMPLE_WIDTH_BYTES]
    samples = struct.unpack(f"<{sample_count}h", usable)
    mean_sq = sum(s * s for s in samples) / sample_count
    return math.sqrt(mean_sq) / 32768.0


def pcm16_duration_s(pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> float:
    if sample_rate <= 0:
        return 0.0
    return (len(pcm16) // SAMPLE_WIDTH_BYTES) / float(sample_rate)


def _normalize_epoch_seconds(value: Optional[float]) -> Optional[float]:
    if value is None:
        return None
    val = float(value)
    return val / 1000.0 if val > 1e12 else val


@dataclass(frozen=True)
class EarRuntimeConfig:
    """Resolved runtime config loaded from `--config-json` + CLI arguments (P1-15)."""

    apps: tuple[str, ...] = DEFAULT_MEETING_APPS
    grill_config: GrillConfig = field(default_factory=GrillConfig)


def load_ear_config(
    config_json: Optional[str] = None,
    cli_app: Optional[str] = None,
    cli_my_names: Optional[str] = None,
) -> EarRuntimeConfig:
    """Load meeting `apps`, `my_names`, and `grill` settings from a JSON file path or raw JSON string."""
    raw_obj: dict[str, Any] = {}
    if config_json:
        trimmed = config_json.strip()
        if trimmed.startswith("{"):
            parsed = json.loads(trimmed)
            if isinstance(parsed, dict):
                raw_obj = parsed
        elif os.path.exists(trimmed):
            parsed = json.loads(Path(trimmed).read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                raw_obj = parsed

    meeting_sec = raw_obj.get("meeting") if isinstance(raw_obj.get("meeting"), dict) else raw_obj
    grill_sec = meeting_sec.get("grill") if isinstance(meeting_sec.get("grill"), dict) else {}
    codex_sec = raw_obj.get("codex") if isinstance(raw_obj.get("codex"), dict) else {}

    # Resolve meeting apps (R28 P1-5: reject empty meeting.apps lists so audiotee NEVER runs unfiltered!)
    apps_raw = meeting_sec.get("apps")
    if isinstance(apps_raw, list):
        apps = tuple(str(a).strip() for a in apps_raw if str(a).strip())
        if not apps:
            raise ValueError("meeting.apps must contain at least one non-empty application name")
    elif cli_app is not None:
        apps = tuple(a.strip() for a in cli_app.split(",") if a.strip())
        if not apps:
            raise ValueError("--app must contain at least one non-empty application name")
    else:
        apps = DEFAULT_MEETING_APPS

    # Resolve my_names
    names_raw = meeting_sec.get("my_names")
    if isinstance(names_raw, list) and names_raw:
        my_names = tuple(str(n).strip() for n in names_raw if str(n).strip())
    elif cli_my_names:
        my_names = tuple(n.strip() for n in cli_my_names.split(",") if n.strip())
    else:
        my_names = ("我",)

    defaults = GrillConfig()
    reasoning_effort = str(
        raw_obj.get("grill_reasoning_effort")
        or meeting_sec.get("grill_reasoning_effort")
        or grill_sec.get("grill_reasoning_effort")
        or grill_sec.get("effort")
        or grill_sec.get("reasoning_effort")
        or raw_obj.get("reasoning_effort")
        or codex_sec.get("grill_reasoning_effort")
        or defaults.reasoning_effort
    )

    model_raw = codex_sec.get("model") or raw_obj.get("model")
    model = str(model_raw).strip() if isinstance(model_raw, str) and model_raw.strip() else None

    grill_cfg = GrillConfig(
        cadence_s=float(grill_sec.get("cadence_s", defaults.cadence_s)),
        max_per_min=int(grill_sec.get("max_per_min", defaults.max_per_min)),
        max_per_hour=int(grill_sec.get("max_per_hour", defaults.max_per_hour)),
        topic_cooldown_min=float(grill_sec.get("topic_cooldown_min", defaults.topic_cooldown_min)),
        min_conf=float(grill_sec.get("min_conf", defaults.min_conf)),
        max_latency_s=float(grill_sec.get("max_latency_s", defaults.max_latency_s)),
        context_reload_interval_s=float(
            grill_sec.get("context_reload_interval_s", defaults.context_reload_interval_s)
        ),
        my_names=my_names or ("我",),
        reasoning_effort=reasoning_effort,
        model=model,
    )
    return EarRuntimeConfig(apps=apps, grill_config=grill_cfg)


def load_grill_prompt(prompt_file: Optional[str] = None) -> str:
    """Load the Grill system prompt from `--prompt-file`, defaulting to `engine/prompts/grill-meeting.md`."""
    if prompt_file and os.path.exists(prompt_file):
        text = Path(prompt_file).read_text(encoding="utf-8").strip()
        if text:
            return text
    default_path = Path(__file__).resolve().parent.parent / "engine" / "prompts" / "grill-meeting.md"
    if default_path.exists():
        text = default_path.read_text(encoding="utf-8").strip()
        if text:
            return text
    return DEFAULT_GRILL_INSTRUCTIONS


@dataclass
class ZeroRMSMonitor:
    """10-second zero-RMS self-check on the `Them` system audio track.

    Emits an alert payload once when RMS stays < 1e-4 for >= 10s while active,
    and emits a recovery payload when non-zero audio arrives.
    """

    threshold: float = ZERO_RMS_THRESHOLD
    duration_s: float = ZERO_RMS_WINDOW_S
    alert_message: str = ZERO_RMS_ALERT_MESSAGE

    _zero_started_at: Optional[float] = field(default=None, init=False)
    _alerted: bool = field(default=False, init=False)

    @property
    def is_alerted(self) -> bool:
        return self._alerted

    def observe(self, rms: float, timestamp_s: float) -> Optional[dict[str, Any]]:
        if rms < self.threshold:
            if self._zero_started_at is None:
                self._zero_started_at = timestamp_s
            elif not self._alerted and (timestamp_s - self._zero_started_at) >= self.duration_s:
                self._alerted = True
                return {"ok": False, "alert": self.alert_message}
            return None

        self._zero_started_at = None
        if self._alerted:
            self._alerted = False
            return {"ok": True}
        return None


@dataclass
class MeetingSilenceMonitor:
    """Detects >=120s contiguous silence on `Them` ONLY AFTER the meeting is active (P1-14).

    Arming rules:
    - If `wait_for_audio=True`, stays unarmed until the first non-silent audio frame (`rms >= threshold`).
    - If `meeting_started_at_s` is set (e.g. T-10 preload before meeting start), stays unarmed while
      `timestamp_s < meeting_started_at_s` unless non-silent speech arrives early; once armed,
      silence duration is counted strictly from the arming point forward.
    - If neither `meeting_started_at_s` nor `wait_for_audio` is set, armed immediately.
    """

    threshold: float = 1e-3
    duration_s: float = MEETING_SILENCE_END_S
    meeting_started_at_s: Optional[float] = None
    wait_for_audio: bool = False

    _armed: bool = field(default=False, init=False)
    _saw_audio: bool = field(default=False, init=False)
    _silence_started_at: Optional[float] = field(default=None, init=False)
    _ended_emitted: bool = field(default=False, init=False)

    @property
    def is_armed(self) -> bool:
        return self._armed

    def observe(self, rms: float, timestamp_s: float) -> bool:
        if rms >= self.threshold:
            self._saw_audio = True
            self._armed = True
            self._silence_started_at = None
            self._ended_emitted = False
            return False

        if not self._armed:
            if self.wait_for_audio:
                return False
            if self.meeting_started_at_s is not None and timestamp_s < self.meeting_started_at_s:
                return False
            self._armed = True

        if self._silence_started_at is None:
            self._silence_started_at = timestamp_s
        elif not self._ended_emitted and (timestamp_s - self._silence_started_at) >= self.duration_s:
            self._ended_emitted = True
            return True
        return False


# MARK: - Pluggable VAD, ASR, and EOU Adapters


class VADAdapter(Protocol):
    def is_speech(self, pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> bool:
        ...


class EnergyVAD:
    """Pure-stdlib energy threshold VAD fallback."""

    def __init__(self, rms_threshold: float = 0.008) -> None:
        self.rms_threshold = rms_threshold

    def is_speech(self, pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> bool:
        return compute_pcm16_rms(pcm16) >= self.rms_threshold


class SileroVADAdapter:
    """Silero VAD via `sherpa-onnx` (lazily imported), falling back cleanly to EnergyVAD."""

    def __init__(self, model_path: Optional[str] = None, threshold: float = 0.5, fallback_rms: float = 0.008) -> None:
        self._model_path = model_path
        self._threshold = threshold
        self._fallback = EnergyVAD(rms_threshold=fallback_rms)
        self._vad: Any = None
        self._initialized = False

    def _ensure_loaded(self) -> None:
        if self._initialized:
            return
        self._initialized = True
        if not self._model_path or not os.path.exists(self._model_path):
            return
        try:
            import sherpa_onnx  # type: ignore[import-not-found]

            config = sherpa_onnx.VadModelConfig()
            config.silero_vad.model = self._model_path
            config.silero_vad.threshold = self._threshold
            config.sample_rate = SAMPLE_RATE
            self._vad = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=30)
        except Exception:
            self._vad = None

    def is_speech(self, pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> bool:
        self._ensure_loaded()
        if self._vad is None:
            return self._fallback.is_speech(pcm16, sample_rate)
        sample_count = len(pcm16) // SAMPLE_WIDTH_BYTES
        if sample_count <= 0:
            return False
        samples = [s / 32768.0 for s in struct.unpack(f"<{sample_count}h", pcm16[: sample_count * 2])]
        self._vad.accept_waveform(samples)
        return bool(self._vad.is_speech_detected())


@dataclass(frozen=True)
class ASRResult:
    text: str
    confidence: float
    language: str = "zh"


class ASRAdapter(Protocol):
    def transcribe(self, pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> ASRResult:
        ...


class SenseVoiceAdapter:
    """Local SenseVoiceSmall ASR via `sherpa-onnx` (lazily imported)."""

    def __init__(self, model_path: str, tokens_path: str, num_threads: int = 2) -> None:
        self._model_path = model_path
        self._tokens_path = tokens_path
        self._num_threads = num_threads
        self._recognizer: Any = None

    def _ensure_loaded(self) -> Any:
        if self._recognizer is None:
            import sherpa_onnx  # type: ignore[import-not-found]

            self._recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=self._model_path,
                tokens=self._tokens_path,
                num_threads=self._num_threads,
                use_itn=True,
                debug=False,
            )
        return self._recognizer

    def transcribe(self, pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> ASRResult:
        recognizer = self._ensure_loaded()
        sample_count = len(pcm16) // SAMPLE_WIDTH_BYTES
        if sample_count <= 0:
            return ASRResult(text="", confidence=0.0)
        samples = [s / 32768.0 for s in struct.unpack(f"<{sample_count}h", pcm16[: sample_count * 2])]
        stream = recognizer.create_stream()
        stream.accept_waveform(sample_rate, samples)
        recognizer.decode_stream(stream)
        text = str(getattr(stream.result, "text", "")).strip()
        lang = str(getattr(stream.result, "lang", "zh") or "zh")
        return ASRResult(text=text, confidence=0.9 if text else 0.0, language=lang)


class MlxWhisperAdapter:
    """Fallback Apple Silicon Whisper adapter.

    STRICTLY enforces `condition_on_previous_text=False` on every transcription call to
    prevent hallucination and repetition loops on silent or noisy meeting audio.
    """

    def __init__(
        self,
        model_repo: str = "mlx-community/whisper-large-v3-turbo",
        transcribe_fn: Optional[Callable[..., dict[str, Any]]] = None,
        extra_kwargs: Optional[dict[str, Any]] = None,
    ) -> None:
        self._model_repo = model_repo
        self._transcribe_fn = transcribe_fn
        self._extra_kwargs = dict(extra_kwargs or {})

    def transcribe(self, pcm16: bytes, sample_rate: int = SAMPLE_RATE) -> ASRResult:
        sample_count = len(pcm16) // SAMPLE_WIDTH_BYTES
        if sample_count <= 0:
            return ASRResult(text="", confidence=0.0)

        fn = self._transcribe_fn
        if fn is None:
            import mlx_whisper  # type: ignore[import-not-found]

            fn = mlx_whisper.transcribe

        audio_input: Any
        try:
            import numpy as np  # type: ignore[import-not-found]

            audio_input = np.frombuffer(pcm16[: sample_count * 2], dtype=np.int16).astype(np.float32) / 32768.0
        except ImportError:
            audio_input = [s / 32768.0 for s in struct.unpack(f"<{sample_count}h", pcm16[: sample_count * 2])]

        call_kwargs = dict(self._extra_kwargs)
        # Hard invariant: NEVER allow condition_on_previous_text=True
        call_kwargs["path_or_hf_repo"] = self._model_repo
        call_kwargs["condition_on_previous_text"] = False

        result = fn(audio_input, **call_kwargs)
        text = str((result or {}).get("text", "")).strip()
        segments = (result or {}).get("segments") or []
        confidence = 0.85 if text else 0.0
        if segments and isinstance(segments, list):
            no_speech_probs = [float(seg.get("no_speech_prob", 0.1)) for seg in segments if isinstance(seg, dict)]
            if no_speech_probs:
                confidence = max(0.0, min(1.0, 1.0 - (sum(no_speech_probs) / len(no_speech_probs))))
        lang = str((result or {}).get("language", "zh") or "zh")
        return ASRResult(text=text, confidence=confidence, language=lang)


class EOUAdapter(Protocol):
    def is_turn_complete(self, pcm16: bytes, silence_s: float, transcript: str = "") -> bool:
        ...


class PauseEOU:
    """Pause-duration & terminal-punctuation End-of-Utterance fallback."""

    def __init__(self, pause_threshold_s: float = 0.65) -> None:
        self.pause_threshold_s = pause_threshold_s

    def is_turn_complete(self, pcm16: bytes, silence_s: float, transcript: str = "") -> bool:
        if silence_s >= self.pause_threshold_s:
            return True
        if silence_s >= 0.35 and transcript.rstrip().endswith(("。", "？", "！", "?", "!", ".")):
            return True
        return False


class SmartTurnAdapter:
    """Semantic End-of-Utterance via `smart-turn` ONNX model (lazy `onnxruntime`) with PauseEOU fallback."""

    def __init__(self, model_path: Optional[str] = None, threshold: float = 0.5, pause_threshold_s: float = 0.65) -> None:
        self._model_path = model_path
        self._threshold = threshold
        self._fallback = PauseEOU(pause_threshold_s=pause_threshold_s)
        self._session: Any = None
        self._initialized = False

    def _ensure_loaded(self) -> None:
        if self._initialized:
            return
        self._initialized = True
        if not self._model_path or not os.path.exists(self._model_path):
            return
        try:
            import onnxruntime as ort  # type: ignore[import-not-found]

            self._session = ort.InferenceSession(self._model_path, providers=["CPUExecutionProvider"])
        except Exception:
            self._session = None

    def is_turn_complete(self, pcm16: bytes, silence_s: float, transcript: str = "") -> bool:
        self._ensure_loaded()
        if self._session is None:
            return self._fallback.is_turn_complete(pcm16, silence_s, transcript)
        try:
            import numpy as np  # type: ignore[import-not-found]

            sample_count = len(pcm16) // SAMPLE_WIDTH_BYTES
            wav = np.frombuffer(pcm16[: sample_count * 2], dtype=np.int16).astype(np.float32) / 32768.0
            input_name = self._session.get_inputs()[0].name
            outputs = self._session.run(None, {input_name: wav[np.newaxis, :]})
            prob = float(outputs[0].reshape(-1)[0])
            return prob >= self._threshold or silence_s >= 1.5
        except Exception:
            return self._fallback.is_turn_complete(pcm16, silence_s, transcript)


# MARK: - Audio Capture Sources (P0-11: upstream makeusabrew/audiotee PID invocation)


def resolve_process_pids(
    apps: Sequence[str],
    run_cmd: Optional[Callable[[list[str]], tuple[int, str]]] = None,
) -> list[int]:
    """Resolve meeting app names (e.g. `Lark`, `Feishu`, `zoom.us`) to live macOS PIDs."""
    targets = [a.strip().lower() for a in apps if a and a.strip()]
    if not targets:
        return []

    def _default_run(cmd: list[str]) -> tuple[int, str]:
        try:
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=3.0, check=False)
            return res.returncode, res.stdout
        except Exception:
            return 1, ""

    runner = run_cmd or _default_run
    pids: set[int] = set()

    # Primary: `ps -axo pid=,comm=` reliably lists full app paths (e.g. .../Lark.app/Contents/MacOS/Lark)
    rc, out = runner(["ps", "-axo", "pid=,comm="])
    if rc == 0 and out:
        for line in out.splitlines():
            stripped = line.strip()
            if not stripped:
                continue
            parts = stripped.split(None, 1)
            if len(parts) != 2 or not parts[0].isdigit():
                continue
            pid = int(parts[0])
            comm = parts[1].strip().lower()
            base = os.path.basename(comm)
            if any(t == base or t in comm for t in targets):
                pids.add(pid)

    # Secondary fallback via pgrep if ps returned nothing
    if not pids:
        for app in apps:
            cleaned = app.strip()
            if not cleaned:
                continue
            code, pout = runner(["pgrep", "-i", "-f", cleaned])
            if code == 0 and pout:
                for token in pout.splitlines():
                    tok = token.strip()
                    if tok.isdigit():
                        pids.add(int(tok))

    return sorted(pids)


def build_audiotee_command(
    pids: Sequence[int],
    audiotee_bin: str = "audiotee",
    sample_rate: int = SAMPLE_RATE,
) -> list[str]:
    """Build valid upstream `makeusabrew/audiotee` CLI invocation (never unsupported flags)."""
    cmd = [audiotee_bin, "--sample-rate", str(sample_rate)]
    clean_pids = [int(p) for p in pids if int(p) > 0]
    if clean_pids:
        cmd.append("--include-processes")
        cmd.extend(str(p) for p in clean_pids)
    return cmd


class AudioTeeCapture:
    """Spawns upstream `audiotee` targeting resolved meeting PIDs at 16kHz mono PCM16 (P0-11)."""

    def __init__(
        self,
        apps: Optional[Sequence[str]] = None,
        process_name: Optional[str] = None,
        pids: Optional[Sequence[int]] = None,
        audiotee_bin: str = "audiotee",
        sample_rate: int = SAMPLE_RATE,
        chunk_ms: int = 200,
        pid_resolver: Callable[[Sequence[str]], list[int]] = resolve_process_pids,
        popen_fn: Callable[..., Any] = subprocess.Popen,
        on_error: Optional[Callable[[str], None]] = None,
    ) -> None:
        if apps is not None:
            self.apps = tuple(str(a).strip() for a in apps if str(a).strip())
        elif process_name is not None:
            self.apps = (process_name.strip(),) if process_name.strip() else ()
        else:
            self.apps = ()
        self._explicit_pids = [int(p) for p in pids] if pids is not None else None
        self.audiotee_bin = audiotee_bin
        self.sample_rate = sample_rate
        self.chunk_bytes = int(sample_rate * SAMPLE_WIDTH_BYTES * (chunk_ms / 1000.0))
        self._pid_resolver = pid_resolver
        self._popen_fn = popen_fn
        self._on_error = on_error
        self._proc: Optional[Any] = None
        self._stderr_thread: Optional[threading.Thread] = None
        self._stderr_tail: deque[str] = deque(maxlen=32)
        self._stopped = False
        self.last_command: list[str] = []

    @property
    def stderr_lines(self) -> list[str]:
        return list(self._stderr_tail)

    def _drain_stderr(self, stream: IO[Any]) -> None:
        try:
            while True:
                chunk = stream.readline()
                if not chunk:
                    break
                text = (
                    chunk.decode("utf-8", errors="replace").strip()
                    if isinstance(chunk, (bytes, bytearray))
                    else str(chunk).strip()
                )
                if text:
                    self._stderr_tail.append(text)
        except Exception:
            pass

    def resolve_command(self) -> list[str]:
        if self._explicit_pids is not None:
            pids = list(self._explicit_pids)
        elif self.apps:
            pids = self._pid_resolver(self.apps)
            if not pids:
                raise RuntimeError(f"未找到运行中的会议进程（{', '.join(self.apps)}），无法采集系统音频")
        else:
            raise RuntimeError("会议应用白名单（meeting.apps）不能为空，禁止无过滤采集全系统音频")
        self.last_command = build_audiotee_command(
            pids=pids,
            audiotee_bin=self.audiotee_bin,
            sample_rate=self.sample_rate,
        )
        return self.last_command

    def frames(self) -> Iterator[bytes]:
        self._stopped = False
        try:
            cmd = self.resolve_command()
            self._proc = self._popen_fn(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except Exception as exc:
            msg = f"系统音频采集启动失败（audiotee）：{exc}"
            if self._on_error is not None:
                self._on_error(msg)
            return

        # P0-11: Continuously drain audiotee stderr in a daemon thread so stderr=PIPE never blocks
        stderr_stream = getattr(self._proc, "stderr", None)
        if stderr_stream is not None:
            self._stderr_thread = threading.Thread(
                target=self._drain_stderr,
                args=(stderr_stream,),
                daemon=True,
            )
            self._stderr_thread.start()

        stdout = getattr(self._proc, "stdout", None)
        if stdout is None:
            if self._on_error is not None:
                self._on_error("系统音频采集异常：audiotee stdout 不可用")
            self.stop()
            return

        emitted_any = False
        try:
            while not self._stopped:
                chunk = stdout.read(self.chunk_bytes)
                if not chunk:
                    break
                emitted_any = True
                yield chunk
        except Exception as exc:
            if not self._stopped and self._on_error is not None:
                self._on_error(f"系统音频读取失败：{exc}")
        finally:
            rc: Optional[int] = None
            if self._proc is not None:
                rc = self._proc.poll()
                if rc is None and not self._stopped:
                    try:
                        rc = self._proc.wait(timeout=0.5)
                    except Exception:
                        rc = self._proc.poll()
            was_stopped = self._stopped
            self.stop()
            if not was_stopped:
                if rc is not None and rc != 0:
                    msg = f"audiotee 异常退出（code={rc}），系统音频采集中断，请检查屏幕与系统音频录制权限"
                elif not emitted_any:
                    msg = "audiotee 静默退出且未输出任何音频帧，请检查屏幕与系统音频录制权限"
                else:
                    msg = "audiotee 音频流意外结束（EOF），系统音频采集已中断"
                if self._on_error is not None:
                    self._on_error(msg)

    def stop(self) -> None:
        self._stopped = True
        proc = self._proc
        self._proc = None
        if proc is not None:
            try:
                proc.terminate()
                proc.wait(timeout=2)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
            for stream in (getattr(proc, "stdout", None), getattr(proc, "stderr", None)):
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass
        if self._stderr_thread is not None and self._stderr_thread.is_alive():
            self._stderr_thread.join(timeout=0.5)
        self._stderr_thread = None


# Alias for clarity with spec & review naming
AudioTeeSource = AudioTeeCapture


class MicrophoneCapture:
    """Captures local microphone (`Me` track) at 16kHz mono PCM16 via lazy `sounddevice`."""

    def __init__(self, sample_rate: int = SAMPLE_RATE, chunk_ms: int = 200) -> None:
        self.sample_rate = sample_rate
        self.blocksize = int(sample_rate * (chunk_ms / 1000.0))
        self._stop_event = threading.Event()
        self.overflow_count = 0

    def frames(self) -> Iterator[bytes]:
        import sounddevice as sd  # type: ignore[import-not-found]

        with sd.RawInputStream(
            samplerate=self.sample_rate,
            channels=1,
            dtype="int16",
            blocksize=self.blocksize,
        ) as stream:
            while not self._stop_event.is_set():
                data, overflowed = stream.read(self.blocksize)
                if overflowed:
                    self.overflow_count += 1
                yield bytes(data)

    def stop(self) -> None:
        self._stop_event.set()


# MARK: - Engine HTTP Client (stdlib only)


class EngineHttpClient:
    """Posts transcripts, whispers, and ear.status alerts to spy-engine (`127.0.0.1:7788`)."""

    def __init__(self, base_url: str = "http://127.0.0.1:7788", timeout_s: float = 3.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout_s = timeout_s

    def _post_json(self, path: str, payload: dict[str, Any]) -> Optional[dict[str, Any]]:
        url = f"{self.base_url}{path}"
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_s) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw else {}
        except Exception:
            return None

    def post_transcript(self, meeting_id: str, entry: dict[str, Any]) -> Optional[dict[str, Any]]:
        quoted = urllib.parse.quote(meeting_id, safe="")
        return self._post_json(f"/api/meeting/{quoted}/transcript", entry)

    def post_whisper(self, meeting_id: str, whisper: dict[str, Any]) -> Optional[dict[str, Any]]:
        quoted = urllib.parse.quote(meeting_id, safe="")
        return self._post_json(f"/api/meeting/{quoted}/whisper", whisper)

    def post_ear_status(
        self,
        meeting_id: str,
        ok: bool,
        alert: Optional[str] = None,
        ended: bool = False,
    ) -> Optional[dict[str, Any]]:
        payload: dict[str, Any] = {"meeting_id": meeting_id, "ok": ok}
        if alert is not None:
            payload["alert"] = alert
        if ended:
            payload["ended"] = True
        return self._post_json("/api/ear/status", payload)


# MARK: - Dual-Track Pipeline


@dataclass
class _TrackBuffer:
    pcm: bytearray = field(default_factory=bytearray)
    started_at_s: Optional[float] = None
    last_speech_at_s: Optional[float] = None


class DualTrackPipeline:
    """Coordinates Them/Me audio tracks, zero-RMS + frame-gap health checks, VAD/EOU/ASR, JSONL, and Grill."""

    def __init__(
        self,
        meeting_id: str,
        meeting_dir: Path,
        asr: ASRAdapter,
        vad: Optional[VADAdapter] = None,
        eou: Optional[EOUAdapter] = None,
        grill: Optional[GrillEngine] = None,
        grill_enabled: bool = True,
        engine_client: Optional[EngineHttpClient] = None,
        on_ear_status: Optional[Callable[[dict[str, Any]], None]] = None,
        on_transcript: Optional[Callable[[dict[str, Any]], None]] = None,
        on_meeting_ended: Optional[Callable[[str], None]] = None,
        min_asr_confidence: float = MIN_ASR_CONFIDENCE,
        zero_rms_window_s: float = ZERO_RMS_WINDOW_S,
        silence_end_s: float = MEETING_SILENCE_END_S,
        meeting_started_at_s: Optional[float] = None,
        wait_for_audio: bool = False,
        started_monitoring_at_s: Optional[float] = None,
    ) -> None:
        self.meeting_id = meeting_id
        self.meeting_dir = Path(meeting_dir)
        self.meeting_dir.mkdir(parents=True, exist_ok=True)
        self.transcript_path = self.meeting_dir / "transcript.jsonl"
        self.asr = asr
        self.vad = vad or EnergyVAD()
        self.eou = eou or PauseEOU()
        self.grill = grill
        self.grill_enabled = grill_enabled
        self.engine_client = engine_client
        self.on_ear_status = on_ear_status
        self.on_transcript = on_transcript
        self.on_meeting_ended = on_meeting_ended
        self.min_asr_confidence = min_asr_confidence
        self.zero_rms_window_s = zero_rms_window_s

        self.zero_rms_monitor = ZeroRMSMonitor(duration_s=zero_rms_window_s)
        self.silence_monitor = MeetingSilenceMonitor(
            duration_s=silence_end_s,
            meeting_started_at_s=_normalize_epoch_seconds(meeting_started_at_s),
            wait_for_audio=wait_for_audio,
        )
        self._buffers: dict[str, _TrackBuffer] = {"them": _TrackBuffer(), "me": _TrackBuffer()}
        self._lock = threading.Lock()
        self._status_tx_lock = threading.Lock()
        self._io_lock = threading.Lock()
        self._them_started_at_s: Optional[float] = started_monitoring_at_s
        self._last_them_frame_at_s: Optional[float] = None
        self._them_health_error: Optional[str] = None
        self._them_failed_at_s: Optional[float] = None
        self._them_terminal = False
        self._me_health_error: Optional[str] = None
        self._me_failed_at_s: Optional[float] = None
        self._me_terminal = False
        self._asr_error: Optional[str] = None
        self._storage_error: Optional[str] = None
        self._processing_error: Optional[str] = None
        self._ended_latched = False
        self._saw_healthy_frame = False
        self._last_emitted_local: tuple[bool, Optional[str], bool] = (True, None, False)
        self._last_delivered_http: Optional[tuple[bool, Optional[str], bool]] = None
        self._async_http_enabled = False
        self._status_stop = False
        self._status_wakeup = threading.Event()
        self._t_status: Optional[threading.Thread] = None
        self._unwritten_transcripts: deque[dict[str, Any]] = deque()
        self._unsent_transcripts: deque[dict[str, Any]] = deque()
        self._had_partial_write = False
        self._rollback_size: Optional[int] = None
        self._clean_prefix_snapshot: Optional[bytes] = None
        self._had_uncleaned_corrupt_line = False
        self._dropped_asr_utterances = 0
        self._saw_speech = False
        self._worker_progress_seq = 0

    def _active_alert_locked(self) -> Optional[str]:
        """Return the highest-priority active health alert while holding `self._lock` (R29 #3, R30)."""
        if self._me_health_error:
            return self._me_health_error
        if self._them_health_error:
            return self._them_health_error
        if self.zero_rms_monitor.is_alerted:
            return self.zero_rms_monitor.alert_message
        if self._storage_error:
            return self._storage_error
        if self._asr_error:
            return self._asr_error
        if self._processing_error:
            return self._processing_error
        return None

    def _desired_status_locked(self) -> tuple[bool, Optional[str], bool]:
        alert = self._active_alert_locked()
        return (alert is None, alert, self._ended_latched)

    def _needs_http_sync_locked(self, desired: tuple[bool, Optional[str], bool]) -> bool:
        if self.engine_client is None:
            return False
        if desired == self._last_delivered_http:
            return False
        # Avoid sending a premature initial healthy POST before any healthy audio frame is observed
        if desired == (True, None, False) and self._last_delivered_http is None and not self._saw_healthy_frame:
            return False
        return True

    def _needs_status_sync_locked(self) -> bool:
        desired = self._desired_status_locked()
        if self.on_ear_status is not None and desired != self._last_emitted_local:
            return True
        if self._needs_http_sync_locked(desired):
            return True
        return False

    def _emit_local_status_if_needed(self) -> Optional[dict[str, Any]]:
        with self._lock:
            desired = self._desired_status_locked()
            if desired == self._last_emitted_local:
                return None
            self._last_emitted_local = desired
        ok, alert, ended = desired
        payload: dict[str, Any] = {"meeting_id": self.meeting_id, "ok": ok}
        if alert is not None:
            payload["alert"] = alert
        if ended:
            payload["ended"] = True
        if self.on_ear_status is not None:
            self.on_ear_status(payload)
        return payload

    def _deliver_http_status_sync(self) -> Optional[dict[str, Any]]:
        last_payload: Optional[dict[str, Any]] = None
        with self._status_tx_lock:
            while True:
                with self._lock:
                    desired = self._desired_status_locked()
                    need_http = self._needs_http_sync_locked(desired)
                if not need_http or self.engine_client is None:
                    break
                ok, alert, ended = desired
                payload: dict[str, Any] = {"meeting_id": self.meeting_id, "ok": ok}
                if alert is not None:
                    payload["alert"] = alert
                if ended:
                    payload["ended"] = True
                res = self.engine_client.post_ear_status(
                    self.meeting_id, ok=ok, alert=alert, ended=ended
                )
                http_ok = res is not None
                with self._lock:
                    if http_ok:
                        self._last_delivered_http = desired
                    else:
                        # R31 P1-6: Failed HTTP POST leaves remote receiver state UNKNOWN so recurring
                        # identical alerts are NEVER suppressed after an unacknowledged recovery!
                        self._last_delivered_http = None
                    recheck = http_ok and self._needs_http_sync_locked(self._desired_status_locked())
                last_payload = payload
                if not recheck:
                    break
        return last_payload

    def _status_worker_loop(self) -> None:
        while not self._status_stop:
            self._status_wakeup.wait(timeout=0.25)
            self._status_wakeup.clear()
            self._deliver_http_status_sync()

    def start_async_status_worker(self) -> None:
        """Offload blocking HTTP status POSTs from the real-time audio worker thread (R31 P1-8)."""
        if self.engine_client is None:
            return
        with self._lock:
            if self._async_http_enabled and self._t_status is not None and self._t_status.is_alive():
                return
            self._async_http_enabled = True
            self._status_stop = False
            self._status_wakeup.clear()
            self._t_status = threading.Thread(
                target=self._status_worker_loop,
                name="spy-ear-status",
                daemon=True,
            )
            self._t_status.start()

    def stop_async_status_worker(self, drain_timeout_s: float = 5.0, final_retries: int = 3) -> None:
        """Stop async status thread and perform bounded final synchronous HTTP status retries (R31 P1-5)."""
        t_status: Optional[threading.Thread] = None
        with self._lock:
            self._status_stop = True
            self._status_wakeup.set()
            t_status = self._t_status
            self._t_status = None
            self._async_http_enabled = False
        if t_status is not None and t_status.is_alive():
            t_status.join(timeout=drain_timeout_s)
        for _ in range(max(1, final_retries)):
            with self._lock:
                if not self._needs_http_sync_locked(self._desired_status_locked()):
                    break
            self._deliver_http_status_sync()

    def _sync_ear_status(self, force_ended: bool = False) -> Optional[dict[str, Any]]:
        """Serialize status delivery; run HTTP asynchronously when `CapturePipelineRunner` is active (R30 P0-5, R31 P1-6/P1-7/P1-8)."""
        with self._lock:
            if force_ended:
                self._ended_latched = True
            async_http = self._async_http_enabled

        local_payload = self._emit_local_status_if_needed()
        if async_http:
            self._status_wakeup.set()
            return local_payload

        http_payload = self._deliver_http_status_sync()
        return local_payload if local_payload is not None else http_payload

    def report_them_failure(
        self,
        alert: str,
        *,
        failed_at_s: Optional[float] = None,
        terminal: bool = True,
    ) -> Optional[dict[str, Any]]:
        """Immediately report `Them` capture startup failure / unexpected exit while keeping `Me` alive (P0-11, R30 P0-4)."""
        with self._lock:
            already = self._them_health_error == alert and self._them_terminal == terminal
            self._them_health_error = alert
            self._them_failed_at_s = failed_at_s
            if terminal:
                self._them_terminal = True
            if already and not self._needs_status_sync_locked():
                return None
        return self._sync_ear_status()

    def report_me_failure(
        self,
        alert: str,
        *,
        failed_at_s: Optional[float] = None,
        terminal: bool = True,
    ) -> Optional[dict[str, Any]]:
        """Immediately report `Me` microphone capture failure via `ear_alert` while keeping `Them` alive (R28 P1-4, R30 P0-4)."""
        with self._lock:
            already = self._me_health_error == alert and self._me_terminal == terminal
            self._me_health_error = alert
            self._me_failed_at_s = failed_at_s
            if terminal:
                self._me_terminal = True
            if already and not self._needs_status_sync_locked():
                return None
        return self._sync_ear_status()

    def report_processing_failure(self, alert: str) -> Optional[dict[str, Any]]:
        """Report VAD/EOU/ASR worker processing failure via `ear_alert` instead of failing silently (R27 P1-10)."""
        with self._lock:
            already = self._processing_error == alert
            self._processing_error = alert
            if already and not self._needs_status_sync_locked():
                return None
        return self._sync_ear_status()

    def _flush_unwritten_transcripts_to_disk(self) -> bool:
        """Attempt to persist buffered turns atomically, rolling back partial file appends or isolating partial pipe prefixes (R30 P0-6, R31 P1-3/P1-4, R32 P1-9, R33 P1-9, R34 P1-4)."""
        with self._io_lock:
            if not self._unwritten_transcripts:
                return True
            batch = list(self._unwritten_transcripts)
            orig_size: Optional[int] = None
            wrote_any = False
            open_mode = "a"
            rewrite_prefix_bytes: Optional[bytes] = None
            try:
                is_real_path = isinstance(self.transcript_path, Path)
                if self._had_partial_write and is_real_path and self._rollback_size is not None:
                    rolled_back = False
                    try:
                        if self.transcript_path.is_file():
                            os.truncate(self.transcript_path, self._rollback_size)
                        rolled_back = True
                    except Exception:
                        if self._rollback_size == 0:
                            try:
                                self.transcript_path.unlink(missing_ok=True)
                                rolled_back = True
                            except Exception:
                                open_mode = "w"
                        else:
                            try:
                                if (
                                    self._clean_prefix_snapshot is None
                                    and self.transcript_path.is_file()
                                    and self.transcript_path.stat().st_size >= self._rollback_size
                                ):
                                    self._clean_prefix_snapshot = self.transcript_path.read_bytes()[
                                        : self._rollback_size
                                    ]
                                if self._clean_prefix_snapshot is not None:
                                    rewrite_prefix_bytes = self._clean_prefix_snapshot
                                    open_mode = "w"
                            except Exception:
                                pass
                    if rolled_back:
                        self._had_partial_write = False
                        self._rollback_size = None
                        self._clean_prefix_snapshot = None
                if is_real_path and open_mode == "a":
                    if self.transcript_path.is_file():
                        orig_size = self.transcript_path.stat().st_size
                    elif not self.transcript_path.exists():
                        # R33 P1-9: Absent file created during append has logical original size 0!
                        orig_size = 0
                elif is_real_path and open_mode == "w":
                    orig_size = self._rollback_size if self._rollback_size is not None else 0

                if open_mode == "w" and rewrite_prefix_bytes is not None and is_real_path:
                    # R35 P1-5: NEVER open `self.transcript_path` directly with `"wb"` when preserving a committed
                    # prefix (`_rollback_size > 0`), because `"wb"` truncates the existing file to 0 BEFORE writing!
                    # Write `clean_prefix + batch` to a sibling temp file and atomically swap via `os.replace`!
                    payload_bytes = rewrite_prefix_bytes + "".join(
                        json.dumps(pending, ensure_ascii=False) + "\n" for pending in batch
                    ).encode("utf-8")
                    tmp_rewrite_path = self.transcript_path.with_name(self.transcript_path.name + ".tmp")
                    try:
                        with tmp_rewrite_path.open("wb") as bfh:
                            bfh.write(payload_bytes)
                            bfh.flush()
                        os.replace(tmp_rewrite_path, self.transcript_path)
                    except Exception:
                        try:
                            tmp_rewrite_path.unlink(missing_ok=True)
                        except Exception:
                            pass
                        raise
                    self._had_partial_write = False
                    self._rollback_size = None
                    self._clean_prefix_snapshot = None
                else:
                    try:
                        with self.transcript_path.open(open_mode, encoding="utf-8") as fh:
                            wrote_any = True
                            if open_mode == "a" and self._had_partial_write:
                                fh.write("\n")
                                if is_real_path:
                                    with self._lock:
                                        self._had_uncleaned_corrupt_line = True
                            for pending in batch:
                                fh.write(json.dumps(pending, ensure_ascii=False) + "\n")
                            fh.flush()
                    except Exception:
                        if open_mode != "w":
                            raise
                        # Fallback if `"w"` itself was rejected on an append-only descriptor/mock: isolate via `"\n"` AND flag corrupt prefix!
                        with self.transcript_path.open("a", encoding="utf-8") as fh:
                            wrote_any = True
                            fh.write("\n")
                            if is_real_path:
                                with self._lock:
                                    self._had_uncleaned_corrupt_line = True
                            for pending in batch:
                                fh.write(json.dumps(pending, ensure_ascii=False) + "\n")
                            fh.flush()
                    self._had_partial_write = False
                    self._rollback_size = None
                    self._clean_prefix_snapshot = None
                for _ in range(len(batch)):
                    self._unwritten_transcripts.popleft()
                return True
            except Exception as exc:
                if orig_size is not None:
                    try:
                        os.truncate(self.transcript_path, orig_size)
                        self._had_partial_write = False
                        self._rollback_size = None
                        self._clean_prefix_snapshot = None
                    except Exception:
                        if wrote_any:
                            self._had_partial_write = True
                            if self._rollback_size is None:
                                self._rollback_size = orig_size
                elif wrote_any:
                    self._had_partial_write = True
                with self._lock:
                    self._storage_error = f"本地转写落盘异常：{exc}"
                return False

    def flush_unsent_transcripts(self) -> None:
        """Retry any transcript turns or status updates whose earlier disk writes or HTTP POSTs failed (R27 P1-11, R30 P0-6, R31 P1-5)."""
        if self._unwritten_transcripts:
            if self._flush_unwritten_transcripts_to_disk():
                with self._lock:
                    had_storage = self._storage_error is not None
                    self._storage_error = None
                if had_storage:
                    self._sync_ear_status()
            else:
                self._sync_ear_status()
        if self.engine_client is None:
            return
        with self._io_lock:
            while self._unsent_transcripts:
                pending = self._unsent_transcripts[0]
                if self.engine_client.post_transcript(self.meeting_id, pending) is None:
                    break
                self._unsent_transcripts.popleft()
        with self._lock:
            need_final_http = not self._async_http_enabled and self._needs_http_sync_locked(
                self._desired_status_locked()
            )
        if need_final_http:
            for _ in range(3):
                self._deliver_http_status_sync()
                with self._lock:
                    if not self._needs_http_sync_locked(self._desired_status_locked()):
                        break

    @property
    def last_them_frame_at_s(self) -> Optional[float]:
        with self._lock:
            return self._last_them_frame_at_s

    def has_capture_failure(self) -> bool:
        with self._lock:
            return self._me_terminal or self._them_terminal

    def has_unpersisted_data(self) -> bool:
        with self._lock:
            has_buf = any(b.started_at_s is not None and len(b.pcm) > 0 for b in self._buffers.values())
            has_storage_err = self._storage_error is not None
            has_asr_drop = self._dropped_asr_utterances > 0 or self._asr_error is not None
            has_corrupt_line = self._had_uncleaned_corrupt_line
        with self._io_lock:
            has_unwritten = len(self._unwritten_transcripts) > 0
        return has_buf or has_storage_err or has_unwritten or has_asr_drop or has_corrupt_line

    def record_them_frame_arrival(self, timestamp_s: float) -> None:
        """Sole owner of the monotonic `Them` capture arrival heartbeat (P0-11, R3-27)."""
        with self._lock:
            if self._them_started_at_s is None:
                self._them_started_at_s = timestamp_s
            if self._last_them_frame_at_s is None or timestamp_s > self._last_them_frame_at_s:
                self._last_them_frame_at_s = timestamp_s

    def check_them_health(self, now_s: float) -> Optional[dict[str, Any]]:
        """Independent frame-gap watchdog: alerts if no `Them` PCM frame arrived for >= 10s AND retries undelivered alerts (P0-11, R30 P1-4)."""
        should_sync = False
        with self._lock:
            if self._them_started_at_s is None:
                self._them_started_at_s = now_s
                if not self._needs_status_sync_locked():
                    return None
                should_sync = True
            else:
                anchor = self._last_them_frame_at_s if self._last_them_frame_at_s is not None else self._them_started_at_s
                if self._them_health_error is None and (now_s - anchor) >= self.zero_rms_window_s:
                    self._them_health_error = THEM_NO_FRAME_ALERT_MESSAGE
                    self._them_failed_at_s = now_s
                    self._them_terminal = False
                    should_sync = True
                elif self._needs_status_sync_locked():
                    should_sync = True
        if should_sync:
            return self._sync_ear_status()
        return None

    def process_frame(self, track: str, pcm16: bytes, timestamp_s: float) -> Optional[TranscriptTurn]:
        """Ingest one PCM16 audio chunk for `them` or `me` track."""
        if track not in ("them", "me"):
            raise ValueError(f"Unsupported track: {track}")

        should_sync = False
        silence_ended = False
        commit_args: Optional[tuple[bytes, float, float]] = None

        with self._lock:
            rms = compute_pcm16_rms(pcm16)
            is_speech = self.vad.is_speech(pcm16, SAMPLE_RATE)
            if self._processing_error is not None:
                self._processing_error = None
                should_sync = True

            if track == "them":
                # R3-27 & R30 P0-4: Never clear terminal capture failures or frames queued BEFORE failure!
                if (
                    self._them_health_error is not None
                    and not self._them_terminal
                    and (self._them_failed_at_s is None or timestamp_s > self._them_failed_at_s)
                    and rms >= ZERO_RMS_THRESHOLD
                ):
                    self._them_health_error = None
                    self._them_failed_at_s = None
                    should_sync = True

                z_status = self.zero_rms_monitor.observe(rms, timestamp_s)
                if z_status is not None:
                    should_sync = True
            elif track == "me":
                if (
                    self._me_health_error is not None
                    and not self._me_terminal
                    and (self._me_failed_at_s is None or timestamp_s > self._me_failed_at_s)
                    and rms >= ZERO_RMS_THRESHOLD
                ):
                    self._me_health_error = None
                    self._me_failed_at_s = None
                    should_sync = True

            if is_speech:
                self._saw_speech = True

            # R27 P0-2 & R28 P1-3: Observe BOTH `them` and `me` tracks in `silence_monitor`,
            # gating `me` on VAD `is_speech` so continuous local speech keeps the meeting alive
            # while quiet ambient microphone hum (e.g. RMS ~0.002 non-speech) NEVER prevents
            # automatic 120s post-call termination!
            effective_silence_rms = (rms if is_speech else 0.0) if track == "me" else rms
            # R32 P1-10 & R33 P1-8: Never auto-end a scheduled meeting from silent `me` frames when `them` system-audio
            # capture has terminally failed / faulted / never delivered frames, OR when zero speech was ever heard
            # (preventing a non-speech `them` background hiss frame at amplitude=100 from disabling the guard)!
            suppress_dead_them_silence = (
                track == "me"
                and effective_silence_rms < self.silence_monitor.threshold
                and (
                    self._them_terminal
                    or self._them_health_error is not None
                    or self._last_them_frame_at_s is None
                    or not self._saw_speech
                )
            )
            if not suppress_dead_them_silence and self.silence_monitor.observe(effective_silence_rms, timestamp_s):
                silence_ended = True
                # Natural 120s post-call silence end clears the transient 10s zero-RMS silence warning
                self.zero_rms_monitor._alerted = False

            if self._active_alert_locked() is None:
                self._saw_healthy_frame = True

            if self._needs_status_sync_locked():
                should_sync = True

            buf = self._buffers[track]

            if is_speech:
                if buf.started_at_s is None:
                    buf.started_at_s = timestamp_s
                buf.pcm.extend(pcm16)
                buf.last_speech_at_s = timestamp_s
            elif buf.started_at_s is not None and buf.last_speech_at_s is not None:
                silence_s = max(0.0, timestamp_s - buf.last_speech_at_s)
                if self.eou.is_turn_complete(bytes(buf.pcm), silence_s):
                    commit_args = (bytes(buf.pcm), buf.started_at_s, buf.last_speech_at_s)
                    self._buffers[track] = _TrackBuffer()
                else:
                    buf.pcm.extend(pcm16)

        if should_sync:
            self._sync_ear_status()

        committed: Optional[TranscriptTurn] = None
        if commit_args is not None:
            committed = self._transcribe_and_commit(track, *commit_args)

        if silence_ended:
            # P1-14: Flush ALL uncommitted buffered speech & unsent turns BEFORE posting `ended: true`
            self.flush("them", timestamp_s)
            self.flush("me", timestamp_s)
            self.flush_unsent_transcripts()
            self._sync_ear_status(force_ended=True)
            if self.on_meeting_ended is not None:
                self.on_meeting_ended(self.meeting_id)

        return committed

    def flush(self, track: str, timestamp_s: float) -> Optional[TranscriptTurn]:
        """Force-flush any buffered utterance for `track`."""
        with self._lock:
            buf = self._buffers[track]
            if buf.started_at_s is None or not buf.pcm:
                return None
            audio_bytes = bytes(buf.pcm)
            started_s = buf.started_at_s
            ended_s = buf.last_speech_at_s or timestamp_s
            self._buffers[track] = _TrackBuffer()
        return self._transcribe_and_commit(track, audio_bytes, started_s, ended_s)

    def _transcribe_and_commit(
        self,
        track: str,
        audio_bytes: bytes,
        started_s: float,
        ended_s: float,
    ) -> Optional[TranscriptTurn]:
        try:
            asr_result = self.asr.transcribe(audio_bytes, SAMPLE_RATE)
        except Exception as exc:
            # R27 P1-10 & R33 P1-7: Surface ASR failures via `ear_alert` AND count dropped utterances so
            # `shutdown()` sets `partial_shutdown = True` (exit code 2) instead of reporting a clean capture!
            alert_msg = f"本地语音识别(ASR)异常：{exc}"
            with self._lock:
                self._asr_error = alert_msg
                self._dropped_asr_utterances += 1
            self._sync_ear_status()
            return None

        with self._lock:
            had_asr_err = self._asr_error is not None
            self._asr_error = None
        if had_asr_err:
            self._sync_ear_status()

        # Drop low-confidence segments silently (§9)
        if not asr_result.text or not asr_result.text.strip():
            return None
        if asr_result.confidence < self.min_asr_confidence:
            return None

        turn = TranscriptTurn(
            meeting_id=self.meeting_id,
            track=track,
            text=asr_result.text.strip(),
            confidence=asr_result.confidence,
            started_at=int(started_s * 1000),
            ended_at=int(max(ended_s, started_s) * 1000),
            speaker="Me" if track == "me" else "Them",
        )
        return self.commit_turn(turn)

    def commit_turn(self, turn: TranscriptTurn) -> TranscriptTurn:
        """Persist committed turn to transcript.jsonl, POST to engine, and feed Grill (R30 P0-6)."""
        entry_dict = turn.to_dict()
        self._unwritten_transcripts.append(entry_dict)
        wrote_ok = self._flush_unwritten_transcripts_to_disk()
        if wrote_ok:
            with self._lock:
                had_storage_err = self._storage_error is not None
                self._storage_error = None
            if had_storage_err:
                self._sync_ear_status()
        else:
            self._sync_ear_status()

        if self.engine_client is not None:
            if self._unsent_transcripts:
                while self._unsent_transcripts:
                    pending = self._unsent_transcripts[0]
                    if self.engine_client.post_transcript(self.meeting_id, pending) is None:
                        break
                    self._unsent_transcripts.popleft()
            if self.engine_client.post_transcript(self.meeting_id, entry_dict) is None:
                self._unsent_transcripts.append(entry_dict)
        if self.on_transcript is not None:
            self.on_transcript(entry_dict)

        if self.grill is not None and self.grill_enabled:
            self.grill.on_turn(turn)

        return turn


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="AIU-SPY local dual-track meeting audio & Grill pipeline")
    parser.add_argument("--meeting-id", required=True, help="Meeting identifier")
    parser.add_argument("--meeting-dir", required=True, help="Directory for transcript.jsonl & artifacts")
    parser.add_argument("--engine-url", default=os.environ.get("AIU_SPY_URL", "http://127.0.0.1:7788"))
    parser.add_argument(
        "--context",
        "--context-file",
        dest="context_file",
        default=None,
        help="Path to preloaded context.md (<=3k tokens)",
    )
    parser.add_argument("--config-json", default=None, help="Path to JSON config file or inline JSON string")
    parser.add_argument("--prompt-file", default=None, help="Path to Grill system prompt file")
    parser.add_argument("--started-at", type=float, default=None, help="Meeting start epoch ms/s for arming silence end")
    parser.add_argument("--wait-for-audio", action="store_true", help="Arm silence termination only after first non-silent audio")
    parser.add_argument("--app", default=None, help="Comma-separated meeting process names for audiotee PID lookup")
    parser.add_argument("--my-names", default=None, help="Comma-separated names for 🎯 mentioned detection")
    parser.add_argument("--no-grill", action="store_true", help="Transcribe only (unscheduled meeting mode)")
    parser.add_argument("--asr", choices=("sensevoice", "mlx-whisper"), default="sensevoice")
    parser.add_argument("--sensevoice-model", default=os.environ.get("SPY_SENSEVOICE_MODEL", ""))
    parser.add_argument("--sensevoice-tokens", default=os.environ.get("SPY_SENSEVOICE_TOKENS", ""))
    parser.add_argument("--silero-vad-model", default=os.environ.get("SPY_SILERO_VAD_MODEL", ""))
    parser.add_argument("--smart-turn-model", default=os.environ.get("SPY_SMART_TURN_MODEL", ""))
    return parser


class CapturePipelineRunner:
    """Decouples PCM capture reader threads from synchronous ASR/HTTP/Grill processing (P0-11, P1-14).

    Capture reader threads read & timestamp raw frames immediately into a bounded queue and update
    the capture-arrival watchdog independently of slow downstream ASR/Grill calls. On stop/SIGTERM,
    shutdown stops intake, drains both reader threads and the processing worker thread completely,
    and flushes all buffered uncommitted speech turns before returning.
    """

    def __init__(
        self,
        pipeline: DualTrackPipeline,
        them_source: Any,
        me_source: Optional[Any] = None,
        app_server: Optional[CodexAppServerClient] = None,
        stop_event: Optional[threading.Event] = None,
        max_queue_size: int = 256,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.pipeline = pipeline
        self.them_source = them_source
        self.me_source = me_source
        self.app_server = app_server
        self.stop_event = stop_event or threading.Event()
        self.clock = clock
        self._queue: queue.Queue[Optional[tuple[str, bytes, float]]] = queue.Queue(maxsize=max(1, max_queue_size))
        self._t_them: Optional[threading.Thread] = None
        self._t_me: Optional[threading.Thread] = None
        self._t_worker: Optional[threading.Thread] = None
        self._shut_down = False
        self.dropped_frames = 0
        self.partial_shutdown = False
        self._worker_items_done = 0

    def _enqueue_frame(self, item: tuple[str, bytes, float]) -> None:
        try:
            self._queue.put_nowait(item)
        except queue.Full:
            # Drop oldest queued frame to keep capture reader non-blocking under extreme backpressure
            try:
                self._queue.get_nowait()
                self.dropped_frames += 1
            except queue.Empty:
                pass
            try:
                self._queue.put_nowait(item)
            except queue.Full:
                self.dropped_frames += 1

    def _capture_loop(self, track: str, source: Any) -> None:
        last_overflow = int(getattr(source, "overflow_count", 0) or 0)
        try:
            for chunk in source.frames():
                cur_overflow = int(getattr(source, "overflow_count", 0) or 0)
                if cur_overflow > last_overflow:
                    self.dropped_frames += cur_overflow - last_overflow
                    last_overflow = cur_overflow
                if self.stop_event.is_set():
                    break
                ts = self.clock()
                if track == "them":
                    self.pipeline.record_them_frame_arrival(ts)
                self._enqueue_frame((track, chunk, ts))
        except Exception as exc:
            if not self.stop_event.is_set():
                fail_ts = self.clock()
                if track == "them":
                    self.pipeline.report_them_failure(
                        f"系统音频采集线程异常：{exc}",
                        failed_at_s=fail_ts,
                        terminal=True,
                    )
                else:
                    self.pipeline.report_me_failure(
                        f"麦克风音频采集异常：{exc}",
                        failed_at_s=fail_ts,
                        terminal=True,
                    )
        finally:
            final_overflow = int(getattr(source, "overflow_count", 0) or 0)
            if final_overflow > last_overflow:
                self.dropped_frames += final_overflow - last_overflow

    def _worker_loop(self) -> None:
        while True:
            item = self._queue.get()
            if item is None:
                return
            track, chunk, ts = item
            try:
                self.pipeline.process_frame(track, chunk, ts)
            except Exception as exc:
                if not self.stop_event.is_set():
                    self.pipeline.report_processing_failure(f"音频处理管线异常：{exc}")
            finally:
                self._worker_items_done += 1

    def start(self) -> None:
        self.pipeline.start_async_status_worker()
        self._t_worker = threading.Thread(target=self._worker_loop, name="spy-ear-worker", daemon=True)
        self._t_worker.start()

        if self.them_source is not None:
            self._t_them = threading.Thread(
                target=self._capture_loop,
                args=("them", self.them_source),
                name="spy-ear-them",
                daemon=True,
            )
            self._t_them.start()

        if self.me_source is not None:
            self._t_me = threading.Thread(
                target=self._capture_loop,
                args=("me", self.me_source),
                name="spy-ear-me",
                daemon=True,
            )
            self._t_me.start()

    def is_capture_alive(self) -> bool:
        them_alive = self._t_them is not None and self._t_them.is_alive()
        me_alive = self._t_me is not None and self._t_me.is_alive()
        return them_alive or me_alive

    def run_until_stopped(self, poll_interval_s: float = 0.25) -> None:
        self.start()
        try:
            while not self.stop_event.is_set() and self.is_capture_alive():
                now_s = self.clock()
                self.pipeline.check_them_health(now_s)
                if self.pipeline.grill is not None and self.pipeline.grill_enabled:
                    self.pipeline.grill.reload_context_if_changed(now_s)
                self.stop_event.wait(timeout=poll_interval_s)
        finally:
            self.shutdown()

    def shutdown(
        self,
        drain_timeout_s: float = 10.0,
        worker_drain_timeout_s: Optional[float] = None,
    ) -> None:
        if self._shut_down:
            return
        self._shut_down = True
        self.stop_event.set()

        if self.them_source is not None and hasattr(self.them_source, "stop"):
            try:
                self.them_source.stop()
            except Exception:
                pass
        if self.me_source is not None and hasattr(self.me_source, "stop"):
            try:
                self.me_source.stop()
            except Exception:
                pass

        # Await both capture reader threads before sending worker drain sentinel
        for t in (self._t_them, self._t_me):
            if t is not None and t.is_alive():
                t.join(timeout=drain_timeout_s)

        if self._t_worker is not None and self._t_worker.is_alive():
            per_item_timeout = (
                worker_drain_timeout_s
                if worker_drain_timeout_s is not None
                else max(drain_timeout_s * 3.0, 30.0)
            )
            sentinel_sent = False
            stall_deadline = time.monotonic() + per_item_timeout
            last_done = self._worker_items_done
            while time.monotonic() < stall_deadline and self._t_worker.is_alive():
                try:
                    self._queue.put(None, timeout=0.1)
                    sentinel_sent = True
                    break
                except queue.Full:
                    if self._worker_items_done != last_done:
                        last_done = self._worker_items_done
                        stall_deadline = time.monotonic() + per_item_timeout
                    continue

            # R32 P1-6: Keep waiting while the worker is actively completing queued utterances
            # (applying `per_item_timeout` per utterance stall rather than killing multi-turn drains at 30s!)
            last_done = self._worker_items_done
            stall_deadline = time.monotonic() + per_item_timeout
            while self._t_worker.is_alive():
                now_m = time.monotonic()
                if now_m >= stall_deadline:
                    break
                self._t_worker.join(timeout=min(0.25, max(0.02, stall_deadline - now_m)))
                if self._t_worker.is_alive() and self._worker_items_done != last_done:
                    last_done = self._worker_items_done
                    stall_deadline = time.monotonic() + per_item_timeout

            if self._t_worker.is_alive() or not sentinel_sent:
                self.partial_shutdown = True

        # Flush ALL buffered uncommitted speech turns, unsent HTTP turns & final status to transcript.jsonl & engine before exiting
        now_s = self.clock()
        try:
            self.pipeline.flush("them", now_s)
        except Exception:
            self.partial_shutdown = True
        try:
            self.pipeline.flush("me", now_s)
        except Exception:
            self.partial_shutdown = True
        try:
            self.pipeline.flush_unsent_transcripts()
        except Exception:
            self.partial_shutdown = True
        if self.pipeline.has_unpersisted_data() or self.pipeline.has_capture_failure() or self.dropped_frames > 0:
            self.partial_shutdown = True
        self.pipeline.stop_async_status_worker(drain_timeout_s=min(drain_timeout_s, 5.0), final_retries=3)

        if self.app_server is not None:
            self.app_server.close()


def install_signal_handlers(
    stop_event: threading.Event,
    signal_box: Optional[dict[str, Any]] = None,
) -> dict[int, Any]:
    """Install graceful SIGTERM & SIGINT handlers that signal stop_event for clean drain (P1-14, R37 P1-6)."""
    previous: dict[int, Any] = {}

    def _on_signal(_signum: int, _frame: Any) -> None:
        if signal_box is not None and "signum" not in signal_box:
            signal_box["signum"] = _signum
        stop_event.set()

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            previous[sig] = signal.getsignal(sig)
            signal.signal(sig, _on_signal)
        except Exception:
            pass
    return previous


def restore_signal_handlers(previous: dict[int, Any]) -> None:
    for sig, handler in previous.items():
        try:
            signal.signal(sig, handler)
        except Exception:
            pass


def main(argv: Optional[list[str]] = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    runtime_cfg = load_ear_config(
        config_json=args.config_json,
        cli_app=args.app,
        cli_my_names=args.my_names,
    )
    grill_prompt = load_grill_prompt(args.prompt_file)

    engine = EngineHttpClient(base_url=args.engine_url)
    resolved_context_path: Path = (
        Path(args.context_file) if args.context_file else (Path(args.meeting_dir) / "context.md")
    )
    context_md = ""
    if resolved_context_path.exists():
        context_md = resolved_context_path.read_text(encoding="utf-8", errors="replace")

    asr: ASRAdapter
    if args.asr == "mlx-whisper":
        asr = MlxWhisperAdapter()
    else:
        asr = SenseVoiceAdapter(model_path=args.sensevoice_model, tokens_path=args.sensevoice_tokens)

    vad = SileroVADAdapter(model_path=args.silero_vad_model or None)
    eou = SmartTurnAdapter(model_path=args.smart_turn_model or None)

    grill_engine: Optional[GrillEngine] = None
    app_server: Optional[CodexAppServerClient] = None
    if not args.no_grill:
        app_server = CodexAppServerClient(
            reasoning_effort=runtime_cfg.grill_config.reasoning_effort,
            model=runtime_cfg.grill_config.model,
            system_instructions=grill_prompt,
            read_timeout_s=max(0.5, runtime_cfg.grill_config.max_latency_s - 0.3),
        )
        grill_engine = GrillEngine(
            meeting_id=args.meeting_id,
            backend=app_server,
            config=runtime_cfg.grill_config,
            context_md=context_md,
            context_path=resolved_context_path,
            on_whisper=lambda w: engine.post_whisper(args.meeting_id, w),
        )

    stop_event = threading.Event()
    signal_box: dict[str, Any] = {}
    prev_signals = install_signal_handlers(stop_event, signal_box)

    pipeline = DualTrackPipeline(
        meeting_id=args.meeting_id,
        meeting_dir=Path(args.meeting_dir),
        asr=asr,
        vad=vad,
        eou=eou,
        grill=grill_engine,
        grill_enabled=not args.no_grill,
        engine_client=engine,
        on_meeting_ended=lambda _mid: stop_event.set(),
        meeting_started_at_s=args.started_at,
        wait_for_audio=args.wait_for_audio,
        started_monitoring_at_s=time.time(),
    )

    them_capture = AudioTeeCapture(
        apps=runtime_cfg.apps,
        on_error=pipeline.report_them_failure,
    )
    me_capture = MicrophoneCapture()

    runner = CapturePipelineRunner(
        pipeline=pipeline,
        them_source=them_capture,
        me_source=me_capture,
        app_server=app_server,
        stop_event=stop_event,
    )
    try:
        runner.run_until_stopped(poll_interval_s=0.5)
    finally:
        restore_signal_handlers(prev_signals)

    # R32 P1-6, P1-8 & R37 P1-6:
    # - Return `2` whenever shutdown left unfinished/dropped/failed capture state (`partial_shutdown`).
    # - Return `128 + signum` (`143` for SIGTERM, `130` for SIGINT) when stopped by a signal rather than
    #   natural 120s silence auto-end so `MeetingJobRunner` distinguishes intentional `stopEar()` from
    #   unsolicited external `SIGTERM`/`SIGINT`!
    if runner.partial_shutdown:
        return 2
    if signal_box.get("signum") is not None:
        return 128 + int(signal_box["signum"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
