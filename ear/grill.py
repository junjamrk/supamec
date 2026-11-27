"""NO_OP-default real-time meeting Grill engine for AIU-SPY (S4).

Pure Python standard-library implementation with a persistent `codex app-server`
JSON-RPC 2.0 stdio client and pluggable backend / mlx-lm NO_OP pre-filter hooks.
"""

from __future__ import annotations

import json
import re
import statistics
import subprocess
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Callable, IO, Optional, Protocol

WHISPER_ICONS: dict[str, str] = {
    "conflict": "⚡",
    "gap": "❓",
    "owner": "👤",
    "mentioned": "🎯",
}

MAX_WHISPER_CHARS: dict[str, int] = {
    "conflict": 35,
    "gap": 35,
    "owner": 35,
    "mentioned": 45,
}

# Trigger keywords that bypass the 15s speech accumulation wait on committed Them turns
_TRIGGER_PATTERNS: tuple[re.Pattern[str], ...] = (
    # Numbers, metrics, SLOs
    re.compile(r"\d+(?:\.\d+)?\s*(?:%|k|w|ms|s|秒|分钟|小时|天|万|千|亿|qps|tps|rps)", re.IGNORECASE),
    re.compile(r"\b(?:QPS|TPS|SLA|SLO|P99|P95|RT|DDL|ROI|KPI|OKR)\b", re.IGNORECASE),
    # Dates & schedules
    re.compile(r"(?:周[一二三四五六日天]|下周|本周|明天|后天|月底|年底|Q[1-4]|排期|截止|上线|提测|发版)"),
    # Soft commitments / missing owner phrases
    re.compile(r"(?:尽量|后续|看情况|再对一下|回头|跟进|待定|差不多|抽空|先这样|有人看|评估一下)"),
    # Direct mention patterns
    re.compile(r"(?:你那边|你这边|你怎么看|你觉得|你来|问一下你|你确认)"),
)

_TOKEN_RE = re.compile(r"[a-z0-9]+|[\u4e00-\u9fff]+", re.IGNORECASE)
_NORM_TOPIC_RE = re.compile(r"[^\w\u4e00-\u9fff]+", re.UNICODE)


@dataclass(frozen=True)
class TranscriptTurn:
    meeting_id: str
    track: str  # "them" | "me"
    text: str
    confidence: float
    started_at: int  # epoch ms
    ended_at: int  # epoch ms
    speaker: Optional[str] = None

    @property
    def duration_s(self) -> float:
        return max(0.0, (self.ended_at - self.started_at) / 1000.0)

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "meeting_id": self.meeting_id,
            "track": self.track,
            "text": self.text,
            "confidence": round(float(self.confidence), 4),
            "started_at": int(self.started_at),
            "ended_at": int(self.ended_at),
        }
        if self.speaker:
            data["speaker"] = self.speaker
        return data


@dataclass(frozen=True)
class GrillDecision:
    action: str  # "NO_OP" | "WHISPER"
    kind: str = ""  # "conflict" | "gap" | "owner" | "mentioned"
    text: str = ""
    confidence: float = 0.0
    topic: str = ""
    source_quote: str = ""


@dataclass(frozen=True)
class GrillConfig:
    cadence_s: float = 15.0
    max_per_min: int = 1
    max_per_hour: int = 8
    topic_cooldown_min: float = 3.0
    min_conf: float = 0.8
    max_latency_s: float = 5.0
    me_dedup_window_s: float = 60.0
    recent_window_s: float = 60.0
    context_max_tokens: int = 3000
    my_names: tuple[str, ...] = ("我",)
    prefilter_p50_threshold_s: float = 2.5
    reasoning_effort: str = "low"


class GrillBackend(Protocol):
    def evaluate(self, prompt: str) -> GrillDecision:
        ...


