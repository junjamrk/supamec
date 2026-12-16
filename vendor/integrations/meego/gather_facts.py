#!/usr/bin/env python3
"""Read the facts of one first arrangement in a single step: Meego assignment, a bounded PRD excerpt and bjev's ERD decision.

Reads only the sources coordination names; whatever it cannot read stays a gap for the host to read by the
original method. bjev decides whether ERD is needed unless coordination switches it off or it gives no usable
answer, and then erd.source is host and the judgement stays with prepare.md.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

sys.dont_write_bytecode = True
from meego_openapi import MeegoError, fetch  # noqa: E402
from read_material import inspect  # noqa: E402

TASK_CLI_TIMEOUT = 20
DOWNLOAD_TIMEOUT = 60
# prepare.md allows two segments and 12000 characters in all; the rest stays for a segment the host picks from the outline.
FIRST_SEGMENT = 8000
TOTAL_BUDGET = 12000
MAX_MEMBERS = 100
MAX_TEXT = 16 * 1024 * 1024
MAX_OUTLINE = 200
MAX_TITLE = 120
TEXT_SUFFIXES = (".md", ".markdown", ".txt")
ENDS = {"server": ("backend-development", "服务端"), "frontend": ("frontend-development", "前端"), "android": ("android-development", "Android"),
        "ios": ("ios-development", "iOS"), "harmony": ("harmony-development", "鸿蒙")}
HEADING = re.compile(r"^(#{1,3})[ \t]+(.+?)[ \t]*$", re.M)
JUNK_MEMBER = re.compile(r"(^|/)(__MACOSX/|\._)")

BJEV_ENDPOINT = "https://bjev.bytedance.net/v1/systemone"
BJEV_TIMEOUT = 3
# bjev rejects over 8k tokens rather than truncating. Real requirement text measured about
# 0.65 tokens per character, so this ceiling leaves room for each question; 422 halves it once.
MAX_STATE_CHARS = 10000
MAX_OUTLINE_CHARS = 1500
MAX_LINE = 300
# From 181 real requirements, using Meego's end dev nodes as a proxy label and the state shape relevant_state
# builds: at 0.4 none of the 91 cross-end ones were missed and 75 of the 90 single-end ones still got an ERD.
# 0.6 would skip ERD on 55 but miss 10. Recalibrate on blind labels before moving it.
ERD_THRESHOLD = 0.4
SIGNALS = {
    "contract": "需求是否新增或修改跨端的接口、字段、状态或埋点协议？",
    "downstream": "需求是否依赖风控、策略奖励、taskid 等下游系统的新协议或新配置？",
    "alignment": "是否需要两个以上的端对齐分工或上线时序，不能各自独立完成？",
    "risk": "需求是否涉及奖励发放、资金或合规等高风险改动？",
}
RELEVANT = re.compile(r"接口|字段|协议|契约|状态|埋点|跨端|服务端|客户端|前端|android|ios|鸿蒙|风控|策略|奖励|资金|支付|合规|taskid|依赖", re.I)


def task_cli(args: list[str], cwd: Path, timeout: int = TASK_CLI_TIMEOUT) -> dict:
    """Stderr may hold identity details, so only the error code leaves here."""
    child = subprocess.run(["task-cli", "--json", *args], cwd=cwd, capture_output=True, text=True, timeout=timeout)
    payload = json.loads(child.stdout or "{}")
    if child.returncode != 0:
        raise RuntimeError(payload.get("error", {}).get("code") or f"smc_exit_{child.returncode}")
    return payload


def attempt(args: list[str], cwd: Path, timeout: int = TASK_CLI_TIMEOUT) -> dict:
    """Reads repeat once: one transient failure here costs the host several manual rounds."""
    try:
        return task_cli(args, cwd, timeout)
    except (RuntimeError, OSError, ValueError, subprocess.TimeoutExpired):
        return task_cli(args, cwd, timeout)


def requester_email(meego, cwd: Path, gaps: list) -> str | None:
    """A trusted entry's identity wins; only without one does the current login stand in, as meego.md says."""
    if isinstance(meego, dict) and meego.get("requesterEmail"):
        return meego["requesterEmail"]
    if isinstance(meego, dict) and meego.get("requesterUserKey"):
        return None
    try:
        status = attempt(["auth", "status"], cwd)
    except (RuntimeError, OSError, ValueError, subprocess.TimeoutExpired) as error:
        gaps.append({"item": "requester", "reason": str(error) or type(error).__name__})
        return None
    user = status.get("user")
    email = user.get("email") if isinstance(user, dict) else user
    if status.get("status") == "logged_in" and isinstance(email, str) and "@" in email:
        return email
    gaps.append({"item": "requester", "reason": "no_verified_email"})
    return None


