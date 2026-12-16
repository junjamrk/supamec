#!/usr/bin/env python3
"""Fetch Meego context using plugin OpenAPI, without a user OAuth login flow."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from meego_openapi import fetch


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True)
    parser.add_argument("--workspace", type=Path, default=Path.cwd())
    parser.add_argument("--user-key", help="Actual requesting user's Meego user_key")
    parser.add_argument("--requester-email", help="Actual requesting user's email to resolve through OpenAPI")
    parser.add_argument("--allow-local-caller", action="store_true", help="Local debugging only: use the existing bytedcli user's identity when no caller is supplied")
    parser.add_argument("--credentials-stdin", action="store_true", help="Read a plugin_id/plugin_secret JSON object from stdin")
    args = parser.parse_args()
    supplied = None
    if args.credentials_stdin:
        try:
            raw = sys.stdin.read(65537)
            if len(raw) > 65536:
                raise ValueError("input too large")
            supplied = json.loads(raw)
            if not isinstance(supplied, dict):
                raise ValueError("expected object")
        except (ValueError, UnicodeError):
            print(json.dumps({"ok": False, "mode": "plugin_openapi", "authRequired": False,
                              "reason": "invalid_credentials_input", "attempts": []}))
            return 1
    result = fetch(args.url, args.workspace.resolve(), user_key=args.user_key,
                   requester_email=args.requester_email, supplied_credentials=supplied,
                   allow_local_caller=args.allow_local_caller)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
