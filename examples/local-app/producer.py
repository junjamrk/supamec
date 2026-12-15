"""Independent SupaMec producer. The input file is a durable, immutable outbox entry."""
import argparse
import http.client
import json
import os
import re
import sys
import time
from pathlib import Path

PROTOCOL = "supamec.events.v1"
RECEIPT_KEYS = {"protocol", "persisted", "eventId", "version", "digest", "status", "evidenceId"}


def send(port, app, token, action, signal, attempts=4):
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,39}", app) or not 1 <= port <= 65535:
        raise ValueError("invalid local destination")
    if not re.fullmatch(r"[0-9a-f]{64}", token):
        raise ValueError("set SUPAMEC_PRODUCER_TOKEN to the producer grant")
    if action == "publish":
        payload = {"protocol": PROTOCOL, "signal": signal}
    elif action == "receipt":
        payload = {"protocol": PROTOCOL, "subject": signal["subject"], "revision": signal["revision"]}
    else:
        raise ValueError("unknown action")
    # Serialize once. Never regenerate a revision or timestamp after an ambiguous response.
    body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
    headers = {"Content-Type": "application/json", "X-Mec-Producer": token}
    for attempt in range(attempts):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            conn.request("POST", f"/api/app-events/{app}/{action}", body, headers)
            response = conn.getresponse()
            data = response.read(4096)
            if response.status == 200:
                result = json.loads(data)
                if (not isinstance(result, dict) or set(result) != RECEIPT_KEYS
                        or result["protocol"] != PROTOCOL or result["persisted"] is not True or not result["eventId"]):
                    raise ValueError("invalid persistence receipt")
                return result
            if response.status < 500 and response.status not in (408, 429):
                raise ValueError(f"HTTP {response.status}, inspect grant, revision and input before retrying")
        except (OSError, http.client.HTTPException, json.JSONDecodeError, UnicodeDecodeError):
            pass
        finally:
            conn.close()
        if attempt + 1 < attempts:
            time.sleep(0.25 * 2 ** attempt)
    raise ValueError("delivery unknown, keep the original file and retry")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--app", required=True)
    parser.add_argument("action", choices=["publish", "receipt"])
    parser.add_argument("file", type=Path)
    args = parser.parse_args()
    try:
        event = json.loads(args.file.read_text(encoding="utf-8"))
        print(json.dumps(send(args.port, args.app, os.environ.get("SUPAMEC_PRODUCER_TOKEN", ""),
                              args.action, event)))
    except (OSError, ValueError, KeyError) as error:
        sys.exit(str(error))
