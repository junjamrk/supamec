#!/usr/bin/env python3
"""Engine-owned Meego OpenAPI mutation CLI adapter.

Reuses the pinned `vendor/integrations/meego/meego_openapi.py` Client and credential
resolution verbatim without modifying vendored files. Always emits a single
structured JSON object to stdout and exits 0 only on verified mutation receipts.
"""
from __future__ import annotations

import argparse
import http.client
import json
import os
import sys
import urllib.error
from pathlib import Path
from typing import Any, Callable

VENDOR_MEEGO_DIR = Path(__file__).resolve().parents[2] / "vendor" / "integrations" / "meego"
if str(VENDOR_MEEGO_DIR) not in sys.path:
    sys.path.insert(0, str(VENDOR_MEEGO_DIR))

from meego_openapi import (  # noqa: E402
    Client,
    MeegoError,
    credentials,
    local_caller_email,
    target_from_url,
    valid_email,
    validate_user_key,
)


def _resolve_caller_user_key(
    client: Client,
    *,
    workspace: Path,
    user_key: str | None,
    requester_email: str | None,
    allow_local_caller: bool,
) -> str:
    if user_key:
        return validate_user_key(user_key)
    email = ""
    if requester_email:
        email = valid_email(requester_email)
    elif allow_local_caller:
        email = local_caller_email(workspace)
    if not email:
        raise MeegoError("caller_identity_required", "caller")
    body = client.request("user_query", "/open_api/user/query", {"emails": [email]})
    users = body.get("data")
    if isinstance(users, list) and users and isinstance(users[0], dict):
        resolved = users[0].get("user_key")
        if isinstance(resolved, str) and resolved.strip():
            return validate_user_key(resolved)
    raise MeegoError("caller_user_key_not_found", "user_query")


def _authenticate(
    client: Client,
    env: dict[str, str],
    supplied_creds: dict[str, Any] | None = None,
) -> None:
    plugin_id, plugin_secret = credentials(client, env, supplied=supplied_creds)
    token_body = client.request(
        "plugin_token",
        "/open_api/authen/plugin_token",
        {"plugin_id": plugin_id, "plugin_secret": plugin_secret},
    )
    data = token_body.get("data")
    token = data.get("token") if isinstance(data, dict) else None
    if not isinstance(token, str) or not token.strip():
        raise MeegoError("missing_plugin_token", "plugin_token")
    client.token = token.strip()


def _valid_scalar_id(val: Any) -> str:
    # R4-07: Explicitly reject Python booleans BEFORE int check (isinstance(False, int) is True!).
    if isinstance(val, bool):
        return ""
    if isinstance(val, int):
        return str(val)
    if isinstance(val, str) and val.strip():
        return val.strip()
    return ""


def _extract_comment_id(data: Any) -> str:
    direct = _valid_scalar_id(data)
    if direct:
        return direct
    if isinstance(data, dict):
        for key in ("comment_id", "id"):
            candidate = _valid_scalar_id(data.get(key))
            if candidate:
                return candidate
    return ""


def _extract_nonneg_int(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int) and value >= 0:
        return value
    if isinstance(value, str) and value.strip().isdigit():
        return int(value.strip())
    return None


def _extract_state(data: Any, fallback_requested: str = "") -> str:
    if isinstance(data, dict):
        for key in ("state_key", "state", "work_item_status", "current_state"):
            val = data.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
            if isinstance(val, dict):
                nested = val.get("state_key") or val.get("name")
                if isinstance(nested, str) and nested.strip():
                    return nested.strip()
    if isinstance(data, str) and data.strip():
        return data.strip()
    return fallback_requested


def _is_ambiguous_write_error(exc: MeegoError) -> bool:
    tracked_steps = {"comment_create", "comment_delete", "comment_check", "state_change"}
    if exc.step not in tracked_steps:
        return False
    # Definite rejections (business error codes or explicit 4xx other than 408 timeout) are NOT uncertain.
    if exc.reason in {
        "api_business_error",
        "plugin_credentials_rejected",
        "permission_denied",
        "rate_limited",
        "redirect_refused",
    }:
        return False
    if exc.reason == "http_error":
        if exc.status is None:
            return True
        return exc.status == 408 or 500 <= exc.status <= 599
    if exc.reason in {
        "api_transport_error",
        "invalid_api_response",
        "empty_api_data",
        "response_too_large",
    }:
        return True
    return False


def _call_write_request(
    client: Client,
    step: str,
    path: str,
    payload: dict[str, Any] | None,
    *,
    user_key: str,
    method: str,
) -> dict[str, Any]:
    try:
        return client.request(step, path, payload, user_key=user_key, method=method)
    except MeegoError:
        raise
    except (
        TimeoutError,
        urllib.error.URLError,
        http.client.HTTPException,
        OSError,
    ):
        raise MeegoError("api_transport_error", step) from None