def estimate_tokens(text: str) -> int:
    """Fast heuristic token estimator for mixed CJK/English text."""
    if not text:
        return 0
    cjk = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")
    other = len(text) - cjk
    return cjk + max(0, (other + 3) // 4)


def truncate_to_tokens(text: str, max_tokens: int) -> str:
    """Truncate text conservatively so estimated token count stays <= max_tokens."""
    if max_tokens <= 0 or not text:
        return ""
    if estimate_tokens(text) <= max_tokens:
        return text
    # Binary search largest prefix within token budget
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if estimate_tokens(text[:mid]) <= max_tokens:
            lo = mid
        else:
            hi = mid - 1
    return text[:lo].rstrip()


def normalize_topic(topic: str) -> str:
    return _NORM_TOPIC_RE.sub("", (topic or "").lower())


def _extract_semantic_tokens(text: str) -> set[str]:
    """Extract ASCII words + CJK character bigrams (and single CJK chars for short terms)."""
    tokens: set[str] = set()
    for match in _TOKEN_RE.findall((text or "").lower()):
        if match.isascii():
            if len(match) >= 2 or match.isdigit():
                tokens.add(match)
        else:
            if len(match) <= 2:
                tokens.add(match)
            else:
                for i in range(len(match) - 1):
                    tokens.add(match[i : i + 2])
    return tokens


def is_similar_to_me_utterance(whisper_text: str, whisper_topic: str, me_text: str) -> bool:
    """Check whether the user (`Me`) already asked this question or raised this topic."""
    if not me_text:
        return False
    norm_topic = normalize_topic(whisper_topic)
    norm_me = normalize_topic(me_text)
    if norm_topic and len(norm_topic) >= 2 and norm_topic in norm_me:
        return True

    w_tokens = _extract_semantic_tokens(f"{whisper_topic} {whisper_text}")
    m_tokens = _extract_semantic_tokens(me_text)
    if not w_tokens or not m_tokens:
        return False
    overlap = len(w_tokens & m_tokens)
    denom = min(len(w_tokens), len(m_tokens))
    return denom > 0 and (overlap / denom) >= 0.35


def matches_trigger_keywords(text: str, my_names: tuple[str, ...] = ()) -> bool:
    if not text:
        return False
    for pattern in _TRIGGER_PATTERNS:
        if pattern.search(text):
            return True
    lower = text.lower()
    for name in my_names:
        cleaned = (name or "").strip()
        # Ignore generic first-person pronoun "我" when scanning Them track
        if not cleaned or cleaned == "我":
            continue
        if cleaned.lower() in lower:
            return True
    return False


def enforce_whisper_length(kind: str, text: str) -> str:
    cleaned = " ".join((text or "").strip().split())
    limit = MAX_WHISPER_CHARS.get(kind, 35)
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: max(1, limit - 1)].rstrip() + "…"


def parse_grill_decision(raw_text: str) -> GrillDecision:
    """Parse structured JSON decision from Codex/model response, defaulting to NO_OP."""
    if not raw_text:
        return GrillDecision(action="NO_OP")
    candidate = raw_text.strip()
    # Extract outermost JSON object if wrapped in markdown fences or prose
    start = candidate.find("{")
    end = candidate.rfind("}")
    if start == -1 or end == -1 or end < start:
        return GrillDecision(action="NO_OP")
    try:
        obj = json.loads(candidate[start : end + 1])
    except json.JSONDecodeError:
        return GrillDecision(action="NO_OP")
    if not isinstance(obj, dict):
        return GrillDecision(action="NO_OP")

    action = str(obj.get("action", "NO_OP")).upper()
    if action != "WHISPER":
        return GrillDecision(action="NO_OP")
    return GrillDecision(
        action="WHISPER",
        kind=str(obj.get("kind", "")).lower().strip(),
        text=str(obj.get("text", "")).strip(),
        confidence=float(obj.get("confidence", 0.0) or 0.0),
        topic=str(obj.get("topic", "")).strip(),
        source_quote=str(obj.get("source_quote", "")).strip(),
    )


