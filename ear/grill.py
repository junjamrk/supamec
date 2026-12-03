"""NO_OP-default real-time meeting Grill engine for AIU-SPY (S4).

Pure Python standard-library implementation with a persistent `codex app-server`
JSON-RPC 2.0 stdio client (proper initialize/initialized handshake, ack-first turn/start
+ notification dispatch, deadline-bounded non-blocking reads via selectors, stderr drain,
and independent subprocess recovery) plus pluggable backend / mlx-lm NO_OP pre-filter hooks.
"""

from __future__ import annotations

import json
import os
import re
import selectors
import statistics
import subprocess
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, IO, Optional, Protocol, Sequence, Union

WHISPER_ICONS: dict[str, str] = {
    "conflict": "⚡",
    "gap": "❓",
    "owner": "👤",
    "mentioned": "🎯",
    "fact_check": "⚡",
    "stance": "🧭",
    "qa_reply": "💬",
}

ADVISOR_LABELS: dict[str, str] = {
    "fact_check": "事实纠偏",
    "stance": "拍板立场",
    "mentioned": "点名替答",
    "qa_reply": "会中问答",
    "conflict": "事实冲突",
    "gap": "方案缺口",
    "owner": "Owner/DDL",
}

MAX_WHISPER_CHARS: dict[str, int] = {
    "conflict": 90,
    "gap": 90,
    "owner": 90,
    "mentioned": 45,
    "fact_check": 90,
    "stance": 90,
    "qa_reply": 90,
}

MAX_TALKING_POINTS = 4
MAX_TALKING_POINT_CHARS = 90
MAX_CONTEXT_FILE_BYTES = 512 * 1024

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
    # Architecture trade-offs / stance / decision patterns
    re.compile(r"(?:架构|取舍|拍板|兜底|降级|回滚|灰度|全量|重构|切流|迁移|二选一|选哪个|定一下|拍个板)"),
)

_TOKEN_RE = re.compile(r"[a-z0-9]+|[\u4e00-\u9fff]+", re.IGNORECASE)
_NORM_TOPIC_RE = re.compile(r"[^\w\u4e00-\u9fff]+", re.UNICODE)

DEFAULT_GRILL_INSTRUCTIONS = (
    "你是 AIU-SPY 2.0 实时会议 Runtime 参谋。默认输出 {\"action\":\"NO_OP\"}（>=85% 场景保持静默，拒绝废话）。"
    "仅在以下高含金量时机输出 WHISPER JSON：\n"
    "1. fact_check（⚡ 事实/技术纠偏）：对照会前/会中热加载的 context.md 代码与文档、bytedcli 数据或前文结论，"
    "明确指出对方数据、现状或技术前提的偏差；\n"
    "2. stance（🧭 拍板立场建议）：讨论涉及架构取舍、灰度/回滚兜底、排期边界或职责划界时，"
    "给出利弊权衡与建议拍板条件；\n"
    "3. mentioned（🎯 点名替答提词）：对方点名用户或直接询问用户负责范围时，"
    "给出简练主结论（<=45字）并附 2-3 条口语化回答要点（talking_points）；\n"
    "（兼容旧类型：conflict / gap / owner / qa_reply）。\n"
    "严格输出 JSON：{\"action\":\"WHISPER\",\"kind\":\"fact_check|stance|mentioned|conflict|gap|owner|qa_reply\","
    "\"text\":\"精炼主结论（<=90字，mentioned <=45字）\",\"confidence\":0.0-1.0,"
    "\"topic\":\"简短主题\",\"source_quote\":\"依据摘录或触发原话\","
    "\"talking_points\":[\"可选口语化要点1\",\"可选要点2\"]}。"
)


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


