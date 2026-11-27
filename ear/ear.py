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
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterator, Optional, Protocol

# Allow running both as `python3 ear/ear.py` and imported via `ear/tests`
_EAR_DIR = str(Path(__file__).resolve().parent)
if _EAR_DIR not in sys.path:
    sys.path.insert(0, _EAR_DIR)

from grill import (  # noqa: E402
    CodexAppServerClient,
    GrillConfig,
    GrillEngine,
    TranscriptTurn,
)

SAMPLE_RATE = 16000
SAMPLE_WIDTH_BYTES = 2
ZERO_RMS_THRESHOLD = 1e-4
ZERO_RMS_WINDOW_S = 10.0
ZERO_RMS_ALERT_MESSAGE = "系统音频无输入，请检查屏幕与系统音频录制权限"
MEETING_SILENCE_END_S = 120.0
MIN_ASR_CONFIDENCE = 0.5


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
    """Detects >=120s contiguous silence on the meeting process (`Them`) to signal meeting end."""

    threshold: float = 1e-3
    duration_s: float = MEETING_SILENCE_END_S

    _silence_started_at: Optional[float] = field(default=None, init=False)
    _ended_emitted: bool = field(default=False, init=False)

    def observe(self, rms: float, timestamp_s: float) -> bool:
        if rms < self.threshold:
            if self._silence_started_at is None:
                self._silence_started_at = timestamp_s
            elif not self._ended_emitted and (timestamp_s - self._silence_started_at) >= self.duration_s:
                self._ended_emitted = True
                return True
            return False

        self._silence_started_at = None
        self._ended_emitted = False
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


# MARK: - Audio Capture Sources


class AudioTeeCapture:
    """Spawns `audiotee` targeting the meeting process to capture `Them` at 16kHz mono PCM16."""

    def __init__(
        self,
        process_name: str = "Lark",
        audiotee_bin: str = "audiotee",
        sample_rate: int = SAMPLE_RATE,
        chunk_ms: int = 200,
    ) -> None:
        self.process_name = process_name
        self.audiotee_bin = audiotee_bin
        self.sample_rate = sample_rate
        self.chunk_bytes = int(sample_rate * SAMPLE_WIDTH_BYTES * (chunk_ms / 1000.0))
        self._proc: Optional[subprocess.Popen[bytes]] = None

    def frames(self) -> Iterator[bytes]:
        cmd = [
            self.audiotee_bin,
            "--process",
            self.process_name,
            "--sample-rate",
            str(self.sample_rate),
            "--channels",
            "1",
            "--format",
            "pcm16",
        ]
        self._proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        assert self._proc.stdout is not None
        try:
            while True:
                chunk = self._proc.stdout.read(self.chunk_bytes)
                if not chunk:
                    break
                yield chunk
        finally:
            self.stop()

    def stop(self) -> None:
        if self._proc is not None:
            try:
                self._proc.terminate()
                self._proc.wait(timeout=2)
            except Exception:
                try:
                    self._proc.kill()
                except Exception:
                    pass
            self._proc = None