class CodexAppServerClient:
    """Persistent JSON-RPC 2.0 stdio client for `codex app-server` at low reasoning effort.

    Accepts injected `stdin_stream`/`stdout_stream` for deterministic unit tests without
    spawning an external process.
    """

    def __init__(
        self,
        command: Optional[list[str]] = None,
        reasoning_effort: str = "low",
        system_instructions: Optional[str] = None,
        stdin_stream: Optional[IO[str]] = None,
        stdout_stream: Optional[IO[str]] = None,
    ) -> None:
        self._command = command or ["codex", "app-server"]
        self._reasoning_effort = reasoning_effort
        self._system_instructions = system_instructions or (
            "你是 AIU-SPY 静默会议 Grill 助手。默认输出 {\"action\":\"NO_OP\"}。"
            "仅在发现高价值冲突(conflict)、方案缺口(gap)、缺Owner/DDL(owner)或点名(mentioned)时输出 "
            "{\"action\":\"WHISPER\",\"kind\":\"conflict|gap|owner|mentioned\","
            "\"text\":\"可直接说出口的简短追问\",\"confidence\":0.0-1.0,\"topic\":\"简短主题\",\"source_quote\":\"原话\"}。"
        )
        self._proc: Optional[subprocess.Popen[str]] = None
        self._stdin = stdin_stream
        self._stdout = stdout_stream
        self._next_id = 1
        self._thread_id: Optional[str] = None
        self._initialized = False

    def start(self) -> None:
        if self._stdin is None or self._stdout is None:
            self._proc = subprocess.Popen(
                self._command,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,
            )
            self._stdin = self._proc.stdin
            self._stdout = self._proc.stdout

        if not self._initialized:
            self._send_request(
                "initialize",
                {
                    "clientInfo": {"name": "aiu-spy-ear", "version": "0.1.0"},
                    "protocolVersion": "2025-03-26",
                },
            )
            self._initialized = True

        if not self._thread_id:
            res = self._send_request(
                "thread/start",
                {
                    "sandbox": "read-only",
                    "reasoningEffort": self._reasoning_effort,
                    "instructions": self._system_instructions,
                },
            )
            thread_obj = res.get("thread") if isinstance(res.get("thread"), dict) else {}
            self._thread_id = str(res.get("threadId") or thread_obj.get("id") or "thread-default")

    def close(self) -> None:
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

    def evaluate(self, prompt: str) -> GrillDecision:
        if not self._initialized or not self._thread_id:
            self.start()
        res = self._send_request(
            "turn/start",
            {
                "threadId": self._thread_id,
                "reasoningEffort": self._reasoning_effort,
                "input": [{"type": "text", "text": prompt}],
            },
        )
        raw_text = self._extract_response_text(res)
        return parse_grill_decision(raw_text)

    def _send_request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        assert self._stdin is not None and self._stdout is not None
        req_id = self._next_id
        self._next_id += 1
        frame = {"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}
        self._stdin.write(json.dumps(frame, ensure_ascii=False) + "\n")
        self._stdin.flush()

        collected_deltas: list[str] = []
        while True:
            line = self._stdout.readline()
            if not line:
                raise EOFError(f"codex app-server closed before responding to {method} (id={req_id})")
            stripped = line.strip()
            if not stripped:
                continue
            msg = json.loads(stripped)
            # Capture streamed delta notifications while waiting for our request id
            if "id" not in msg or msg.get("id") is None:
                n_params = msg.get("params") or {}
                delta = n_params.get("delta") or n_params.get("text")
                if isinstance(delta, str):
                    collected_deltas.append(delta)
                continue
            if msg.get("id") != req_id:
                continue
            if "error" in msg and msg["error"]:
                raise RuntimeError(f"codex app-server error: {msg['error']}")
            result = msg.get("result")
            if not isinstance(result, dict):
                result = {"text": str(result) if result is not None else ""}
            if collected_deltas and "text" not in result and "outputText" not in result:
                result["text"] = "".join(collected_deltas)
            return result

    @staticmethod
    def _extract_response_text(res: dict[str, Any]) -> str:
        for key in ("outputText", "text", "message", "content"):
            val = res.get(key)
            if isinstance(val, str) and val.strip():
                return val
        turn = res.get("turn")
        if isinstance(turn, dict):
            for key in ("outputText", "text"):
                val = turn.get(key)
                if isinstance(val, str) and val.strip():
                    return val
            items = turn.get("items")
            if isinstance(items, list):
                for item in reversed(items):
                    if isinstance(item, dict) and isinstance(item.get("text"), str):
                        return item["text"]
        return json.dumps(res, ensure_ascii=False)


class MlxLmNoOpPrefilter:
    """Optional fast local mlx-lm NO_OP pre-filter used only when app-server p50 > 2.5s."""

    def __init__(self, model: str = "mlx-community/Qwen2.5-1.5B-Instruct-4bit", generate_fn: Optional[Callable[..., str]] = None) -> None:
        self._model = model
        self._generate_fn = generate_fn
        self._loaded: Any = None

    def should_evaluate(self, prompt: str) -> bool:
        """Returns True if worth escalating to Codex Grill, False to drop as NO_OP."""
        if self._generate_fn is not None:
            out = self._generate_fn(prompt)
            return "WHISPER" in str(out).upper()
        try:
            import mlx_lm  # type: ignore[import-not-found]
        except ImportError:
            return True
        if self._loaded is None:
            self._loaded = mlx_lm.load(self._model)
        model, tokenizer = self._loaded
        verdict = mlx_lm.generate(
            model,
            tokenizer,
            prompt=f"判断以下会议片段是否需要追问，仅回复 NO_OP 或 WHISPER：\n{prompt[-1200:]}\n",
            max_tokens=8,
        )
        return "WHISPER" in str(verdict).upper()


@dataclass
class GrillEngine:
    """Real-time meeting Grill gate, context builder, filter, and throttler."""

    meeting_id: str
    backend: GrillBackend
    config: GrillConfig = field(default_factory=GrillConfig)
    context_md: str = ""
    on_whisper: Optional[Callable[[dict[str, Any]], None]] = None
    prefilter: Optional[Callable[[str], bool]] = None
    clock: Callable[[], float] = time.time

    _recent_turns: deque[TranscriptTurn] = field(default_factory=deque, init=False)
    _rolling_summary_lines: deque[str] = field(default_factory=lambda: deque(maxlen=20), init=False)
    _me_turns: deque[TranscriptTurn] = field(default_factory=deque, init=False)
    _them_accumulated_s: float = field(default=0.0, init=False)
    _whisper_timestamps: deque[float] = field(default_factory=deque, init=False)
    _topic_last_emitted: dict[str, float] = field(default_factory=dict, init=False)
    _backend_latencies_s: deque[float] = field(default_factory=lambda: deque(maxlen=20), init=False)
    _truncated_context: str = field(default="", init=False)

    def __post_init__(self) -> None:
        self._truncated_context = truncate_to_tokens(self.context_md, self.config.context_max_tokens)

    @property
    def backend_p50_latency_s(self) -> float:
        if not self._backend_latencies_s:
            return 0.0
        return float(statistics.median(self._backend_latencies_s))

    def should_evaluate(self, turn: TranscriptTurn) -> bool:
        """Cadence gate: evaluate ONLY committed Them turns on >=15s speech or keyword trigger."""
        if turn.track != "them":
            return False
        if not turn.text or not turn.text.strip():
            return False
        if self._them_accumulated_s + turn.duration_s >= self.config.cadence_s:
            return True
        return matches_trigger_keywords(turn.text, self.config.my_names)

    def build_context_window(self, now_s: float) -> str:
        """Build Grill prompt context: context.md (<=3k tokens) + rolling summary + last 60s."""
        cutoff_ms = int((now_s - self.config.recent_window_s) * 1000)
        while self._recent_turns and self._recent_turns[0].ended_at < cutoff_ms:
            old = self._recent_turns.popleft()
            speaker_tag = "Me" if old.track == "me" else (old.speaker or "Them")
            self._rolling_summary_lines.append(f"[{speaker_tag}] {old.text[:80]}")

        parts: list[str] = []
        if self._truncated_context:
            parts.append(f"## 会议上下文包\n{self._truncated_context}")
        if self._rolling_summary_lines:
            summary_body = "\n".join(self._rolling_summary_lines)
            parts.append(f"## 滚动摘要\n{summary_body}")
        recent_lines = []
        for t in self._recent_turns:
            tag = "Me" if t.track == "me" else (t.speaker or "Them")
            recent_lines.append(f"[{tag}] {t.text}")
        parts.append("## 最近 60 秒逐字稿\n" + ("\n".join(recent_lines) if recent_lines else "(空)"))
        parts.append(
            "## 指令\n默认返回 {\"action\":\"NO_OP\"}。仅在明确存在冲突(conflict)/缺口(gap)/缺Owner(owner)/点名(mentioned)时返回 WHISPER JSON。"
        )
        return "\n\n".join(parts)

    def on_turn(self, turn: TranscriptTurn) -> Optional[dict[str, Any]]:
        """Process a committed Them or Me turn. Returns emitted whisper payload or None."""
        now_s = self.clock()
        self._recent_turns.append(turn)

        if turn.track == "me":
            self._me_turns.append(turn)
            self._prune_me_turns(now_s)
            return None

        trigger = self.should_evaluate(turn)
        if not trigger:
            self._them_accumulated_s += turn.duration_s
            return None

        # Reset speech accumulation once gate fires
        self._them_accumulated_s = 0.0
        prompt = self.build_context_window(now_s)

        # Optional local mlx-lm NO_OP prefilter if p50 > 2.5s
        if (
            self.prefilter is not None
            and len(self._backend_latencies_s) >= 3
            and self.backend_p50_latency_s > self.config.prefilter_p50_threshold_s
        ):
            if not self.prefilter(prompt):
                return None

        eval_start = self.clock()
        decision = self.backend.evaluate(prompt)
        eval_end = self.clock()
        self._backend_latencies_s.append(max(0.0, eval_end - eval_start))

        return self._filter_and_emit(decision, turn, eval_end)

    def _prune_me_turns(self, now_s: float) -> None:
        cutoff_ms = int((now_s - self.config.me_dedup_window_s) * 1000)
        while self._me_turns and self._me_turns[0].ended_at < cutoff_ms:
            self._me_turns.popleft()

    def _filter_and_emit(
        self,
        decision: GrillDecision,
        turn: TranscriptTurn,
        now_s: float,
    ) -> Optional[dict[str, Any]]:
        # 1. Default NO_OP drop
        if decision.action != "WHISPER":
            return None
        if decision.kind not in WHISPER_ICONS:
            return None
        if not decision.text or not decision.text.strip():
            return None

        # 2. Confidence floor (>= 0.8)
        if decision.confidence < self.config.min_conf:
            return None

        # 3. End-to-end latency cap (<= 5.0s)
        e2e_latency_s = max(0.0, now_s - (turn.ended_at / 1000.0))
        if e2e_latency_s > self.config.max_latency_s:
            return None

        # 4. Rate limits: <= 1/min and <= 8/hour
        while self._whisper_timestamps and (now_s - self._whisper_timestamps[0]) > 3600.0:
            self._whisper_timestamps.popleft()
        recent_min = sum(1 for ts in self._whisper_timestamps if (now_s - ts) < 60.0)
        if recent_min >= self.config.max_per_min:
            return None
        if len(self._whisper_timestamps) >= self.config.max_per_hour:
            return None

        # 5. Topic cooldown (3 minutes)
        norm_topic = normalize_topic(decision.topic or decision.text[:16])
        if norm_topic:
            last_ts = self._topic_last_emitted.get(norm_topic)
            if last_ts is not None and (now_s - last_ts) < (self.config.topic_cooldown_min * 60.0):
                return None

        # 6. Me-track deduplication (last 60s)
        self._prune_me_turns(now_s)
        for me_turn in self._me_turns:
            if is_similar_to_me_utterance(decision.text, decision.topic, me_turn.text):
                return None

        # 7. Length guard & payload matching engine/src/types.ts WhisperEntry
        safe_text = enforce_whisper_length(decision.kind, decision.text)
        payload: dict[str, Any] = {
            "meeting_id": self.meeting_id,
            "kind": decision.kind,
            "icon": WHISPER_ICONS[decision.kind],
            "text": safe_text,
            "source_quote": decision.source_quote or turn.text,
            "topic": decision.topic or norm_topic or decision.kind,
            "confidence": round(float(decision.confidence), 4),
            "latency_ms": round(e2e_latency_s * 1000.0, 1),
            "bookmarked": False,
            "created_at": int(now_s * 1000),
        }

        self._whisper_timestamps.append(now_s)
        if norm_topic:
            self._topic_last_emitted[norm_topic] = now_s

        if self.on_whisper is not None:
            self.on_whisper(payload)
        return payload