def read_meego(coordination: dict, root: Path, gaps: list) -> dict:
    meego = coordination.get("meego")
    url = meego.get("url") if isinstance(meego, dict) else meego
    if not url:
        gaps.append({"item": "meego", "reason": "no_meego_url"})
        return {}
    email = requester_email(meego, root, gaps)
    user_key = meego.get("requesterUserKey") if isinstance(meego, dict) else None
    if not email and not user_key:
        return {}
    try:
        result = fetch(url, root, user_key=user_key, requester_email=email)
        if result.get("reason") == "api_transport_error":
            result = fetch(url, root, user_key=user_key, requester_email=email)
    except (MeegoError, ValueError, OSError) as error:
        gaps.append({"item": "meego", "reason": getattr(error, "reason", None) or str(error)})
        return {}
    path = root / "meego-context.json"
    path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if result.get("ok") is not True:
        gaps.append({"item": "meego", "reason": result.get("reason", "unknown")})
        return {}
    return {**(result.get("context") or {}), "partial": result.get("partial"), "evidenceFile": str(path)}


def named_prd(coordination: dict) -> dict | None:
    """Only an explicitly named fixed version counts: no latest, no guessing from Meego or the group."""
    named = (coordination.get("inputs") or {}).get("prd")
    named = named if isinstance(named, dict) and named.get("resourceId") and named.get("version") else None
    for item in coordination.get("resources") or []:
        if item.get("role") == "prd":
            same = named and named["resourceId"] == item["resourceId"] and named["version"] == item["version"]
            return {"resourceId": item["resourceId"], "version": item["version"], **({"file": named["file"]} if same and "file" in named else {})}
    return {key: named[key] for key in ("resourceId", "version", "file") if key in named} if named else None


def outline(text: str) -> list[str]:
    """Each line is "<offset> <marks> <title>"; the offset feeds read_material.py --offset."""
    found = (f"{match.start()} {match.group(1)} {match.group(2)[:MAX_TITLE]}" for match in HEADING.finditer(text))
    return [line for _, line in zip(range(MAX_OUTLINE), found)]


def mentioned_member(coordination: dict, names: list[str]) -> str | None:
    """The request may name the file in its own words: resources has no file field. Only a unique match counts."""
    inputs = coordination.get("inputs") or {}
    words = [coordination.get("trigger"), *(coordination.get("constraints") or []), *inputs.values()]
    said = " ".join(word for word in words if isinstance(word, str))
    matches = [name for name in names if Path(name).name in said]
    return matches[0] if len(matches) == 1 else None


def read_prd(source: dict, root: Path, gaps: list, coordination: dict) -> tuple[dict | None, str | None]:
    target = root / "materials"
    target.mkdir(exist_ok=True)
    try:
        result = attempt(["task-center", "resource", "resolve", "--resource-id", source["resourceId"], "--resource-version", str(source["version"]),
                          "--target-dir", str(target)], root, DOWNLOAD_TIMEOUT).get("result", {})
    except (RuntimeError, OSError, ValueError, subprocess.TimeoutExpired) as error:
        gaps.append({"item": "prd", "reason": str(error) or type(error).__name__})
        return None, None
    selected = (result.get("resource") or {}).get("selectedVersion") or {}
    path = (result.get("download") or {}).get("filePath")
    if (result.get("resource") or {}).get("resourceId") != source["resourceId"] or selected.get("version") != source["version"] or not path:
        gaps.append({"item": "prd", "reason": "resource_version_unconfirmed"})
        return None, None
    try:
        inventory = inspect(path, "inventory", None, 0, MAX_MEMBERS)
        names = [item["file"] for item in inventory["entries"] if item["file"] == "@body"
                 or (item["file"].lower().endswith(TEXT_SUFFIXES) and not JUNK_MEMBER.search(item["file"]))]
        member = source.get("file") or (names[0] if len(names) == 1 else mentioned_member(coordination, names))
        if not member:
            gaps.append({"item": "prd", "reason": "member_not_named", "members": names[:50], "file": path})
            return {"file": path, "sourceDigest": inventory["sourceDigest"]}, None
        text = inspect(path, "read", member, 0, MAX_TEXT)["text"]
    except (ValueError, OSError, UnicodeError) as error:
        gaps.append({"item": "prd", "reason": str(error)[:200]})
        return None, None
    return {**source, "file": path, "member": member, "sourceDigest": inventory["sourceDigest"], "chars": len(text),
            "excerpt": text[:FIRST_SEGMENT], "remainingBudget": TOTAL_BUDGET - min(len(text), FIRST_SEGMENT), "outline": outline(text),
            "reader": str(Path(__file__).with_name("read_material.py"))}, text


