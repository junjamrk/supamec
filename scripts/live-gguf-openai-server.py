#!/usr/bin/env python3
"""
Real OpenAI-compatible HTTP server backed by local GGUF weights via llama-cpp-python (Metal GPU).
Exposes:
  - GET  /health
  - GET  /v1/models  (and /models)
  - GET  /stats
  - POST /v1/chat/completions  (and /chat/completions)
Supports non-streaming JSON, SSE stream=true, response_format JSON schema grammar,
and OpenAI tool-calling via Qwen2.5 native <tools>/<tool_call> protocol.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

DEFAULT_RUNTIME_DIR = "/tmp/supamec-rsi-runtime"
DEFAULT_MODEL_PATH = "/tmp/supamec-rsi-qwen-3b.gguf"
DEFAULT_MODEL_ID = "qwen2.5-3b-instruct"

TOOL_CALL_TAG_RE = re.compile(r"<tool_call>\s*([\s\S]*?)\s*</tool_call>", re.MULTILINE)


def configure_runtime_path(runtime_dir: str) -> None:
    if runtime_dir and os.path.isdir(runtime_dir) and runtime_dir not in sys.path:
        sys.path.insert(0, runtime_dir)


def flatten_content(raw: Any) -> str:
    if raw is None:
        return ""
    if isinstance(raw, str):
        return raw
    if isinstance(raw, list):
        parts: list[str] = []
        for item in raw:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                text = item.get("text") or item.get("input_text") or item.get("output_text") or ""
                if isinstance(text, str) and text:
                    parts.append(text)
        return "\n".join(parts)
    return json.dumps(raw, ensure_ascii=False)


def compact_tool_schema_for_prompt(tool: dict[str, Any], compact: bool) -> dict[str, Any]:
    if not compact or not isinstance(tool, dict):
        return tool
    fn = tool.get("function") if isinstance(tool.get("function"), dict) else tool
    if not isinstance(fn, dict):
        return tool
    name = str(fn.get("name") or "")
    desc = str(fn.get("description") or "").strip()
    if len(desc) > 110:
        desc = desc[:107].rstrip() + "..."
    params = fn.get("parameters") if isinstance(fn.get("parameters"), dict) else {"type": "object"}
    raw_props = params.get("properties") if isinstance(params.get("properties"), dict) else {}
    props: dict[str, Any] = {}
    for k, v in raw_props.items():
        if isinstance(v, dict):
            entry: dict[str, Any] = {"type": v.get("type", "string")}
            if "items" in v and isinstance(v["items"], dict):
                entry["items"] = {"type": v["items"].get("type", "string")}
            if "enum" in v:
                entry["enum"] = v["enum"]
            pdesc = str(v.get("description") or "").strip()
            if pdesc and len(pdesc) <= 60:
                entry["description"] = pdesc
            props[k] = entry
        else:
            props[k] = {"type": "string"}
    compact_params: dict[str, Any] = {"type": "object", "properties": props}
    if isinstance(params.get("required"), list) and params["required"]:
        compact_params["required"] = params["required"]
    return {"type": "function", "function": {"name": name, "description": desc, "parameters": compact_params}}


def build_qwen_tools_system_block(tools: list[dict[str, Any]], tool_choice: Any) -> str:
    use_compact = len(tools) > 12
    tool_lines = [json.dumps(compact_tool_schema_for_prompt(t, use_compact), ensure_ascii=False) for t in tools]
    joined = "\n".join(tool_lines)
    force_hint = ""
    if isinstance(tool_choice, dict):
        fn = tool_choice.get("function")
        if isinstance(fn, dict) and isinstance(fn.get("name"), str):
            force_hint = f"\nYou MUST call the function `{fn['name']}`."
    elif tool_choice == "required":
        force_hint = "\nYou MUST call at least one provided function using <tool_call>...</tool_call>."
    return (
        "\n\n# Tools\n\n"
        "You may call functions to assist with the user query. Call AT MOST ONE function per turn and wait for its <tool_response> before calling the next function.\n"
        "You are provided with function signatures within <tools></tools> XML tags:\n"
        "<tools>\n"
        f"{joined}\n"
        "</tools>\n\n"
        "To call a function, return a json object with function name and arguments "
        "within <tool_call></tool_call> XML tags:\n"
        "<tool_call>\n"
        '{"name": "<function-name>", "arguments": <args-json-object>}\n'
        "</tool_call>"
        f"{force_hint}"
    )


def normalize_messages_for_qwen(
    raw_messages: list[dict[str, Any]],
    tools: list[dict[str, Any]],
    tool_choice: Any,
) -> list[dict[str, str]]:
    normalized: list[dict[str, str]] = []
    has_tools = len(tools) > 0 and tool_choice != "none"
    tools_block = build_qwen_tools_system_block(tools, tool_choice) if has_tools else ""
    injected_system = False

    for msg in raw_messages:
        role = str(msg.get("role") or "user")
        content = flatten_content(msg.get("content"))

        if role == "system":
            if has_tools and not injected_system:
                content = f"{content}{tools_block}"
                injected_system = True
            normalized.append({"role": "system", "content": content})
        elif role == "assistant":
            tc_list = msg.get("tool_calls")
            if isinstance(tc_list, list) and len(tc_list) > 0:
                rendered_calls: list[str] = []
                for tc in tc_list:
                    if not isinstance(tc, dict):
                        continue
                    fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                    name = str(fn.get("name") or "")
                    raw_args = fn.get("arguments", "{}")
                    if isinstance(raw_args, str):
                        try:
                            parsed_args = json.loads(raw_args) if raw_args.strip() else {}
                        except Exception:
                            parsed_args = {}
                    elif isinstance(raw_args, dict):
                        parsed_args = raw_args
                    else:
                        parsed_args = {}
                    if name:
                        payload = json.dumps({"name": name, "arguments": parsed_args}, ensure_ascii=False)
                        rendered_calls.append(f"<tool_call>\n{payload}\n</tool_call>")
                clean_assistant_text = TOOL_CALL_TAG_RE.sub("", content).strip()
                combined = "\n".join([p for p in [clean_assistant_text, *rendered_calls] if p])
                normalized.append({"role": "assistant", "content": combined})
            else:
                normalized.append({"role": "assistant", "content": content})
        elif role == "tool":
            tool_call_id = str(msg.get("tool_call_id") or "")
            header = f"id={tool_call_id}\n" if tool_call_id else ""
            wrapped = f"<tool_response>\n{header}{content}\n</tool_response>"
            if normalized and normalized[-1]["role"] == "user" and "<tool_response>" in normalized[-1]["content"]:
                normalized[-1]["content"] = f"{normalized[-1]['content']}\n{wrapped}"
            else:
                normalized.append({"role": "user", "content": wrapped})
        else:
            normalized.append({"role": "user", "content": content})

    if has_tools and not injected_system:
        normalized.insert(0, {"role": "system", "content": f"You are a helpful assistant.{tools_block}"})

    return normalized


def try_parse_json_object(raw: str) -> dict[str, Any] | None:
    cleaned = raw.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    try:
        parsed = json.loads(cleaned, strict=False)
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        pass
    first = cleaned.find("{")
    last = cleaned.rfind("}")
    if first != -1 and last > first:
        try:
            parsed = json.loads(cleaned[first : last + 1], strict=False)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            return None
    return None


def parse_tool_calls_from_output(
    raw_text: str,
    tools: list[dict[str, Any]],
) -> tuple[str, list[dict[str, Any]]]:
    if not tools or not raw_text:
        return raw_text, []

    valid_names: set[str] = set()
    for t in tools:
        fn = t.get("function") if isinstance(t, dict) else None
        if isinstance(fn, dict) and isinstance(fn.get("name"), str):
            valid_names.add(fn["name"])

    parsed_calls: list[dict[str, Any]] = []
    matches = list(TOOL_CALL_TAG_RE.finditer(raw_text))
    if matches:
        for idx, match in enumerate(matches):
            obj = try_parse_json_object(match.group(1))
            if not obj:
                continue
            name = obj.get("name") or obj.get("tool") or obj.get("function")
            if isinstance(name, str) and (not valid_names or name in valid_names):
                args_val = obj.get("arguments", obj.get("parameters", obj.get("args", {})))
                if isinstance(args_val, str):
                    args_str = args_val
                else:
                    args_str = json.dumps(args_val if args_val is not None else {}, ensure_ascii=False)
                parsed_calls.append(
                    {
                        "id": f"call_{uuid.uuid4().hex[:12]}_{idx}",
                        "type": "function",
                        "function": {"name": name, "arguments": args_str},
                    }
                )
        if parsed_calls:
            stripped = TOOL_CALL_TAG_RE.sub("", raw_text).strip()
            return stripped, parsed_calls[:1]

    unclosed_idx = raw_text.find("<tool_call>")
    if unclosed_idx != -1:
        obj = try_parse_json_object(raw_text[unclosed_idx + len("<tool_call>") :])
        if obj:
            name = obj.get("name") or obj.get("tool") or obj.get("function")
            if isinstance(name, str) and (not valid_names or name in valid_names):
                args_val = obj.get("arguments", obj.get("parameters", obj.get("args", {})))
                args_str = (
                    args_val
                    if isinstance(args_val, str)
                    else json.dumps(args_val if args_val is not None else {}, ensure_ascii=False)
                )
                parsed_calls.append(
                    {
                        "id": f"call_{uuid.uuid4().hex[:12]}_0",
                        "type": "function",
                        "function": {"name": name, "arguments": args_str},
                    }
                )
                return raw_text[:unclosed_idx].strip(), parsed_calls

    stripped_whole = raw_text.strip()
    if (stripped_whole.startswith("{") and stripped_whole.endswith("}")) or stripped_whole.startswith("```"):
        obj = try_parse_json_object(stripped_whole)
        if obj:
            name = obj.get("name") or obj.get("tool") or obj.get("function")
            if isinstance(name, str) and name in valid_names and ("arguments" in obj or "parameters" in obj or "args" in obj):
                args_val = obj.get("arguments", obj.get("parameters", obj.get("args", {})))
                args_str = args_val if isinstance(args_val, str) else json.dumps(args_val or {}, ensure_ascii=False)
                parsed_calls.append(
                    {
                        "id": f"call_{uuid.uuid4().hex[:12]}_0",
                        "type": "function",
                        "function": {"name": name, "arguments": args_str},
                    }
                )
                return "", parsed_calls

    return raw_text, []


def sanitize_schema_for_gbnf(node: Any) -> Any:
    """
    Strip high-cardinality repetition bounds (e.g. Zod .max(280), .max(50)) before compiling
    to llama.cpp GBNF so json_schema_to_grammar emits iterative char+ / item* rules rather
    than hundreds of deeply nested optional rules that overflow macOS worker pthread stacks.
    """
    if isinstance(node, list):
        return [sanitize_schema_for_gbnf(item) for item in node]
    if not isinstance(node, dict):
        return node
    cleaned: dict[str, Any] = {}
    for k, v in node.items():
        if k == "maxLength" and isinstance(v, (int, float)) and v > 24:
            continue
        if k == "minLength" and isinstance(v, (int, float)) and v > 4:
            cleaned[k] = 1
            continue
        if k == "maxItems" and isinstance(v, (int, float)) and v > 8:
            continue
        if k == "minItems" and isinstance(v, (int, float)) and v > 4:
            continue
        cleaned[k] = sanitize_schema_for_gbnf(v)
    return cleaned


class GgufOpenAiEngine:
    def __init__(self, model_path: str, model_id: str, n_ctx: int = 4096) -> None:
        import llama_cpp as _llama_cpp_mod
        from llama_cpp import Llama, LlamaGrammar

        self._llama_cpp_lib = getattr(_llama_cpp_mod, "llama_cpp", None)
        self.LlamaGrammar = LlamaGrammar
        self.model_path = os.path.abspath(model_path)
        self.model_id = model_id
        self.n_ctx = n_ctx
        self.lock = threading.Lock()
        self.stats_lock = threading.Lock()
        self.started_at = time.time()
        self.llm = Llama(
            model_path=self.model_path,
            n_ctx=n_ctx,
            n_batch=1024,
            n_threads=max(4, min(8, os.cpu_count() or 4)),
            n_gpu_layers=-1,
            seed=42,
            verbose=False,
        )
        self.inference_count = 0
        self.stream_count = 0
        self.aborted_stream_count = 0
        self.tool_call_count = 0
        self.grammar_count = 0
        self.prompt_tokens = 0
        self.completion_tokens = 0
        self.total_tokens = 0
        self.recent_calls: list[dict[str, Any]] = []
        self.recent_errors: list[str] = []

    def reset_kv_cache(self) -> None:
        try:
            self.llm.reset()
            if self._llama_cpp_lib is not None and getattr(self.llm, "_ctx", None) is not None:
                mem = self._llama_cpp_lib.llama_get_memory(self.llm._ctx.ctx)
                if mem is not None:
                    self._llama_cpp_lib.llama_memory_clear(mem, True)
        except Exception:
            pass

    def count_tokens(self, text: str) -> int:
        if not text:
            return 0
        try:
            with self.lock:
                return len(self.llm.tokenize(text.encode("utf-8"), add_bos=False))
        except Exception:
            return max(1, len(text) // 4)

    def record_stats(
        self,
        *,
        stream: bool,
        used_grammar: bool,
        tool_calls_emitted: int,
        prompt_toks: int,
        completion_toks: int,
        latency_ms: int,
        aborted: bool = False,
    ) -> None:
        with self.stats_lock:
            self.inference_count += 1
            if stream:
                self.stream_count += 1
            if aborted:
                self.aborted_stream_count += 1
            if used_grammar:
                self.grammar_count += 1
            if tool_calls_emitted > 0:
                self.tool_call_count += tool_calls_emitted
            self.prompt_tokens += prompt_toks
            self.completion_tokens += completion_toks
            self.total_tokens += prompt_toks + completion_toks
            self.recent_calls.append(
                {
                    "index": self.inference_count,
                    "stream": stream,
                    "aborted": aborted,
                    "used_grammar": used_grammar,
                    "tool_calls": tool_calls_emitted,
                    "prompt_tokens": prompt_toks,
                    "completion_tokens": completion_toks,
                    "total_tokens": prompt_toks + completion_toks,
                    "latency_ms": latency_ms,
                }
            )
            if len(self.recent_calls) > 120:
                self.recent_calls = self.recent_calls[-120:]

    def snapshot_stats(self) -> dict[str, Any]:
        with self.stats_lock:
            return {
                "ok": True,
                "pid": os.getpid(),
                "model_id": self.model_id,
                "model_path": self.model_path,
                "n_ctx": self.n_ctx,
                "n_gpu_layers": -1,
                "uptime_sec": round(time.time() - self.started_at, 2),
                "inference_count": self.inference_count,
                "stream_count": self.stream_count,
                "aborted_stream_count": self.aborted_stream_count,
                "tool_call_count": self.tool_call_count,
                "grammar_count": self.grammar_count,
                "prompt_tokens": self.prompt_tokens,
                "completion_tokens": self.completion_tokens,
                "total_tokens": self.total_tokens,
                "recent_calls": list(self.recent_calls),
                "recent_errors": list(self.recent_errors),
            }

    def build_tool_choice_grammar(self, tools: list[dict[str, Any]], tool_choice: Any) -> tuple[Any, bool]:
        if not isinstance(tool_choice, dict) or not tools:
            return None, False
        fn_spec = tool_choice.get("function")
        target_name = fn_spec.get("name") if isinstance(fn_spec, dict) else None
        if not isinstance(target_name, str) or not target_name:
            return None, False
        matched_params: dict[str, Any] = {"type": "object"}
        for t in tools:
            fn = t.get("function") if isinstance(t, dict) else None
            if isinstance(fn, dict) and fn.get("name") == target_name:
                if isinstance(fn.get("parameters"), dict):
                    matched_params = fn["parameters"]
                break
        wrapper_schema = sanitize_schema_for_gbnf(
            {
                "type": "object",
                "properties": {
                    "name": {"type": "string", "enum": [target_name]},
                    "arguments": matched_params,
                },
                "required": ["name", "arguments"],
                "additionalProperties": False,
            }
        )
        try:
            grammar = self.LlamaGrammar.from_json_schema(json.dumps(wrapper_schema), verbose=False)
            return grammar, True
        except Exception:
            return None, False

    def build_grammar(self, response_format: Any, messages: list[dict[str, str]]) -> tuple[Any, bool]:
        if not isinstance(response_format, dict):
            return None, False
        rf_type = response_format.get("type")
        if rf_type == "json_schema":
            js = response_format.get("json_schema")
            schema = js.get("schema") if isinstance(js, dict) else None
            if isinstance(schema, dict):
                safe_schema = sanitize_schema_for_gbnf(schema)
                try:
                    grammar = self.LlamaGrammar.from_json_schema(json.dumps(safe_schema), verbose=False)
                    return grammar, True
                except Exception:
                    hint = f"\n\nReturn ONLY valid JSON matching schema: {json.dumps(schema)}"
                    if messages and messages[0]["role"] == "system":
                        messages[0]["content"] += hint
                    else:
                        messages.insert(0, {"role": "system", "content": hint.strip()})
                    try:
                        grammar = self.LlamaGrammar.from_json_schema('{"type":"object"}', verbose=False)
                        return grammar, True
                    except Exception:
                        return None, False
        elif rf_type == "json_object":
            try:
                grammar = self.LlamaGrammar.from_json_schema('{"type":"object"}', verbose=False)
                return grammar, True
            except Exception:
                return None, False
        return None, False


def make_handler(engine: GgufOpenAiEngine):
    class OpenAiHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            if os.environ.get("LIVE_GGUF_VERBOSE") == "1":
                super().log_message(fmt, *args)

        def send_json(self, code: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            try:
                self.send_response(code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            if path == "/health":
                self.send_json(
                    200,
                    {
                        "ok": True,
                        "pid": os.getpid(),
                        "model": engine.model_id,
                        "model_path": engine.model_path,
                        "n_ctx": engine.n_ctx,
                        "n_gpu_layers": -1,
                    },
                )
                return
            if path in ("/v1/models", "/models"):
                self.send_json(
                    200,
                    {
                        "object": "list",
                        "data": [
                            {
                                "id": engine.model_id,
                                "object": "model",
                                "created": int(engine.started_at),
                                "owned_by": "local-metal-gguf",
                            }
                        ],
                    },
                )
                return
            if path in ("/stats", "/v1/stats"):
                self.send_json(200, engine.snapshot_stats())
                return
            self.send_json(404, {"error": {"message": f"Unknown path {path}", "type": "not_found"}})

        def do_POST(self) -> None:
            path = self.path.split("?", 1)[0]
            if path not in ("/v1/chat/completions", "/chat/completions"):
                self.send_json(404, {"error": {"message": f"Unknown path {path}", "type": "not_found"}})
                return

            length = int(self.headers.get("Content-Length") or "0")
            raw_body = self.rfile.read(length) if length > 0 else b"{}"
            try:
                req = json.loads(raw_body.decode("utf-8"))
            except Exception as err:
                self.send_json(400, {"error": {"message": f"Invalid JSON: {err}", "type": "invalid_request_error"}})
                return

            raw_messages = req.get("messages")
            if not isinstance(raw_messages, list) or len(raw_messages) == 0:
                self.send_json(400, {"error": {"message": "messages must be a non-empty array"}})
                return

            tools = req.get("tools") if isinstance(req.get("tools"), list) else []
            tool_choice = req.get("tool_choice")
            messages = normalize_messages_for_qwen(raw_messages, tools, tool_choice)
            requested_model = str(req.get("model") or engine.model_id)
            temperature = float(req.get("temperature", 0.0) or 0.0)
            seed = int(req.get("seed", 42) if req.get("seed") is not None else 42)
            max_tokens = min(int(req.get("max_tokens") or req.get("max_completion_tokens") or 1024), 2048)
            stream = bool(req.get("stream", False))
            response_format = req.get("response_format")

            grammar, used_grammar = engine.build_grammar(response_format, messages)
            if grammar is None and isinstance(tool_choice, dict):
                grammar, used_grammar = engine.build_tool_choice_grammar(tools, tool_choice)
            prompt_concat = "\n".join(f"<|im_start|>{m['role']}\n{m['content']}<|im_end|>" for m in messages)
            est_prompt_toks = engine.count_tokens(prompt_concat) + 32
            available_gen = engine.n_ctx - est_prompt_toks - 32
            if available_gen < 64:
                err_msg = f"Prompt tokens ({est_prompt_toks}) exceed engine n_ctx ({engine.n_ctx})"
                with engine.stats_lock:
                    engine.recent_errors.append(err_msg)
                print(f"[live-gguf-error] {err_msg}", file=sys.stderr, flush=True)
                self.send_json(400, {"error": {"message": err_msg, "type": "context_length_exceeded"}})
                return
            max_tokens = max(64, min(max_tokens, available_gen))
            completion_id = f"chatcmpl-{uuid.uuid4().hex[:16]}"
            created_ts = int(time.time())

            if not stream:
                started = time.monotonic()
                try:
                    with engine.lock:
                        engine.reset_kv_cache()
                        kwargs: dict[str, Any] = {
                            "messages": messages,
                            "temperature": temperature,
                            "seed": seed,
                            "max_tokens": max_tokens,
                            "stream": False,
                        }
                        if grammar is not None:
                            kwargs["grammar"] = grammar
                        elif len(tools) > 0 and tool_choice != "none":
                            kwargs["stop"] = ["</tool_call>"]
                        result = engine.llm.create_chat_completion(**kwargs)
                except Exception as err:
                    err_msg = f"GGUF inference error: {err}"
                    with engine.stats_lock:
                        engine.recent_errors.append(err_msg)
                    print(f"[live-gguf-error] {err_msg}", file=sys.stderr, flush=True)
                    self.send_json(500, {"error": {"message": err_msg}})
                    return

                latency_ms = round((time.monotonic() - started) * 1000)
                choice0 = (result.get("choices") or [{}])[0]
                msg0 = choice0.get("message") or {}
                raw_content = str(msg0.get("content") or "")
                usage = result.get("usage") or {}
                prompt_toks = int(usage.get("prompt_tokens") or 0)
                completion_toks = int(usage.get("completion_tokens") or 0)
                total_toks = int(usage.get("total_tokens") or (prompt_toks + completion_toks))

                cleaned_text, tool_calls = parse_tool_calls_from_output(raw_content, tools)
                engine.record_stats(
                    stream=False,
                    used_grammar=used_grammar,
                    tool_calls_emitted=len(tool_calls),
                    prompt_toks=prompt_toks,
                    completion_toks=completion_toks,
                    latency_ms=latency_ms,
                )

                if tool_calls:
                    message_out: dict[str, Any] = {
                        "role": "assistant",
                        "content": cleaned_text if cleaned_text else None,
                        "tool_calls": tool_calls,
                    }
                    finish_reason = "tool_calls"
                else:
                    message_out = {
                        "role": "assistant",
                        "content": raw_content,
                    }
                    finish_reason = str(choice0.get("finish_reason") or "stop")

                self.send_json(
                    200,
                    {
                        "id": completion_id,
                        "object": "chat.completion",
                        "created": created_ts,
                        "model": requested_model,
                        "choices": [
                            {
                                "index": 0,
                                "message": message_out,
                                "finish_reason": finish_reason,
                            }
                        ],
                        "usage": {
                            "prompt_tokens": prompt_toks,
                            "completion_tokens": completion_toks,
                            "total_tokens": total_toks,
                        },
                    },
                )
                return

            # SSE streaming mode
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()

            def write_sse(obj: Any) -> bool:
                data_str = obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False)
                frame = f"data: {data_str}\n\n".encode("utf-8")
                try:
                    self.wfile.write(frame)
                    self.wfile.flush()
                    return True
                except (BrokenPipeError, ConnectionResetError, OSError):
                    return False

            prompt_concat = "\n".join(f"{m['role']}: {m['content']}" for m in messages)
            prompt_toks = engine.count_tokens(prompt_concat)
            started = time.monotonic()
            generated_parts: list[str] = []
            aborted = False
            buffer_for_tools = len(tools) > 0 and tool_choice != "none"
            pending_buf = ""
            in_tool_tag = False
            emitted_any_text = False
            emitted_char_len = 0

            try:
                with engine.lock:
                    kwargs = {
                        "messages": messages,
                        "temperature": temperature,
                        "seed": seed,
                        "max_tokens": max_tokens,
                        "stream": True,
                    }
                    if grammar is not None:
                        kwargs["grammar"] = grammar
                    elif buffer_for_tools:
                        kwargs["stop"] = ["</tool_call>"]
                    engine.reset_kv_cache()
                    iterator = engine.llm.create_chat_completion(**kwargs)
                    try:
                        for chunk in iterator:
                            choices = chunk.get("choices") or []
                            if not choices:
                                continue
                            delta = choices[0].get("delta") or {}
                            piece = delta.get("content")
                            if not isinstance(piece, str) or not piece:
                                continue
                            generated_parts.append(piece)

                            if not buffer_for_tools:
                                emitted_any_text = True
                                emitted_char_len += len(piece)
                                ok = write_sse(
                                    {
                                        "id": completion_id,
                                        "object": "chat.completion.chunk",
                                        "created": created_ts,
                                        "model": requested_model,
                                        "choices": [{"index": 0, "delta": {"content": piece}, "finish_reason": None}],
                                    }
                                )
                                if not ok:
                                    aborted = True
                                    break
                                continue

                            if in_tool_tag:
                                continue

                            pending_buf += piece
                            trimmed_start = pending_buf.lstrip()
                            if not emitted_any_text and (trimmed_start.startswith("{") or trimmed_start.startswith("```")):
                                # Might be a raw JSON tool call without <tool_call> tags; hold until end of turn.
                                continue

                            lt_idx = pending_buf.find("<")
                            if lt_idx == -1:
                                if pending_buf:
                                    emitted_any_text = True
                                    emitted_char_len += len(pending_buf)
                                    ok = write_sse(
                                        {
                                            "id": completion_id,
                                            "object": "chat.completion.chunk",
                                            "created": created_ts,
                                            "model": requested_model,
                                            "choices": [{"index": 0, "delta": {"content": pending_buf}, "finish_reason": None}],
                                        }
                                    )
                                    pending_buf = ""
                                    if not ok:
                                        aborted = True
                                        break
                            else:
                                if lt_idx > 0:
                                    safe_head = pending_buf[:lt_idx]
                                    emitted_any_text = True
                                    emitted_char_len += len(safe_head)
                                    ok = write_sse(
                                        {
                                            "id": completion_id,
                                            "object": "chat.completion.chunk",
                                            "created": created_ts,
                                            "model": requested_model,
                                            "choices": [{"index": 0, "delta": {"content": safe_head}, "finish_reason": None}],
                                        }
                                    )
                                    pending_buf = pending_buf[lt_idx:]
                                    if not ok:
                                        aborted = True
                                        break
                                tag_probe = pending_buf[:12]
                                if tag_probe.startswith("<tool_call"):
                                    in_tool_tag = True
                                    pending_buf = ""
                                elif not "<tool_call".startswith(tag_probe):
                                    # Not a <tool_call> tag; flush the '<' and continue scanning
                                    emitted_any_text = True
                                    emitted_char_len += 1
                                    ok = write_sse(
                                        {
                                            "id": completion_id,
                                            "object": "chat.completion.chunk",
                                            "created": created_ts,
                                            "model": requested_model,
                                            "choices": [{"index": 0, "delta": {"content": pending_buf[0]}, "finish_reason": None}],
                                        }
                                    )
                                    pending_buf = pending_buf[1:]
                                    if not ok:
                                        aborted = True
                                        break
                    finally:
                        close_fn = getattr(iterator, "close", None)
                        if callable(close_fn):
                            try:
                                close_fn()
                            except Exception:
                                pass
                        if aborted:
                            engine.reset_kv_cache()
            except (BrokenPipeError, ConnectionResetError, OSError):
                aborted = True
            except Exception as err:
                err_msg = f"GGUF stream error: {err}"
                with engine.stats_lock:
                    engine.recent_errors.append(err_msg)
                print(f"[live-gguf-error] {err_msg}", file=sys.stderr, flush=True)
                write_sse({"type": "error", "error": {"message": str(err)}})
                return

            full_generated = "".join(generated_parts)
            completion_toks = engine.count_tokens(full_generated)
            latency_ms = round((time.monotonic() - started) * 1000)

            if aborted:
                engine.record_stats(
                    stream=True,
                    used_grammar=used_grammar,
                    tool_calls_emitted=0,
                    prompt_toks=prompt_toks,
                    completion_toks=completion_toks,
                    latency_ms=latency_ms,
                    aborted=True,
                )
                return

            cleaned_text, tool_calls = parse_tool_calls_from_output(full_generated, tools)
            engine.record_stats(
                stream=True,
                used_grammar=used_grammar,
                tool_calls_emitted=len(tool_calls),
                prompt_toks=prompt_toks,
                completion_toks=completion_toks,
                latency_ms=latency_ms,
                aborted=False,
            )

            if tool_calls:
                if not emitted_any_text and cleaned_text:
                    write_sse(
                        {
                            "id": completion_id,
                            "object": "chat.completion.chunk",
                            "created": created_ts,
                            "model": requested_model,
                            "choices": [{"index": 0, "delta": {"content": cleaned_text}, "finish_reason": None}],
                        }
                    )
                delta_tcs = [
                    {
                        "index": idx,
                        "id": tc["id"],
                        "type": "function",
                        "function": tc["function"],
                    }
                    for idx, tc in enumerate(tool_calls)
                ]
                write_sse(
                    {
                        "id": completion_id,
                        "object": "chat.completion.chunk",
                        "created": created_ts,
                        "model": requested_model,
                        "choices": [
                            {
                                "index": 0,
                                "delta": {"tool_calls": delta_tcs},
                                "finish_reason": "tool_calls",
                            }
                        ],
                    }
                )
            else:
                unflushed = full_generated[emitted_char_len:] if buffer_for_tools else ""
                if unflushed:
                    write_sse(
                        {
                            "id": completion_id,
                            "object": "chat.completion.chunk",
                            "created": created_ts,
                            "model": requested_model,
                            "choices": [{"index": 0, "delta": {"content": unflushed}, "finish_reason": None}],
                        }
                    )
                write_sse(
                    {
                        "id": completion_id,
                        "object": "chat.completion.chunk",
                        "created": created_ts,
                        "model": requested_model,
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    }
                )

            write_sse(
                {
                    "id": completion_id,
                    "object": "chat.completion.chunk",
                    "created": created_ts,
                    "model": requested_model,
                    "choices": [],
                    "usage": {
                        "prompt_tokens": prompt_toks,
                        "completion_tokens": completion_toks,
                        "total_tokens": prompt_toks + completion_toks,
                    },
                }
            )
            write_sse("[DONE]")

    return OpenAiHandler


def main() -> None:
    parser = argparse.ArgumentParser(description="Local Metal GGUF OpenAI HTTP Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--model", default=DEFAULT_MODEL_PATH)
    parser.add_argument("--model-id", default=DEFAULT_MODEL_ID)
    parser.add_argument("--runtime-dir", default=DEFAULT_RUNTIME_DIR)
    parser.add_argument("--n-ctx", type=int, default=16384)
    args = parser.parse_args()

    configure_runtime_path(args.runtime_dir)
    if not os.path.isfile(args.model):
        raise SystemExit(f"GGUF model file not found: {args.model}")

    try:
        threading.stack_size(16 * 1024 * 1024)
    except (ValueError, RuntimeError):
        pass

    engine = GgufOpenAiEngine(model_path=args.model, model_id=args.model_id, n_ctx=args.n_ctx)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(engine))
    server.daemon_threads = True
    bound_host, bound_port = server.server_address[:2]
    ready_payload = {
        "status": "listening",
        "pid": os.getpid(),
        "host": bound_host,
        "port": bound_port,
        "baseUrl": f"http://{bound_host}:{bound_port}/v1",
        "model": engine.model_id,
        "modelPath": engine.model_path,
    }
    print(json.dumps(ready_payload), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