class MicrophoneCapture:
    """Captures local microphone (`Me` track) at 16kHz mono PCM16 via lazy `sounddevice`."""

    def __init__(self, sample_rate: int = SAMPLE_RATE, chunk_ms: int = 200) -> None:
        self.sample_rate = sample_rate
        self.blocksize = int(sample_rate * (chunk_ms / 1000.0))
        self._stop_event = threading.Event()

    def frames(self) -> Iterator[bytes]:
        import sounddevice as sd  # type: ignore[import-not-found]

        with sd.RawInputStream(
            samplerate=self.sample_rate,
            channels=1,
            dtype="int16",
            blocksize=self.blocksize,
        ) as stream:
            while not self._stop_event.is_set():
                data, _overflowed = stream.read(self.blocksize)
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
    """Coordinates Them/Me audio tracks, 10s zero-RMS self-check, VAD/EOU/ASR, JSONL persistence, and Grill."""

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

        self.zero_rms_monitor = ZeroRMSMonitor(duration_s=zero_rms_window_s)
        self.silence_monitor = MeetingSilenceMonitor(duration_s=silence_end_s)
        self._buffers: dict[str, _TrackBuffer] = {"them": _TrackBuffer(), "me": _TrackBuffer()}
        self._lock = threading.Lock()

    def process_frame(self, track: str, pcm16: bytes, timestamp_s: float) -> Optional[TranscriptTurn]:
        """Ingest one PCM16 audio chunk for `them` or `me` track."""
        if track not in ("them", "me"):
            raise ValueError(f"Unsupported track: {track}")

        with self._lock:
            rms = compute_pcm16_rms(pcm16)
            if track == "them":
                status_event = self.zero_rms_monitor.observe(rms, timestamp_s)
                if status_event is not None:
                    status_payload = {"meeting_id": self.meeting_id, **status_event}
                    if self.engine_client is not None:
                        self.engine_client.post_ear_status(
                            self.meeting_id,
                            ok=bool(status_event["ok"]),
                            alert=status_event.get("alert"),
                        )
                    if self.on_ear_status is not None:
                        self.on_ear_status(status_payload)

                if self.silence_monitor.observe(rms, timestamp_s):
                    ended_payload = {"meeting_id": self.meeting_id, "ok": True, "ended": True}
                    if self.engine_client is not None:
                        self.engine_client.post_ear_status(self.meeting_id, ok=True, ended=True)
                    if self.on_ear_status is not None:
                        self.on_ear_status(ended_payload)
                    if self.on_meeting_ended is not None:
                        self.on_meeting_ended(self.meeting_id)

            buf = self._buffers[track]
            is_speech = self.vad.is_speech(pcm16, SAMPLE_RATE)

            if is_speech:
                if buf.started_at_s is None:
                    buf.started_at_s = timestamp_s
                buf.pcm.extend(pcm16)
                buf.last_speech_at_s = timestamp_s
                return None

            if buf.started_at_s is None or buf.last_speech_at_s is None:
                return None

            silence_s = max(0.0, timestamp_s - buf.last_speech_at_s)
            if not self.eou.is_turn_complete(bytes(buf.pcm), silence_s):
                buf.pcm.extend(pcm16)
                return None

            audio_bytes = bytes(buf.pcm)
            started_s = buf.started_at_s
            ended_s = buf.last_speech_at_s
            self._buffers[track] = _TrackBuffer()

        return self._transcribe_and_commit(track, audio_bytes, started_s, ended_s)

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
        asr_result = self.asr.transcribe(audio_bytes, SAMPLE_RATE)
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
        """Persist committed turn to transcript.jsonl, POST to engine, and feed Grill."""
        entry_dict = turn.to_dict()
        with self.transcript_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry_dict, ensure_ascii=False) + "\n")

        if self.engine_client is not None:
            self.engine_client.post_transcript(self.meeting_id, entry_dict)
        if self.on_transcript is not None:
            self.on_transcript(entry_dict)

        if self.grill is not None and self.grill_enabled:
            self.grill.on_turn(turn)

        return turn


def main(argv: Optional[list[str]] = None) -> int:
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
    parser.add_argument("--app", default="Lark", help="Target meeting process name for audiotee")
    parser.add_argument("--my-names", default="", help="Comma-separated names for 🎯 mentioned detection")
    parser.add_argument("--no-grill", action="store_true", help="Transcribe only (unscheduled meeting mode)")
    parser.add_argument("--asr", choices=("sensevoice", "mlx-whisper"), default="sensevoice")
    parser.add_argument("--sensevoice-model", default=os.environ.get("SPY_SENSEVOICE_MODEL", ""))
    parser.add_argument("--sensevoice-tokens", default=os.environ.get("SPY_SENSEVOICE_TOKENS", ""))
    parser.add_argument("--silero-vad-model", default=os.environ.get("SPY_SILERO_VAD_MODEL", ""))
    parser.add_argument("--smart-turn-model", default=os.environ.get("SPY_SMART_TURN_MODEL", ""))
    args = parser.parse_args(argv)

    engine = EngineHttpClient(base_url=args.engine_url)
    context_md = ""
    if args.context_file and os.path.exists(args.context_file):
        context_md = Path(args.context_file).read_text(encoding="utf-8")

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
        names = tuple(n.strip() for n in args.my_names.split(",") if n.strip()) or ("我",)
        app_server = CodexAppServerClient()
        grill_engine = GrillEngine(
            meeting_id=args.meeting_id,
            backend=app_server,
            config=GrillConfig(my_names=names),
            context_md=context_md,
            on_whisper=lambda w: engine.post_whisper(args.meeting_id, w),
        )

    stop_event = threading.Event()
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
    )

    them_capture = AudioTeeCapture(process_name=args.app)
    me_capture = MicrophoneCapture()

    def _pump(track: str, source: Any) -> None:
        try:
            for chunk in source.frames():
                if stop_event.is_set():
                    break
                pipeline.process_frame(track, chunk, time.time())
        except Exception:
            pass

    t_them = threading.Thread(target=_pump, args=("them", them_capture), daemon=True)
    t_me = threading.Thread(target=_pump, args=("me", me_capture), daemon=True)
    t_them.start()
    t_me.start()

    try:
        while not stop_event.is_set() and (t_them.is_alive() or t_me.is_alive()):
            stop_event.wait(timeout=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()
        them_capture.stop()
        me_capture.stop()
        now_s = time.time()
        pipeline.flush("them", now_s)
        pipeline.flush("me", now_s)
        if app_server is not None:
            app_server.close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