def run_mutation(
    args: argparse.Namespace,
    *,
    env: dict[str, str] | None = None,
    supplied_creds: dict[str, Any] | None = None,
    client_factory: Callable[[str], Client] | None = None,
) -> dict[str, Any]:
    effective_env = dict(os.environ if env is None else env)
    target = target_from_url(args.url)
    factory = client_factory or Client
    client = factory(target["host"])
    _authenticate(client, effective_env, supplied_creds)
    caller_key = _resolve_caller_user_key(
        client,
        workspace=Path(args.workspace).resolve(),
        user_key=args.user_key,
        requester_email=args.requester_email,
        allow_local_caller=args.allow_local_caller,
    )
    project_key = str(target["project"])
    work_item_type = str(target["type"])
    work_item_id = str(target["id"])

    if args.command == "comment":
        # R4-25: Validate nonblank separately and send the EXACT untrimmed comment string!
        comment_text = args.comment if isinstance(args.comment, str) else ""
        if not comment_text.strip():
            raise MeegoError("empty_comment", "comment")
        path = f"/open_api/{project_key}/work_item/{work_item_type}/{work_item_id}/comment/create"
        resp = _call_write_request(
            client,
            "comment_create",
            path,
            {"content": comment_text},
            user_key=caller_key,
            method="POST",
        )
        comment_id = _extract_comment_id(resp.get("data"))
        if not comment_id:
            return {
                "ok": False,
                "status": "uncertain",
                "action": "comment",
                "work_item_id": work_item_id,
                "write_attempted": True,
                "uncertain": True,
                "reason": "missing_comment_id_receipt",
                "attempts": client.attempts,
            }
        return {
            "ok": True,
            "status": "ok",
            "action": "comment",
            "work_item_id": work_item_id,
            "comment_id": comment_id,
            "attempts": client.attempts,
        }

    if args.command == "delete-comment":
        comment_id = (args.comment_id or "").strip()
        if not comment_id:
            raise MeegoError("missing_comment_id", "delete_comment")
        path = f"/open_api/{project_key}/work_item/{work_item_type}/{work_item_id}/comment/{comment_id}"
        _call_write_request(
            client,
            "comment_delete",
            path,
            None,
            user_key=caller_key,
            method="DELETE",
        )
        return {
            "ok": True,
            "status": "ok",
            "action": "delete-comment",
            "work_item_id": work_item_id,
            "comment_id": comment_id,
            "deleted": True,
            "attempts": client.attempts,
        }

    if args.command == "check-comment":
        comment_id = (args.comment_id or "").strip()
        if not comment_id:
            raise MeegoError("missing_comment_id", "comment_check")
        page_size = 200
        max_pages = 50
        exists = False
        exhausted = False
        seen_comment_ids: set[str] = set()
        unidentified_seen = False
        observed_total: int | None = None
        for page_num in range(1, max_pages + 1):
            path = (
                f"/open_api/{project_key}/work_item/{work_item_type}/{work_item_id}"
                f"/comments?page_size={page_size}&page_num={page_num}"
            )
            resp = _call_write_request(
                client,
                "comment_check",
                path,
                None,
                user_key=caller_key,
                method="GET",
            )
            data = resp.get("data")
            items: list[Any]
            has_more: bool | None = None
            pagination: dict[str, Any] | None = (
                resp.get("pagination") if isinstance(resp.get("pagination"), dict) else None
            )
            if isinstance(data, list):
                items = data
            elif isinstance(data, dict):
                raw_items = data.get("items")
                if not isinstance(raw_items, list):
                    raw_items = data.get("comments")
                if not isinstance(raw_items, list):
                    raw_items = data.get("list")
                if not isinstance(raw_items, list):
                    raise MeegoError("invalid_api_response", "comment_check")
                items = raw_items
                if isinstance(data.get("has_more"), bool):
                    has_more = data["has_more"]
                if pagination is None and isinstance(data.get("pagination"), dict):
                    pagination = data["pagination"]
            else:
                raise MeegoError("invalid_api_response", "comment_check")

            if has_more is None and pagination and isinstance(pagination.get("has_more"), bool):
                has_more = pagination["has_more"]
            if has_more is None and isinstance(resp.get("has_more"), bool):
                has_more = resp["has_more"]

            total: int | None = None
            if pagination is not None:
                total = _extract_nonneg_int(pagination.get("total"))
            if total is None and isinstance(data, dict):
                total = _extract_nonneg_int(data.get("total"))
            if total is None:
                total = _extract_nonneg_int(resp.get("total"))
            if total is not None:
                observed_total = total if observed_total is None else max(observed_total, total)

            prev_unique_seen = len(seen_comment_ids)
            for entry in items:
                if isinstance(entry, dict):
                    cid = _extract_comment_id(entry)
                    if cid:
                        if cid == comment_id:
                            exists = True
                            break
                        seen_comment_ids.add(cid)
                    else:
                        unidentified_seen = True
                else:
                    unidentified_seen = True
            if exists:
                break

            unique_seen = len(seen_comment_ids)
            made_progress = unique_seen > prev_unique_seen

            # R4-07: Only confirmed full listing with valid distinct comment IDs establishes absence!
            # ID-less rows NEVER count toward `observed_total`, and encountering ANY ID-less row makes
            # absence unprovable unless the target comment is found elsewhere.
            if observed_total is not None:
                if unique_seen < observed_total:
                    if len(items) == 0 or not made_progress or has_more is False:
                        break
                    continue
                if has_more is True:
                    if len(items) == 0 or not made_progress:
                        break
                    continue
                exhausted = True
                break

            if has_more is True:
                if len(items) == 0 or not made_progress:
                    break
                continue
            if has_more is False or (has_more is None and len(items) < page_size):
                exhausted = True
                break
        if not exists and (
            not exhausted
            or unidentified_seen
            or (observed_total is not None and len(seen_comment_ids) < observed_total)
        ):
            return {
                "ok": False,
                "status": "uncertain",
                "action": "check-comment",
                "work_item_id": work_item_id,
                "comment_id": comment_id,
                "uncertain": True,
                "reason": "comment_listing_incomplete",
                "attempts": client.attempts,
            }
        return {
            "ok": True,
            "status": "ok",
            "action": "check-comment",
            "work_item_id": work_item_id,
            "comment_id": comment_id,
            "exists": exists,
            "attempts": client.attempts,
        }

    if args.command == "transition":
        target_state = (args.state or "").strip()
        if not target_state:
            raise MeegoError("missing_target_state", "transition")
        path = f"/open_api/{project_key}/work_item/{work_item_type}/{work_item_id}/node/state_change"
        resp = _call_write_request(
            client,
            "state_change",
            path,
            {"transition_id": target_state, "state_key": target_state},
            user_key=caller_key,
            method="POST",
        )
        confirmed = _extract_state(resp.get("data"))
        if not confirmed:
            return {
                "ok": False,
                "status": "uncertain",
                "action": "transition",
                "work_item_id": work_item_id,
                "write_attempted": True,
                "uncertain": True,
                "reason": "missing_transition_state_receipt",
                "attempts": client.attempts,
            }
        return {
            "ok": True,
            "status": "ok",
            "action": "transition",
            "work_item_id": work_item_id,
            "state": confirmed,
            "attempts": client.attempts,
        }

    raise MeegoError("unsupported_command", "cli")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    def add_common(p: argparse.ArgumentParser) -> None:
        p.add_argument("--url", required=True, help="Meego work item URL")
        p.add_argument("--workspace", default=".", help="Workspace directory")
        p.add_argument("--user-key", default=None, help="Caller Meego user_key")
        p.add_argument("--requester-email", default=None, help="Caller email for user_key lookup")
        p.add_argument("--allow-local-caller", action="store_true", help="Fallback to local caller identity")
        p.add_argument("--credentials-stdin", action="store_true", help="Read plugin credentials JSON from stdin")

    p_comment = sub.add_parser("comment", help="Create a comment on a Meego work item")
    add_common(p_comment)
    p_comment.add_argument("--comment", required=True, help="Comment body text")

    p_delete = sub.add_parser("delete-comment", help="Delete a comment on a Meego work item")
    add_common(p_delete)
    p_delete.add_argument("--comment-id", required=True, help="Comment ID to delete")

    p_check = sub.add_parser("check-comment", help="Check whether a comment still exists on a Meego work item")
    add_common(p_check)
    p_check.add_argument("--comment-id", required=True, help="Comment ID to verify")

    p_trans = sub.add_parser("transition", help="Transition a Meego work item state")
    add_common(p_trans)
    p_trans.add_argument("--state", required=True, help="Target workflow state")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    supplied = None
    if args.credentials_stdin:
        try:
            raw = sys.stdin.read(65537)
            if len(raw) > 65536:
                raise ValueError("input too large")
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("expected json object")
            supplied = parsed
        except (ValueError, UnicodeError):
            print(json.dumps({"ok": False, "reason": "invalid_credentials_input"}))
            return 1
    try:
        result = run_mutation(args, supplied_creds=supplied)
        print(json.dumps(result, ensure_ascii=False))
        return 0 if result.get("ok") else 1
    except MeegoError as exc:
        write_steps = {"comment_create", "comment_delete", "state_change"}
        uncertain = _is_ambiguous_write_error(exc)
        print(
            json.dumps(
                {
                    "ok": False,
                    "status": "uncertain" if uncertain else "error",
                    "reason": exc.reason,
                    "step": exc.step,
                    "http_status": exc.status,
                    "write_attempted": exc.step in write_steps,
                    "uncertain": uncertain,
                }
            )
        )
        return 1
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "status": "error", "reason": "unexpected_error", "error": str(exc)}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