def _normalize_talking_points(raw: Any) -> tuple[str, ...]:
    """Normalize optional talking_points into a clean, bounded tuple of strings."""
    if not raw:
        return ()
    items: list[str] = []
    if isinstance(raw, str):
        parts = re.split(r"[\n;；]+", raw)
    elif isinstance(raw, (list, tuple)):
        parts = [str(p) for p in raw]
    else:
        return ()
    for part in parts:
        cleaned = " ".join(part.strip().split())
        if not cleaned:
            continue
        if len(cleaned) > MAX_TALKING_POINT_CHARS:
            cleaned = cleaned[: max(1, MAX_TALKING_POINT_CHARS - 1)].rstrip() + "…"
        items.append(cleaned)
        if len(items) >= MAX_TALKING_POINTS:
            break
    return tuple(items)


@dataclass(frozen=True)
class GrillDecision:
    action: str  # "NO_OP" | "WHISPER"
    kind: str = ""  # "fact_check" | "stance" | "mentioned" | "qa_reply" | "conflict" | "gap" | "owner"
    text: str = ""
    confidence: float = 0.0
    topic: str = ""
    source_quote: str = ""
    talking_points: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        normalized = _normalize_talking_points(self.talking_points)
        if normalized != self.talking_points:
            object.__setattr__(self, "talking_points", normalized)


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
    context_reload_interval_s: float = 10.0
    my_names: tuple[str, ...] = ("我",)
    prefilter_p50_threshold_s: float = 2.5
    reasoning_effort: str = "low"
    model: Optional[str] = None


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
    limit = MAX_WHISPER_CHARS.get(kind, 90)
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: max(1, limit - 1)].rstrip() + "…"


def parse_grill_decision(raw_text: str) -> GrillDecision:
    """Parse structured JSON decision from Codex/model response, defaulting to NO_OP."""
    if not raw_text:
        return GrillDecision(action="NO_OP")
    candidate = raw_text.strip()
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
    raw_points = obj.get("talking_points")
    if raw_points is None:
        raw_points = obj.get("points")
    return GrillDecision(
        action="WHISPER",
        kind=str(obj.get("kind", "")).lower().strip(),
        text=str(obj.get("text", "")).strip(),
        confidence=float(obj.get("confidence", 0.0) or 0.0),
        topic=str(obj.get("topic", "")).strip(),
        source_quote=str(obj.get("source_quote", "")).strip(),
        talking_points=_normalize_talking_points(raw_points),
    )


def _extract_turn_id(obj: dict[str, Any]) -> Optional[str]:
    if not isinstance(obj, dict):
        return None
    for key in ("turnId", "turn_id"):
        val = obj.get(key)
        if isinstance(val, str) and val:
            return val
    turn = obj.get("turn")
    if isinstance(turn, dict):
        tid = turn.get("id")
        if isinstance(tid, str) and tid:
            return tid
    item = obj.get("item")
    if isinstance(item, dict):
        tid = item.get("turnId") or item.get("turn_id")
        if isinstance(tid, str) and tid:
            return tid
    return None


def _extract_thread_id(obj: dict[str, Any]) -> Optional[str]:
    if not isinstance(obj, dict):
        return None
    for key in ("threadId", "thread_id"):
        val = obj.get(key)
        if isinstance(val, str) and val:
            return val
    thread = obj.get("thread")
    if isinstance(thread, dict):
        tid = thread.get("id")
        if isinstance(tid, str) and tid:
            return tid
    turn = obj.get("turn")
    if isinstance(turn, dict):
        tid = turn.get("threadId") or turn.get("thread_id")
        if isinstance(tid, str) and tid:
            return tid
    item = obj.get("item")
    if isinstance(item, dict):
        tid = item.get("threadId") or item.get("thread_id")
        if isinstance(tid, str) and tid:
            return tid
    return None


def _extract_completed_item_text(item: Any) -> str:
    if not isinstance(item, dict):
        return ""
    item_type = str(item.get("type", "")).lower()
    role = str(item.get("role", "")).lower()
    # Ignore non-assistant/user/tool items if explicitly typed as something else
    if item_type and item_type not in ("agentmessage", "agent_message", "message", "assistant_message", "text"):
        return ""
    if role and role not in ("assistant", "agent", "model"):
        return ""
    text = item.get("text")
    if isinstance(text, str) and text.strip():
        return text
    content = item.get("content")
    if isinstance(content, str) and content.strip():
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for part in content:
            if isinstance(part, dict):
                t = part.get("text") or part.get("value")
                if isinstance(t, str):
                    parts.append(t)
            elif isinstance(part, str):
                parts.append(part)
        joined = "".join(parts)
        if joined.strip():
            return joined
    return ""


