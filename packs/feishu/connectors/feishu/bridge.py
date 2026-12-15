"""Stdin/stdout JSON bridge for LarkAgentX mark_read and add_reaction."""
from __future__ import annotations
from contextlib import closing
import json
import re
import sys

ALLOWED_COMMANDS = ("mark_read", "add_reaction")
ACCOUNT_RE = re.compile(r"^[a-zA-Z0-9_-]{1,32}$")


def emit(payload: dict) -> int:
    print(json.dumps(payload, ensure_ascii=False), flush=True)
    return 0 if payload.get("ok") else 1


def fail(error: str, message: str, permission_denied: bool = False) -> int:
    body: dict = {"ok": False, "error": error, "message": message}
    if permission_denied:
        body["permissionDenied"] = True
    return emit(body)


def require_text(req: dict, key: str) -> str | None:
    value = req.get(key)
    return value if isinstance(value, str) and value.strip() and "\x00" not in value else None


def main() -> int:
    raw = sys.stdin.readline()
    if not raw.strip():
        return fail("invalid_input", "Expected one JSON line on stdin")
    try:
        req = json.loads(raw)
    except json.JSONDecodeError:
        return fail("invalid_json", "Input must be valid JSON")
    if not isinstance(req, dict):
        return fail("invalid_input", "JSON payload must be an object")
    cmd = req.get("cmd")
    if cmd not in ALLOWED_COMMANDS:
        return fail("invalid_command", "Allowed commands: mark_read, add_reaction")
    allowed = {"cmd", "chatId", "messageId", "account"} | ({"emoji"} if cmd == "add_reaction" else set())
    if set(req) - allowed:
        return fail("invalid_args", "Unexpected fields in request")
    chat_id, message_id = require_text(req, "chatId"), require_text(req, "messageId")
    emoji = require_text(req, "emoji") if cmd == "add_reaction" else None
    account = req.get("account", "default")
    if not chat_id or not message_id or (cmd == "add_reaction" and not emoji):
        return fail("invalid_args", "Missing or empty required field")
    if not isinstance(account, str) or not ACCOUNT_RE.fullmatch(account):
        return fail("invalid_args", "Invalid account identifier")
    try:
        from larkx.auth import LarkAuth
        from larkx.client import LarkClient
    except ImportError as exc:
        return fail("missing_sdk", f"LarkAgentX SDK unavailable: {exc}")
    try:
        with closing(LarkClient(LarkAuth(account))) as client:
            method = getattr(client, cmd, None)
            if not callable(method):
                return fail("unsupported_method", f"SDK client lacks {cmd}")
            method(chat_id, message_id) if cmd == "mark_read" else method(chat_id, message_id, emoji)
    except PermissionError as exc:
        return fail("permission_denied", str(exc), permission_denied=True)
    except Exception as exc:
        return fail("bridge_error", str(exc))
    return emit({"ok": True, "cmd": cmd, "chatId": chat_id, "messageId": message_id})


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        sys.exit(fail("bridge_error", str(exc)))
