"""Long-lived bridge between SupaMec Core and a user-installed LarkAgentX (`larkx`).

SupaMec does not ship LarkAgentX. The user installs it from cv-cat/LarkAgentX and logs in
with `lark auth qr`; this process imports that installation. Protocol: one JSON object per
line. Core sends {"id", "method", "params"}; the bridge answers {"id", "ok", "result"} or
{"id", "ok": false, "error", "message"} and pushes {"event": "message" | "listen_end", ...}
while a listener runs. Reads never mark messages read or add reactions.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import re
import sys
import threading
import time

ACCOUNT_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
NUMERIC_ID_RE = re.compile(r"^[1-9][0-9]*$")
MAX_COUNT = 100
PULL_CHUNK = 50
ME_TTL_SECONDS = 30
TOPIC_GROUP = 3
INSTALL_HINT = "Install LarkAgentX (github.com/cv-cat/LarkAgentX) for this Python and run `lark auth qr`."

_emit_lock = threading.Lock()


class BridgeError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _jsonable(value):
    return None if isinstance(value, (bytes, bytearray)) else str(value)


def emit(payload: dict) -> None:
    line = json.dumps(payload, ensure_ascii=False, default=_jsonable)
    with _emit_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def _id(value) -> str:
    return "" if value is None else str(value)


def _int(value) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _seconds(value) -> int:
    seconds = _int(value)
    return seconds // 1000 if seconds > 10**12 else seconds


def _chat_id(params: dict, key: str = "chatId") -> str:
    value = params.get(key)
    if not isinstance(value, str) or not NUMERIC_ID_RE.fullmatch(value):
        raise BridgeError("invalid_args", f"{key} must be a numeric id")
    return value


def _count(params: dict, key: str, default: int) -> int:
    value = params.get(key, default)
    if not isinstance(value, int) or isinstance(value, bool) or not 1 <= value <= MAX_COUNT:
        raise BridgeError("invalid_args", f"{key} must be an integer between 1 and {MAX_COUNT}")
    return value


def _markdown(params: dict) -> str:
    body = params.get("body")
    text = body.get("markdown") if isinstance(body, dict) else None
    if not isinstance(text, str) or not text.strip():
        raise BridgeError("invalid_args", "body.markdown is required")
    return text


def _mentions(params: dict) -> list:
    options = params.get("options") if isinstance(params.get("options"), dict) else {}
    out = []
    for m in options.get("mentions") or []:
        if isinstance(m, dict) and NUMERIC_ID_RE.fullmatch(str(m.get("userId", ""))):
            out.append({"user_id": str(m["userId"]), "name": str(m.get("name") or m["userId"])})
    return out


class Bridge:
    def __init__(self, account: str):
        self.account = account
        self._sdk = None
        self._client = None
        self._me = None
        self._me_at = 0.0
        self._listen_task = None
        # Requests run on worker threads; session setup and the login probe happen once at a time.
        self._session_lock = threading.RLock()

    # LarkAgentX is imported on first use so a missing install is a per-request error.
    def sdk(self):
        if self._sdk is None:
            try:
                from larkx.auth import AuthExpired, LarkAuth
                from larkx.client import LarkClient
                from larkx.proto import decoders
            except ImportError as exc:
                raise BridgeError("missing_sdk", f"{INSTALL_HINT} ({exc})") from exc
            self._sdk = {"AuthExpired": AuthExpired, "LarkAuth": LarkAuth, "LarkClient": LarkClient, "decoders": decoders}
        return self._sdk

    def client(self):
        with self._session_lock:
            if self._client is None:
                sdk = self.sdk()
                self._client = sdk["LarkClient"](sdk["LarkAuth"](self.account))
            return self._client

    def forget_session(self):
        with self._session_lock:
            self._me, self._me_at = None, 0.0
            client, self._client = self._client, None
        if client is not None:
            client.close()

    # --- reads -----------------------------------------------------------

    def me(self, _params: dict) -> dict:
        with self._session_lock:
            if self._me is not None and time.time() - self._me_at < ME_TTL_SECONDS:
                return self._me
            self._me, self._me_at = self._probe_login(), time.time()
            return self._me

    def _probe_login(self) -> dict:
        auth = self.sdk()["LarkAuth"](self.account)
        result = {"account": self.account, "region": auth.region.name, "userId": None, "hasLogin": False}
        if auth.cookies:
            ok, message = auth.validate()
            if not ok and auth.transient_error:
                raise BridgeError("unavailable", message)
            if ok and not auth.user_id:
                auth.validate(fetch_profile=True)
                auth.save()
            if ok and auth.user_id:
                result.update(userId=str(auth.user_id), hasLogin=True)
        return result

    def chats(self, params: dict) -> list:
        limit = params.get("limit", 100)
        if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 100_000:
            raise BridgeError("invalid_args", "limit must be an integer between 1 and 100000")
        client = self.client()
        decoders = self.sdk()["decoders"]
        ids = client.feed_chats(0, max_pages=max(1, -(-limit // 100)))[:limit]
        out = []
        for i in range(0, len(ids), 20):
            resp = client.api("chats.PullChatsByIdsRequest", {"chatIds": ids[i:i + 20]}) or {}
            for chat_id, info in (resp.get("chats") or {}).items():
                kind = decoders.enum_to_int((info or {}).get("type", 0))
                out.append({"chatId": str(chat_id), "type": 2 if kind == TOPIC_GROUP else kind,
                            "name": str((info or {}).get("name") or "")})
        return out

    def history(self, params: dict) -> list:
        chat_id = _chat_id(params)
        count = _count(params, "count", 1)
        start = params.get("start")
        if start is not None and (not isinstance(start, int) or isinstance(start, bool) or start < 1):
            raise BridgeError("invalid_args", "start must be a positive integer")
        return self._pull(chat_id, start, count)

    def messages(self, params: dict) -> list:
        """Up to MAX_COUNT most recent remote rows. There is no local mirror; callers use these for read-back."""
        limit = params.get("limit", 20)
        if not isinstance(limit, int) or isinstance(limit, bool) or limit < 1:
            raise BridgeError("invalid_args", "limit must be a positive integer")
        return self._pull(_chat_id(params), None, min(limit, MAX_COUNT))

    def _pull(self, chat_id: str, start, count: int) -> list:
        client = self.client()
        if start is None:
            head = _int(client.last_positions([chat_id]).get(chat_id))
            if head <= 0:
                return []
            start = max(1, head - count + 1)
        positions = list(range(start, start + count))
        rows = []
        for i in range(0, len(positions), PULL_CHUNK):
            rows += client.pull_history(chat_id, positions[i:i + PULL_CHUNK])
        return [to_row(m, self.sdk()["decoders"]) for m in rows if str(m.get("chat_id")) == chat_id]

    # --- live push -------------------------------------------------------

    async def listen(self, _params: dict) -> dict:
        if self._listen_task is not None:
            raise BridgeError("busy", "A listener is already running")
        client = await asyncio.to_thread(self.client)

        async def on_message(msg):
            emit({"event": "message", "chatId": _id(msg.get("chat_id")), "messageId": _id(msg.get("msg_id")),
                  "position": _int(msg.get("position"))})

        async def run():
            error = "connection closed"
            try:
                await client.connect_websocket(on_message)
            except asyncio.CancelledError:
                error = None
                raise
            except Exception as exc:
                error = str(exc) or type(exc).__name__
            finally:
                self._listen_task = None
                emit({"event": "listen_end", "error": error})

        self._listen_task = asyncio.create_task(run())
        return {"listening": True}

    async def unlisten(self, _params: dict) -> dict:
        task = self._listen_task
        if task is not None:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
        return {"listening": False}

    # --- writes (Core gates these behind approved outbound policy) -------

    def send(self, params: dict) -> dict:
        return self._send(_chat_id(params), _markdown(params), _mentions(params))

    def reply(self, params: dict) -> dict:
        parent = _chat_id(params, "parentId")
        options = params.get("options") if isinstance(params.get("options"), dict) else {}
        in_thread = options.get("inThread") is True
        return self._send(_chat_id(params), _markdown(params), _mentions(params),
                          root_id=parent if in_thread else None, quote_id=None if in_thread else parent)

    def _send(self, chat_id: str, markdown: str, mentions: list, **target) -> dict:
        message_id = self.client().send(chat_id, markdown=markdown, mentions=mentions, **target)
        if not message_id:
            # LarkAgentX returns None both for refusals and for accepted-but-unparsed replies.
            raise BridgeError("send_unconfirmed", "Feishu did not confirm the message; it may or may not have been sent")
        return {"messageId": str(message_id)}

    def recall(self, params: dict) -> dict:
        self.client().recall(_chat_id(params, "messageId"))
        return {}


# --- row mapping: LarkAgentX message dicts -> SupaMec Feishu rows ----------

def to_row(msg: dict, decoders) -> dict:
    kind = str(msg.get("msg_type_name") or "UNKNOWN")
    data = msg.get("content_data") if isinstance(msg.get("content_data"), dict) else {}
    summary = str(msg.get("content") or "")
    row = {
        "msg_id": _id(msg.get("msg_id")), "chat_id": _id(msg.get("chat_id")), "sender_id": _id(msg.get("from_id")),
        "msg_type_name": kind, "chat_type": _int(msg.get("chat_type")), "root_id": _id(msg.get("root_id")),
        "parent_id": _id(msg.get("parent_id")), "position": _int(msg.get("position")),
        "create_time": _seconds(msg.get("create_time")), "content": summary,
    }
    structured = structured_content(kind, data, summary, decoders)
    if structured is not None:
        row["content_data"] = structured
    return row


def structured_content(kind: str, data: dict, summary: str, decoders):
    if kind == "TEXT":
        return {"text": summary, "mentions": rich_text_mentions(data.get("richText"), decoders)}
    if kind == "POST":
        mentions = rich_text_mentions(data.get("richText"), decoders)
        body = decoders.extract_rich_text(data.get("richText") or {}) if data.get("richText") else ""
        paragraphs = [post_line(line, mentions) for line in body.split("\n") if line.strip()]
        return {"title": str(data.get("title") or ""), "content": paragraphs}
    if kind == "IMAGE":
        v2 = data.get("imageV2") or {}
        image = data.get("image") or {}
        key = v2.get("imageKey") or (image.get("origin") or {}).get("key") or image.get("key") or image.get("imageKey")
        return {"image_key": str(key)} if key else None
    if kind == "FILE":
        return {"file_key": str(data.get("key") or ""), "file_name": str(data.get("name") or "")}
    if kind == "MERGE_FORWARD":
        children = []
        for m in data.get("messages") or []:
            sub_summary, _ = decoders.decode_message_content(decoders.enum_to_int(m.get("type", 0)), m.get("content", b""))
            children.append({"msg_id": _id(m.get("id")), "content": sub_summary})
        return {"messages": children, "count": len(children)}
    if kind == "CARD":
        return data or None
    return None


def rich_text_mentions(rich_text, decoders) -> list:
    """The literal "@name" text LarkAgentX renders for each AT element, with its user id."""
    out = []
    try:
        AtProperty = decoders.P.AtProperty
        for element in ((rich_text or {}).get("elements") or {}).get("dictionary", {}).values():
            if decoders.enum_to_int((element or {}).get("tag", 0)) != 5 or not element.get("property"):
                continue
            at = AtProperty.FromString(element["property"])
            if at.content and NUMERIC_ID_RE.fullmatch(at.userId or ""):
                out.append({"key": at.content, "name": at.content.lstrip("@"), "user_id": at.userId})
    except Exception:
        return out
    return out


def post_line(line: str, mentions: list) -> list:
    nodes, cursor = [], 0
    keys = sorted({m["key"] for m in mentions}, key=len, reverse=True)
    by_key = {m["key"]: m for m in mentions}
    while cursor < len(line):
        hits = [(line.find(k, cursor), k) for k in keys if line.find(k, cursor) >= 0]
        if not hits:
            nodes.append({"tag": "text", "text": line[cursor:]})
            break
        at, key = min(hits, key=lambda h: (h[0], -len(h[1])))
        if at > cursor:
            nodes.append({"tag": "text", "text": line[cursor:at]})
        m = by_key[key]
        nodes.append({"tag": "at", "user_id": m["user_id"], "user_name": m["name"], "text": key})
        cursor = at + len(key)
    return nodes


# --- loop ------------------------------------------------------------------

METHODS = {"me", "chats", "history", "messages", "listen", "unlisten", "send", "reply", "recall"}
ASYNC_METHODS = {"listen", "unlisten"}


async def handle(bridge: Bridge, raw: str) -> None:
    try:
        request = json.loads(raw)
    except json.JSONDecodeError:
        emit({"id": None, "ok": False, "error": "invalid_json", "message": "Each line must be one JSON object"})
        return
    rid = request.get("id") if isinstance(request, dict) else None
    method = request.get("method") if isinstance(request, dict) else None
    params = request.get("params") if isinstance(request, dict) and isinstance(request.get("params"), dict) else {}
    if not isinstance(rid, int) or method not in METHODS:
        emit({"id": rid, "ok": False, "error": "invalid_request", "message": "Expected an integer id and a known method"})
        return
    try:
        if method in ASYNC_METHODS:
            result = await getattr(bridge, method)(params)
        else:
            result = await asyncio.to_thread(getattr(bridge, method), params)
        emit({"id": rid, "ok": True, "result": result})
    except BridgeError as exc:
        emit({"id": rid, "ok": False, "error": exc.code, "message": str(exc)})
    except Exception as exc:
        expired = bridge._sdk is not None and isinstance(exc, bridge._sdk["AuthExpired"])
        if expired:
            bridge.forget_session()
        emit({"id": rid, "ok": False, "error": "logged_out" if expired else "unavailable", "message": str(exc)})


async def serve(account: str) -> None:
    bridge = Bridge(account)
    loop = asyncio.get_running_loop()
    lines: asyncio.Queue = asyncio.Queue()

    def read_stdin():
        for line in sys.stdin:
            loop.call_soon_threadsafe(lines.put_nowait, line)
        loop.call_soon_threadsafe(lines.put_nowait, None)

    threading.Thread(target=read_stdin, daemon=True).start()
    pending = set()
    while (line := await lines.get()) is not None:
        if line.strip():
            task = asyncio.create_task(handle(bridge, line))
            pending.add(task)
            task.add_done_callback(pending.discard)
    await bridge.unlisten({})
    if pending:
        await asyncio.wait(pending, timeout=5)
    bridge.forget_session()


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--account", default="default")
    args = parser.parse_args(argv)
    if not ACCOUNT_RE.fullmatch(args.account):
        emit({"id": None, "ok": False, "error": "invalid_args", "message": "Invalid account identifier"})
        return 2
    asyncio.run(serve(args.account))
    return 0


if __name__ == "__main__":
    sys.exit(main())