class CodexAppServerClient:
    """Persistent JSON-RPC 2.0 stdio client for `codex app-server` (P0-10).

    Implements:
    - Full `initialize` -> response -> `initialized` notification -> `thread/start` handshake
    - Ack-first `turn/start` extracting `turn_id`, then reading notifications until matching
      `turn/completed` / `turn/failed` (ignoring interleaved notifications for other turns,
      avoiding double-counting between `item/agentMessage/delta` and `item/completed`)
    - Non-blocking deadline-bounded stdout reading via `selectors` on raw fd (never hangs)
    - Background daemon thread draining subprocess `stderr` so pipe buffers never deadlock
    - Independent recovery (`reset()`) on timeout / EOF without crashing audio capture
    """

    def __init__(
        self,
        command: Optional[list[str]] = None,
        reasoning_effort: str = "low",
        model: Optional[str] = None,
        system_instructions: Optional[str] = None,
        stdin_stream: Optional[IO[str]] = None,
        stdout_stream: Optional[IO[str]] = None,
        read_timeout_s: float = 4.5,
        monotonic_clock: Callable[[], float] = time.monotonic,
    ) -> None:
        cleaned_model = str(model).strip() if model and str(model).strip() else None
        self._model = cleaned_model
        self._command = command or (
            ["codex", "-m", cleaned_model, "app-server"] if cleaned_model else ["codex", "app-server"]
        )
        self._reasoning_effort = reasoning_effort
        self._system_instructions = system_instructions or DEFAULT_GRILL_INSTRUCTIONS
        self._injected_streams = stdin_stream is not None and stdout_stream is not None
        self._stdin = stdin_stream
        self._stdout = stdout_stream
        self._read_timeout_s = max(0.05, float(read_timeout_s))
        self._monotonic = monotonic_clock

        self._proc: Optional[subprocess.Popen[Any]] = None
        self._stderr_thread: Optional[threading.Thread] = None
        self._stderr_tail: deque[str] = deque(maxlen=32)
        self._rx_buf = bytearray()
        self._next_id = 1
        self._thread_id: Optional[str] = None
        self._initialized = False
        self.recovery_count = 0
        self.last_error: Optional[str] = None

    @property
    def system_instructions(self) -> str:
        return self._system_instructions

    @property
    def reasoning_effort(self) -> str:
        return self._reasoning_effort

    @property
    def thread_id(self) -> Optional[str]:
        return self._thread_id

    def start(self, deadline: Optional[float] = None) -> None:
        effective_deadline = deadline if deadline is not None else (self._monotonic() + self._read_timeout_s)

        if self._stdin is None or self._stdout is None:
            self._proc = subprocess.Popen(
                self._command,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                bufsize=0,
            )
            self._stdin = self._proc.stdin
            self._stdout = self._proc.stdout
            self._rx_buf.clear()
            if self._proc.stderr is not None:
                self._stderr_thread = threading.Thread(
                    target=self._drain_stderr,
                    args=(self._proc.stderr,),
                    daemon=True,
                )
                self._stderr_thread.start()

        if not self._initialized:
            init_id = self._send_frame(
                "initialize",
                {
                    "clientInfo": {"name": "aiu-spy-ear", "version": "0.1.0"},
                    "protocolVersion": "2025-03-26",
                },
                expect_id=True,
            )
            self._wait_for_response(init_id, effective_deadline)
            # Required JSON-RPC notification completing the handshake
            self._send_frame("initialized", {}, expect_id=False)
            self._initialized = True

        if not self._thread_id:
            thread_params: dict[str, Any] = {
                "sandbox": "read-only",
                "instructions": self._system_instructions,
                "developerInstructions": self._system_instructions,
            }
            if self._model:
                thread_params["model"] = self._model
            thread_req_id = self._send_frame(
                "thread/start",
                thread_params,
                expect_id=True,
            )
            res, _ = self._wait_for_response(thread_req_id, effective_deadline)
            thread_obj = res.get("thread") if isinstance(res.get("thread"), dict) else {}
            tid = res.get("threadId") or thread_obj.get("id")
            if not tid:
                raise RuntimeError("codex app-server thread/start did not return thread id")
            self._thread_id = str(tid)

    def _drain_stderr(self, stream: IO[Any]) -> None:
        try:
            while True:
                line = stream.readline()
                if not line:
                    break
                if isinstance(line, bytes):
                    text = line.decode("utf-8", errors="replace").strip()
                else:
                    text = str(line).strip()
                if text:
                    self._stderr_tail.append(text)
        except Exception:
            pass

    def close(self) -> None:
        if self._proc is not None:
            try:
                self._proc.terminate()
                self._proc.wait(timeout=1.5)
            except Exception:
                try:
                    self._proc.kill()
                except Exception:
                    pass
            self._proc = None
        if not self._injected_streams:
            self._stdin = None
            self._stdout = None
        self._rx_buf.clear()
        self._initialized = False
        self._thread_id = None

    def reset(self) -> None:
        """Recover backend independently without disrupting audio capture."""
        self.recovery_count += 1
        self.close()

    def evaluate(self, prompt: str, timeout_s: Optional[float] = None) -> GrillDecision:
        budget = self._read_timeout_s if timeout_s is None else max(0.05, float(timeout_s))
        deadline = self._monotonic() + budget
        try:
            if not self._initialized or not self._thread_id:
                self.start(deadline=deadline)

            turn_req_id = self._send_frame(
                "turn/start",
                {
                    "threadId": self._thread_id,
                    "effort": self._reasoning_effort,
                    "input": [{"type": "text", "text": prompt}],
                },
                expect_id=True,
            )

            ack_result, pre_ack_notifications = self._wait_for_response(turn_req_id, deadline)
            # P0-10: REQUIRE a non-empty turn_id in the turn/start ack response
            turn_id = _extract_turn_id(ack_result)
            if not turn_id:
                raise RuntimeError("codex app-server turn/start ack missing turn_id")

            ack_thread_id = _extract_thread_id(ack_result)
            if ack_thread_id and ack_thread_id != self._thread_id:
                raise RuntimeError(
                    f"codex app-server turn/start ack thread_id mismatch: {ack_thread_id} != {self._thread_id}"
                )

            ack_turn = ack_result.get("turn") if isinstance(ack_result.get("turn"), dict) else {}
            ack_status = str(ack_result.get("status") or ack_turn.get("status") or "").lower()

            # Track deltas and completed-item text separately so we never double-count
            deltas: list[str] = []
            completed_item_text: str = ""
            turn_failed = False
            turn_done = False

            def _handle_notification(msg: dict[str, Any]) -> None:
                nonlocal completed_item_text, turn_failed, turn_done
                method = str(msg.get("method", ""))
                params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
                notif_turn_id = _extract_turn_id(params)
                notif_thread_id = _extract_thread_id(params)

                # Ignore notifications for any other thread or turn
                if notif_thread_id is not None and notif_thread_id != self._thread_id:
                    return
                if notif_turn_id != turn_id:
                    return

                if method in ("item/agentMessage/delta", "turn/delta", "agentMessage/delta"):
                    delta = params.get("delta")
                    if not isinstance(delta, str):
                        delta = params.get("text")
                    if isinstance(delta, str):
                        deltas.append(delta)
                elif method == "item/completed":
                    extracted = _extract_completed_item_text(params.get("item"))
                    if extracted:
                        completed_item_text = extracted
                elif method in ("turn/failed", "turn/interrupted", "error"):
                    # Require explicit thread_id match on terminal turn notifications when provided
                    if notif_thread_id != self._thread_id:
                        return
                    turn_failed = True
                    turn_done = True
                elif method == "turn/completed":
                    # P0-10: REQUIRE matching thread_id AND turn_id on completion
                    if notif_thread_id != self._thread_id:
                        return
                    turn_obj = params.get("turn") if isinstance(params.get("turn"), dict) else {}
                    status = str(params.get("status") or turn_obj.get("status") or "completed").lower()
                    if status in ("failed", "interrupted", "cancelled", "error") or params.get("error") or turn_obj.get("error"):
                        turn_failed = True
                    else:
                        if not deltas and not completed_item_text:
                            fallback = self._extract_inline_result_text(params)
                            if fallback:
                                completed_item_text = fallback
                    turn_done = True

            for buffered in pre_ack_notifications:
                _handle_notification(buffered)

            # R3-34: Synchronous terminal-ack shortcut requires BOTH matching thread_id AND non-empty turn_id.
            # If the ack omits thread_id, do NOT short-circuit — wait for correlated turn/completed notification.
            if (
                not turn_done
                and ack_thread_id == self._thread_id
                and bool(turn_id)
                and ack_status in ("completed", "failed", "interrupted", "cancelled")
            ):
                if ack_status != "completed" or ack_result.get("error") or ack_turn.get("error"):
                    turn_failed = True
                elif not deltas and not completed_item_text:
                    completed_item_text = self._extract_inline_result_text(ack_result)
                turn_done = True

            while not turn_done:
                msg = self._read_json_message(deadline)
                # Ignore unrelated RPC responses while awaiting turn notifications
                if "method" in msg:
                    _handle_notification(msg)

            if turn_failed:
                self.last_error = "turn failed or interrupted"
                return GrillDecision(action="NO_OP")

            final_text = "".join(deltas) if deltas else completed_item_text
            self.last_error = None
            return parse_grill_decision(final_text)

        except (TimeoutError, EOFError, BrokenPipeError, OSError, RuntimeError, json.JSONDecodeError) as exc:
            self.last_error = str(exc)
            self.reset()
            return GrillDecision(action="NO_OP")

    def _send_frame(self, method: str, params: dict[str, Any], expect_id: bool) -> int:
        assert self._stdin is not None
        frame: dict[str, Any] = {"jsonrpc": "2.0", "method": method, "params": params}
        req_id = 0
        if expect_id:
            req_id = self._next_id
            self._next_id += 1
            frame["id"] = req_id
        serialized = json.dumps(frame, ensure_ascii=False) + "\n"
        if hasattr(self._stdin, "mode") and "b" in str(getattr(self._stdin, "mode", "")):
            self._stdin.write(serialized.encode("utf-8"))  # type: ignore[arg-type]
        else:
            try:
                self._stdin.write(serialized)
            except TypeError:
                self._stdin.write(serialized.encode("utf-8"))  # type: ignore[arg-type]
        self._stdin.flush()
        return req_id

    def _wait_for_response(self, req_id: int, deadline: float) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        buffered_notifications: list[dict[str, Any]] = []
        while True:
            msg = self._read_json_message(deadline)
            if "id" not in msg or msg.get("id") is None:
                if "method" in msg:
                    buffered_notifications.append(msg)
                continue
            if msg.get("id") != req_id:
                continue
            if msg.get("error"):
                raise RuntimeError(f"codex app-server error: {msg['error']}")
            result = msg.get("result")
            if not isinstance(result, dict):
                result = {"text": str(result) if result is not None else ""}
            return result, buffered_notifications

    def _read_json_message(self, deadline: float) -> dict[str, Any]:
        while True:
            line = self._readline_with_deadline(deadline)
            stripped = line.strip()
            if not stripped:
                continue
            parsed = json.loads(stripped)
            if isinstance(parsed, dict):
                return parsed

    def _readline_with_deadline(self, deadline: float) -> str:
        assert self._stdout is not None
        fd: Optional[int] = None
        try:
            fd = self._stdout.fileno()
        except Exception:
            fd = None

        if fd is None:
            # In-memory stream (e.g. io.StringIO)
            if self._monotonic() > deadline:
                raise TimeoutError("codex app-server read deadline exceeded")
            line = self._stdout.readline()
            if not line:
                raise EOFError("codex app-server stream closed")
            return line.decode("utf-8", errors="replace") if isinstance(line, bytes) else str(line)

        # Real file descriptor: use raw os.read + selectors so Python IO buffering never hides data
        while True:
            nl_idx = self._rx_buf.find(b"\n")
            if nl_idx != -1:
                raw_line = bytes(self._rx_buf[: nl_idx + 1])
                del self._rx_buf[: nl_idx + 1]
                return raw_line.decode("utf-8", errors="replace")

            remaining = deadline - self._monotonic()
            if remaining <= 0:
                raise TimeoutError("codex app-server read deadline exceeded")

            sel = selectors.DefaultSelector()
            try:
                sel.register(fd, selectors.EVENT_READ)
                events = sel.select(timeout=remaining)
            finally:
                sel.close()

            if not events:
                raise TimeoutError("codex app-server read deadline exceeded")

            chunk = os.read(fd, 4096)
            if not chunk:
                if self._rx_buf:
                    raw_line = bytes(self._rx_buf)
                    self._rx_buf.clear()
                    return raw_line.decode("utf-8", errors="replace")
                raise EOFError("codex app-server closed stdout")
            self._rx_buf.extend(chunk)

    @staticmethod
    def _extract_inline_result_text(res: dict[str, Any]) -> str:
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
                    extracted = _extract_completed_item_text(item)
                    if extracted:
                        return extracted
        return ""