def relevant_state(title: str, text: str, budget: int) -> dict:
    """The shape ERD_THRESHOLD was calibrated on; changing it invalidates the threshold."""
    headings, used = [], 0
    for match in HEADING.finditer(text):
        used += len(match.group(2)) + 3
        if used > min(MAX_OUTLINE_CHARS, budget // 3):
            break
        headings.append(match.group(2))
    state, seen = {"requirement": title, "outline": headings, "excerpts": []}, set()
    size = len(json.dumps(state, ensure_ascii=False))
    for line in (line[:MAX_LINE] for line in text.splitlines() if RELEVANT.search(line)):
        if line in seen:
            continue
        seen.add(line)
        size += len(json.dumps(line, ensure_ascii=False)) + 2
        if size > budget:
            break
        state["excerpts"].append(line)
    return state


def bjev_scores(title: str, text: str | None, env=os.environ, opener=urlopen) -> dict:
    key = env.get("BJEV_API_KEY", "").strip()
    if not key or not text:
        return {"available": False, "reason": "未配置 BJEV_API_KEY" if not key else "脚本没有读到需求正文"}
    scores = ask_bjev(title, text, key, env, opener)
    return ask_bjev(title, text, key, env, opener) if scores.get("reason") == "bjev_unreachable" else scores


def ask_bjev(title: str, text: str, key: str, env, opener) -> dict:
    asked = {name: {"type": "noul", "instructions": question} for name, question in SIGNALS.items()}
    for budget in (MAX_STATE_CHARS, MAX_STATE_CHARS // 2):
        body = json.dumps({"model": "bjev", "state": relevant_state(title, text, budget), "questions": asked}, ensure_ascii=False).encode("utf-8")
        request = Request(env.get("BJEV_ENDPOINT", BJEV_ENDPOINT), data=body, method="POST",
                          headers={"Content-Type": "application/json", "Authorization": f"Bearer {key}"})
        try:
            with opener(request, timeout=BJEV_TIMEOUT) as response:
                answers = json.load(response)["answers"]
            return {"available": True, "probabilities": {name: answers[name]["noul"] for name in asked}}
        except HTTPError as error:
            if error.code != 422:
                return {"available": False, "reason": f"bjev_http_{error.code}"}
        except (URLError, TimeoutError):
            return {"available": False, "reason": "bjev_unreachable"}
        except (KeyError, TypeError, ValueError):
            return {"available": False, "reason": "bjev_response_invalid"}
    return {"available": False, "reason": "bjev_input_rejected"}


def erd_decision(scores: dict) -> dict:
    if not scores["available"]:
        return {"source": "host", "reason": scores["reason"]}
    signal = max(scores["probabilities"], key=scores["probabilities"].get)
    score = scores["probabilities"][signal]
    return {"source": "bjev", "needErd": score >= ERD_THRESHOLD, "signal": signal, "score": score, "threshold": ERD_THRESHOLD}


def usernames(value) -> list[str]:
    people = value if isinstance(value, list) else [value] if isinstance(value, dict) else []
    return [person["username"] for person in people if person.get("username")]


def task(key: str, title: str, goal: str, people: list[str], preset: str, inputs: dict, schedule: str = "now", depends=None, reason=None) -> dict:
    planned = schedule if people or schedule != "now" else "later"
    note = reason or (None if people else "Meego 未解析到执行人，补齐后再安排")
    return {"taskKey": key, "title": title, "goal": goal, "schedule": planned, "dependsOn": depends or [], **({"assignees": people} if people else {}),
            "preset": preset, "inputs": inputs, **({"reason": note} if note else {})}


def development_tasks(context: dict, name: str, inputs: dict) -> list[dict]:
    """Ends come from the Meego nodes actually needed; owners only fill in candidates, as meego.md says."""
    nodes, owners, tasks = context.get("developmentNodes") or [], context.get("owners") or {}, []
    for end, (preset, duty) in ENDS.items():
        matching = [node for node in nodes if node.get("role") == end]
        if matching:
            people = list(dict.fromkeys(person for node in matching for person in usernames(node.get("assignees"))))
            tasks.append(task(end, f"研发 · {duty} · {name}开发", f"完成{name}{duty}开发", people or usernames(owners.get(end)), preset, inputs))
    return tasks


def draft(coordination: dict, context: dict, prd: dict, need_erd: bool | None) -> dict:
    """The arrangement prepare.md describes; only a firm no from bjev drops the ERD task, and the host still adjusts it."""
    owners, name = context.get("owners") or {}, (context.get("requirement") or {}).get("title") or "本需求"
    qa, inputs = usernames(owners.get("qa")), {"prd": prd} if prd else {}
    meego_id = (context.get("requirement") or {}).get("meegoId") or "requirement"
    first = development_tasks(context, name, inputs) if need_erd is False else [
        task("erd", f"准备 · TechOwner · {name} ERD", f"准备{name} ERD", usernames(owners.get("techOwner")), "research-alignment", inputs)]
    return {"schemaVersion": 1, "planId": f"e2e-{meego_id}-first-arrangement", "version": 1, "title": f"{name}首轮工作安排", "summary": "", "groupId": coordination.get("groupId"), "tasks": [
        *first, task("cases", f"准备 · QA · {name}测试用例", f"生成{name}用例", qa, "test-case-generation", inputs),
        task("test", f"验证 · QA · {name} E2E 测试", f"执行{name} E2E 测试", qa, "test-execution", {"cases": {"kind": "task-output", "taskKey": "cases", "output": "cases"}},
             "later", ["cases", *(item["taskKey"] for item in first if item["taskKey"] != "erd")], "待有效用例、实际被测端与版本、环境及场景所需入口/安装包、账号和数据齐备，再确认执行。")]}


def gather(coordination: dict, root: Path, host_text: str | None = None) -> dict:
    """host_text is the body the host read itself when only a link was supplied, so bjev can still decide."""
    timing: dict = {}

    def timed(name: str, call, *args):
        started = time.monotonic()
        try:
            return call(*args)
        finally:
            timing[name] = int((time.monotonic() - started) * 1000)

    meego_gaps: list = []
    prd_gaps: list = []
    source, supplied = named_prd(coordination), (coordination.get("inputs") or {}).get("prd")
    with ThreadPoolExecutor(max_workers=2) as pool:
        reading = pool.submit(timed, "meego", read_meego, coordination, root, meego_gaps)
        downloading = pool.submit(timed, "prd", read_prd, source, root, prd_gaps, coordination) if source and host_text is None else None
        context = reading.result()
        prd, text = downloading.result() if downloading else (None, None)
    if host_text is not None:
        prd, text = {"readByHost": True, "chars": len(host_text)}, host_text
    elif not source:
        prd_gaps.append({"item": "prd", "reason": "not_read_by_script", "supplied": supplied})
    if source and prd and prd.get("member") not in (None, "@body"):
        source = {**source, "file": prd["member"]}
    title = (context.get("requirement") or {}).get("title") or ""
    off = {"available": False, "reason": "用户已关闭 bjev 判断"}
    scores = timed("bjev", bjev_scores, title, text) if coordination.get("bjevErd") is not False else off
    decision = erd_decision(scores)
    return {"meego": context, "prd": prd, "bjev": scores, "erd": decision, "draft": draft(coordination, context, source or supplied, decision.get("needErd")),
            "gaps": meego_gaps + prd_gaps, "timingMs": timing}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--prd-text", type=Path, help="Body the host read itself when only a document link was supplied")
    args = parser.parse_args()
    args.output_dir.mkdir(parents=True, exist_ok=True)
    host_text = args.prd_text.read_text(encoding="utf-8") if args.prd_text else None
    print(json.dumps(gather(json.load(sys.stdin), args.output_dir.resolve(), host_text), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