class MlxLmNoOpPrefilter:
    """Optional fast local mlx-lm NO_OP pre-filter used only when app-server p50 > 2.5s."""

    def __init__(
        self,
        model: str = "mlx-community/Qwen2.5-1.5B-Instruct-4bit",
        generate_fn: Optional[Callable[..., str]] = None,
    ) -> None:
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
    """Real-time meeting Runtime Advisor gate, context builder, hot-reloader, filter, and throttler."""

    meeting_id: str
    backend: GrillBackend
    config: GrillConfig = field(default_factory=GrillConfig)
    context_md: str = ""
    context_path: Optional[Union[str, Path]] = None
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
    _resolved_context_path: Optional[Path] = field(default=None, init=False)
    _last_context_check_s: Optional[float] = field(default=None, init=False)
    _context_reload_count: int = field(default=0, init=False)
    _context_lock: threading.Lock = field(default_factory=threading.Lock, init=False)

    def __post_init__(self) -> None:
        if self.context_path is not None:
            raw_path = str(self.context_path).strip()
            if raw_path:
                self._resolved_context_path = Path(raw_path)
        self._truncated_context = truncate_to_tokens(self.context_md, self.config.context_max_tokens)
        if self._resolved_context_path is not None and not self.context_md:
            self.reload_context_if_changed(force=True)

    @property
    def context_reload_count(self) -> int:
        with self._context_lock:
            return self._context_reload_count

    @property
    def backend_p50_latency_s(self) -> float:
        if not self._backend_latencies_s:
            return 0.0
        return float(statistics.median(self._backend_latencies_s))

    def update_context(self, context_md: str) -> None:
        """Directly update the in-memory meeting context snapshot."""
        with self._context_lock:
            self.context_md = context_md or ""
            self._truncated_context = truncate_to_tokens(self.context_md, self.config.context_max_tokens)

    def reload_context_if_changed(self, now_s: Optional[float] = None, *, force: bool = False) -> bool:
        """Periodically hot-reload `context_path` so newly fetched code/bytedcli facts enter Runtime Advisor."""
        path = self._resolved_context_path
        if path is None:
            return False
        current_s = self.clock() if now_s is None else float(now_s)
        interval_s = max(0.0, float(self.config.context_reload_interval_s))
        with self._context_lock:
            if not force and self._last_context_check_s is not None:
                if (current_s - self._last_context_check_s) < interval_s:
                    return False
            self._last_context_check_s = current_s
        try:
            st = path.stat()
            if st.st_size > MAX_CONTEXT_FILE_BYTES:
                with path.open("r", encoding="utf-8", errors="replace") as fh:
                    fresh = fh.read(MAX_CONTEXT_FILE_BYTES)
            else:
                fresh = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return False
        with self._context_lock:
            if fresh == self.context_md:
                return False
            self.context_md = fresh
            self._truncated_context = truncate_to_tokens(fresh, self.config.context_max_tokens)
            self._context_reload_count += 1
            return True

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
        """Build Grill prompt context: hot-reloaded context.md (<=3k tokens) + rolling summary + last 60s."""
        self.reload_context_if_changed(now_s)
        cutoff_ms = int((now_s - self.config.recent_window_s) * 1000)
        while self._recent_turns and self._recent_turns[0].ended_at < cutoff_ms:
            old = self._recent_turns.popleft()
            speaker_tag = "Me" if old.track == "me" else (old.speaker or "Them")
            self._rolling_summary_lines.append(f"[{speaker_tag}] {old.text[:80]}")

        parts: list[str] = []
        with self._context_lock:
            ctx_snapshot = self._truncated_context
        if ctx_snapshot:
            parts.append(f"## 会议上下文包\n{ctx_snapshot}")
        if self._rolling_summary_lines:
            summary_body = "\n".join(self._rolling_summary_lines)
            parts.append(f"## 滚动摘要\n{summary_body}")
        recent_lines = []
        for t in self._recent_turns:
            tag = "Me" if t.track == "me" else (t.speaker or "Them")
            recent_lines.append(f"[{tag}] {t.text}")
        parts.append("## 最近 60 秒逐字稿\n" + ("\n".join(recent_lines) if recent_lines else "(空)"))
        parts.append(
            "## 指令\n默认返回 {\"action\":\"NO_OP\"}。"
            "仅在明确存在事实/技术纠偏(fact_check)、拍板立场建议(stance)、点名替答(mentioned)，"
            "或冲突(conflict)/缺口(gap)/缺Owner(owner)时返回 WHISPER JSON（精炼主结论<=90字，可附 source_quote 与 talking_points）。"
        )
        return "\n\n".join(parts)

    def emit_qa_reply(
        self,
        text: str,
        *,
        source_quote: str = "",
        topic: str = "会中问答",
        talking_points: Sequence[str] = (),
        confidence: float = 1.0,
    ) -> Optional[dict[str, Any]]:
        """Emit an engine/user-triggered `qa_reply` advisor whisper directly to HUD."""
        cleaned = enforce_whisper_length("qa_reply", text)
        if not cleaned:
            return None
        now_s = self.clock()
        points = _normalize_talking_points(talking_points)
        payload: dict[str, Any] = {
            "meeting_id": self.meeting_id,
            "kind": "qa_reply",
            "icon": WHISPER_ICONS["qa_reply"],
            "text": cleaned,
            "source_quote": source_quote.strip(),
            "topic": topic.strip() or "qa_reply",
            "confidence": round(float(confidence), 4),
            "latency_ms": 0.0,
            "bookmarked": False,
            "created_at": int(now_s * 1000),
        }
        if points:
            payload["talking_points"] = list(points)
        if self.on_whisper is not None:
            self.on_whisper(payload)
        return payload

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
        elapsed_so_far = max(0.0, eval_start - (turn.ended_at / 1000.0))
        remaining_s = self.config.max_latency_s - elapsed_so_far
        if remaining_s <= 0:
            return None

        if isinstance(self.backend, CodexAppServerClient):
            decision = self.backend.evaluate(prompt, timeout_s=remaining_s)
        else:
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
        if decision.talking_points:
            payload["talking_points"] = list(decision.talking_points)

        self._whisper_timestamps.append(now_s)
        if norm_topic:
            self._topic_last_emitted[norm_topic] = now_s

        if self.on_whisper is not None:
            self.on_whisper(payload)
        return payload
