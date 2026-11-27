"""Read-only Meego plugin OpenAPI client. Credentials and tokens stay in memory."""
from __future__ import annotations

import json
import os
import re
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

OFFICIAL_HOSTS = {"meego.larkoffice.com", "meego.feishu.cn", "project.feishu.cn"}
BOT_CONFIG_URL = "https://incentive.bytedance.net/metamove/api/task-dispatch/bot-config"
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
ROLE_NAMES = {
    "tech_owner": "techOwner", "techowner": "techOwner", "tech": "techOwner",
    "technology": "techOwner", "技术": "techOwner", "技术负责人": "techOwner",
    "pm": "pm", "pmowner": "pm", "pm_owner": "pm", "product": "pm",
    "产品经理": "pm", "产品负责人": "pm",
    "qa": "qa", "qaowner": "qa", "qa_owner": "qa", "tester": "qa", "test": "qa", "测试": "qa", "qa_poc": "qa",
    "server": "server", "serverowner": "server", "server_owner": "server",
    "backend": "server", "be": "server", "服务端": "server", "后端": "server",
    "fe": "frontend", "frontend": "frontend", "frontendowner": "frontend",
    "frontend_owner": "frontend", "web": "frontend", "h5": "frontend", "lynx": "frontend", "前端": "frontend",
    "android": "android", "androidowner": "android", "android_owner": "android", "安卓": "android",
    "ios": "ios", "iosowner": "ios", "ios_owner": "ios",
    "harmony": "harmony", "harmonyowner": "harmony", "harmony_owner": "harmony",
    "harmonyos": "harmony", "鸿蒙": "harmony",
}
DEVELOPMENT_ROLES = {"server", "frontend", "android", "ios", "harmony"}


class MeegoError(Exception):
    def __init__(self, reason: str, step: str, *, status: int | None = None, code: Any = None):
        super().__init__(reason)
        self.reason, self.step, self.status = reason, step, status
        # Error text from a remote service can echo submitted credentials. Never emit it.
        self.code = str(code) if str(code).lstrip("-").isdigit() else None

    def record(self) -> dict:
        return {"kind": self.step, "ok": False, "reason": self.reason,
                **({"httpStatus": self.status} if self.status is not None else {}),
                **({"errorCode": self.code} if self.code is not None else {})}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def dicts(value: Any) -> list[dict]:
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def valid_identifier_shape(value: Any) -> bool:
    return isinstance(value, str) or (isinstance(value, int) and not isinstance(value, bool))


def valid_owner_list_shape(value: Any) -> bool:
    return value is None or (isinstance(value, list) and all(valid_identifier_shape(key) for key in value))


def valid_assignments_shape(value: Any) -> bool:
    if value is None:
        return True
    return isinstance(value, list) and all(
        isinstance(assignment, dict)
        and (assignment.get("role") is None or isinstance(assignment["role"], str))
        and valid_owner_list_shape(assignment.get("owners"))
        and (assignment.get("exist") is None or isinstance(assignment["exist"], bool))
        for assignment in value
    )


def valid_user_details_shape(value: Any) -> bool:
    if value is None:
        return True
    return isinstance(value, list) and all(
        isinstance(user, dict)
        and (user.get("user_key") is None or valid_identifier_shape(user["user_key"]))
        and all(user.get(key) is None or isinstance(user[key], str) for key in ("email", "username"))
        for user in value
    )


def valid_workitem_shape(item: dict) -> bool:
    if any(item.get(key) is not None and not isinstance(item[key], str)
           for key in ("project_key", "simple_name", "work_item_type_key")):
        return False
    if not valid_user_details_shape(item.get("user_details")):
        return False
    fields = item.get("fields")
    if fields is None:
        return True
    if not isinstance(fields, list) or not all(isinstance(field, dict) for field in fields):
        return False
    return all(
        valid_assignments_shape(field.get("field_value"))
        for field in fields
        if field.get("field_key") == "role_owners" or field.get("field_type_key") == "role_owners"
    )


def valid_workflow_shape(workflow: dict) -> bool:
    nodes = workflow.get("workflow_nodes")
    if not isinstance(nodes, list) or not nodes or not valid_user_details_shape(workflow.get("user_details")):
        return False
    return all(
        isinstance(node, dict)
        and (node.get("name") is None or isinstance(node["name"], str))
        and all(node.get(key) is None or valid_identifier_shape(node[key]) for key in ("id", "state_key"))
        and valid_assignments_shape(node.get("role_assignee"))
        and valid_owner_list_shape(node.get("owners"))
        and (node.get("owner_roles") is None or (
            isinstance(node["owner_roles"], list) and all(isinstance(role, str) for role in node["owner_roles"])))
        for node in nodes
    )


def merge_nonempty(left: dict, right: dict) -> dict:
    merged = dict(left)
    for key, value in right.items():
        if value is None or value == [] or value == {} or (isinstance(value, str) and not value.strip()):
            continue
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = merge_nonempty(merged[key], value)
        else:
            merged[key] = value
    return merged


def merged_user_details(item: dict, workflow: dict | None) -> dict:
    users: dict[str, dict] = {}
    for user in dicts(item.get("user_details")) + dicts((workflow or {}).get("user_details")):
        if user.get("user_key"):
            key = str(user["user_key"])
            users[key] = merge_nonempty(users.get(key, {}), user)
    return users


def target_from_url(url: str) -> dict:
    try:
        parsed = urllib.parse.urlsplit(url)
        allowed = parsed.scheme == "https" and parsed.hostname in OFFICIAL_HOSTS
        allowed = allowed and parsed.port in (None, 443) and not parsed.username and not parsed.password
        match = re.fullmatch(r"/([A-Za-z0-9_-]+)/([A-Za-z0-9_-]+)/detail/([1-9][0-9]*)/?", parsed.path)
    except (ValueError, TypeError):
        allowed, match = False, None
    if not allowed or not match:
        raise MeegoError("invalid_meego_url", "target")
    project, item_type, item_id = match.groups()
    return {"host": parsed.hostname, "project": project, "type": item_type, "id": int(item_id), "url": url}


def validate_user_key(value: Any) -> str:
    value = str(value or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9_.@:-]{1,160}", value):
        raise MeegoError("invalid_caller_user_key", "caller")
    return value


def valid_email(value: Any) -> str:
    value = str(value or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", value):
        raise MeegoError("caller_email_required", "caller")
    return value


def local_caller_email(workspace: Path) -> str:
    """Use only current bytedcli identity; never log in or inspect other credentials."""
    try:
        result = subprocess.run(
            ["bytedcli", "--no-auto-upgrade", "--json", "auth", "userinfo"],
            cwd=str(workspace), capture_output=True, text=True, check=False, timeout=20,
        )
        body = json.loads(result.stdout)
        if result.returncode or not isinstance(body, dict) or body.get("ok") is False:
            raise ValueError("identity unavailable")
        codes = [body[key] for key in ("code", "err_code") if key in body]
        for key in ("error", "err"):
            error = body.get(key)
            if isinstance(error, dict) and "code" in error:
                codes.append(error["code"])
        if any(str(code) != "0" for code in codes):
            raise ValueError("identity failed")
        data = body.get("data")
        if not isinstance(data, dict):
            raise ValueError("invalid identity")
        return valid_email(data.get("email"))
    except (OSError, subprocess.TimeoutExpired, ValueError, MeegoError):
        raise MeegoError("caller_identity_required", "caller") from None


class Client:
    def __init__(self, host: str, *, opener=None, timeout: float = 25):
        if host not in OFFICIAL_HOSTS:
            raise MeegoError("invalid_meego_url", "target")
        self.host = host
        self.opener = opener or urllib.request.build_opener(NoRedirect)
        self.timeout = timeout
        self.attempts: list[dict] = []
        self.token = ""

    def request(self, step: str, path: str, payload: dict | None = None, *, user_key: str = "", config: bool = False,
                method: str = "") -> dict:
        url = BOT_CONFIG_URL if config else "https://" + self.host + path
        headers = {"Content-Type": "application/json"}
        if self.token and not config:
            headers["X-PLUGIN-TOKEN"] = self.token
        if user_key:
            headers.update({"X-USER-KEY": validate_user_key(user_key), "x-auth-mode": "1"})
        request = urllib.request.Request(url, data=json.dumps(payload).encode() if payload is not None else None,
                                         headers=headers, method=method or ("GET" if config else "POST"))
        status = None
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                status = response.status
                raw = response.read(MAX_RESPONSE_BYTES + 1)
            if not 200 <= status < 300:
                raise MeegoError("http_error", step, status=status)
            if len(raw) > MAX_RESPONSE_BYTES:
                raise MeegoError("response_too_large", step, status=status)
            try:
                body = json.loads(raw)
            except (ValueError, UnicodeError):
                raise MeegoError("invalid_api_response", step, status=status) from None
            if not isinstance(body, dict):
                raise MeegoError("invalid_api_response", step, status=status)
            codes = [body[key] for key in ("err_code", "code") if key in body]
            for key in ("error", "err"):
                error = body.get(key)
                if isinstance(error, dict) and "code" in error:
                    codes.append(error["code"])
            if not codes:
                raise MeegoError("invalid_api_response", step, status=status)
            for code in codes:
                if str(code) != "0":
                    reason = "plugin_credentials_rejected" if step == "plugin_token" else "api_business_error"
                    raise MeegoError(reason, step, status=status, code=code)
            if "data" not in body or body["data"] is None:
                raise MeegoError("empty_api_data", step, status=status)
            self.attempts.append({"kind": step, "ok": True, "httpStatus": status})
            return body
        except urllib.error.HTTPError as exc:
            reason = {401: "plugin_credentials_rejected", 403: "permission_denied", 429: "rate_limited"}.get(exc.code, "http_error")
            if 300 <= exc.code < 400:
                reason = "redirect_refused"
            error = MeegoError(reason, step, status=exc.code)
            exc.close()
        except (urllib.error.URLError, TimeoutError, OSError):
            error = MeegoError("api_transport_error", step)
        except MeegoError as exc:
            error = exc
        self.attempts.append(error.record())
        raise error

    def invalidate(self, reason: str, step: str):
        error = MeegoError(reason, step)
        if self.attempts and self.attempts[-1]["kind"] == step:
            self.attempts[-1] = error.record()
        raise error


def _credential_pair(values: dict, *, stdin: bool = False) -> tuple[str, str] | None:
    # Aliases name the same field, but credentials never cross plugin pairs.
    pairs = [
        (("aiden_plugin_id",), ("aiden_plugin_secret",)),
        (("plugin_id",), ("plugin_secret",)),
    ] if stdin else [
        (("AIDEN_MEEGO_PLUGIN_ID", "AIDEN_MEEGO_WEBHOOK_PLUGIN_ID"), ("AIDEN_MEEGO_PLUGIN_SECRET",)),
        (("MEEGO_PLUGIN_ID", "MEEGO_WEBHOOK_PLUGIN_ID"), ("MEEGO_PLUGIN_SECRET",)),
    ]
    complete = []
    for id_keys, secret_keys in pairs:
        present = any(key in values for key in id_keys + secret_keys)
        if not present:
            continue
        ids = {values[key].strip() for key in id_keys if isinstance(values.get(key), str) and values[key].strip()}
        secrets = {values[key].strip() for key in secret_keys if isinstance(values.get(key), str) and values[key].strip()}
        if len(ids) != 1 or len(secrets) != 1:
            raise MeegoError("plugin_configuration_incomplete", "configuration")
        complete.append((ids.pop(), secrets.pop()))
    return complete[0] if complete else None


def credentials(client: Client, env: dict, supplied: dict | None = None) -> tuple[str, str]:
    if supplied is not None:
        pair = _credential_pair(supplied, stdin=True)
        if pair is None:
            raise MeegoError("plugin_configuration_incomplete", "configuration")
        return pair
    pair = _credential_pair(env)
    if pair:
        return pair
    body = client.request("configuration", "", config=True)
    if not isinstance(body["data"], dict):
        client.invalidate("invalid_api_response", "configuration")
    # Only the four known configuration fields are consumed. The response is never returned.
    values = {key: body["data"][key] for key in (
        "AIDEN_MEEGO_WEBHOOK_PLUGIN_ID", "AIDEN_MEEGO_PLUGIN_SECRET",
        "MEEGO_WEBHOOK_PLUGIN_ID", "MEEGO_PLUGIN_SECRET",
    ) if key in body["data"]}
    pair = None
    for prefix in ("AIDEN_MEEGO", "MEEGO"):
        plugin_id, plugin_secret = values.get(prefix + "_WEBHOOK_PLUGIN_ID"), values.get(prefix + "_PLUGIN_SECRET")
        if isinstance(plugin_id, str) and plugin_id.strip() and isinstance(plugin_secret, str) and plugin_secret.strip():
            pair = (plugin_id.strip(), plugin_secret.strip())
            break
    if not pair:
        client.invalidate("plugin_configuration_incomplete", "configuration")
    return pair


def person(user_key: Any, users: dict) -> dict:
    key = str(user_key)
    detail = users.get(key, {})
    email = str(detail.get("email") or "").strip()
    username = email.split("@", 1)[0] if "@" in email else str(detail.get("username") or "").strip()
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_.-]*", username):
        username = ""
    name = detail.get("name_cn") or detail.get("name") or detail.get("name_en") or ""
    if isinstance(name, dict):
        name = name.get("default") or name.get("zh_cn") or ""
    return {"userKey": key, "username": username, "email": email, "name": name, "resolved": bool(username)}


def role_name(value: Any) -> str:
    raw = str(value or "").strip().lower().replace("-", "_").replace(" ", "_")
    role = ROLE_NAMES.get(raw, "")
    if not role and raw.endswith("开发"):
        candidate = ROLE_NAMES.get(raw[:-2].rstrip("_"), "")
        if candidate in DEVELOPMENT_ROLES:
            role = candidate
    return role


def people_from_keys(keys: list, users: dict) -> list[dict]:
    people, seen = [], set()
    for key in keys:
        candidate = person(key, users)
        identity = ("username", candidate["username"]) if candidate["resolved"] else ("userKey", candidate["userKey"])
        if identity not in seen:
            seen.add(identity)
            people.append(candidate)
    return people


def labeled_role(value: Any, labels: dict) -> tuple[str, str, bool]:
    """Custom role keys are generated ids (role_39c976); only the space's role name says what it is.

    Returns (role, configured name, matched by name). The name goes through the same exact
    alias table, so security or media QA roles stay unmapped.
    """
    label = labels.get(str(value or "").strip(), "")
    role = role_name(value)
    if role:
        return role, label, False
    role = role_name(label)
    return role, label, bool(role)


def normalized_context(target: dict, item: dict, workflow: dict | None, role_labels: dict | None = None) -> dict:
    """Prefill personnel collection; business readiness belongs to bootstrap."""
    users = merged_user_details(item, workflow)
    labels = role_labels or {}
    fields = dicts(item.get("fields"))
    owner_candidates: dict[str, list[dict]] = {}
    named_candidates: dict[str, list[tuple[dict, dict]]] = {}
    unmapped_owners = []
    for field in fields:
        if field.get("field_key") == "role_owners" or field.get("field_type_key") == "role_owners":
            for assignment in dicts(field.get("field_value")):
                role, label, by_name = labeled_role(assignment.get("role"), labels)
                if assignment.get("exist") is False:
                    continue
                source = {"rawRole": assignment.get("role"), **({"roleName": label} if label else {})}
                if not role:
                    unmapped_owners.append({**source,
                                            "candidates": people_from_keys(assignment.get("owners") or [], users),
                                            "reason": "owner_role_unmapped"})
                elif by_name:
                    named_candidates.setdefault(role, []).append(
                        (source, people_from_keys(assignment.get("owners") or [], users)))
                else:
                    bucket = owner_candidates.setdefault(role, [])
                    for candidate in people_from_keys(assignment.get("owners") or [], users):
                        if candidate not in bucket:
                            bucket.append(candidate)
    # A role matched only by its configured name fills a standard role that has nobody;
    # when the standard role is staffed it wins and the named one stays visible as unmapped.
    for role, entries in named_candidates.items():
        staffed = bool(owner_candidates.get(role))
        for source, candidates in entries:
            if staffed:
                unmapped_owners.append({**source, "candidates": candidates, "reason": "owner_role_superseded", "role": role})
                continue
            bucket = owner_candidates.setdefault(role, [])
            bucket.extend(candidate for candidate in candidates if candidate not in bucket)
    owners, unresolved = {}, []
    for role, candidates in owner_candidates.items():
        resolved = [candidate for candidate in candidates if candidate["resolved"]]
        if resolved:
            owners[role] = resolved[0] if len(resolved) == 1 else resolved
        missing = [candidate for candidate in candidates if not candidate["resolved"]]
        if missing:
            unresolved.append({"role": role, "reason": "username_unresolved", "candidates": missing})
    prd_candidates = []
    for field in fields:
        identifiers = {re.sub(r"\s+", "", str(field.get(key) or "").lower())
                       for key in ("field_key", "field_alias", "field_name")}
        if not identifiers.intersection({"prd", "wiki", "prd文档", "prd链接", "prd文档链接",
                                         "需求文档", "需求文档链接", "产品需求文档", "产品需求文档链接"}):
            continue
        value = field.get("field_value")
        # Never extract template/help links, nor guess a PRD from arbitrary text fields.
        values = value if isinstance(value, list) else [value]
        for entry in values:
            urls = [entry] if isinstance(entry, str) else [entry.get("url"), entry.get("link")] if isinstance(entry, dict) else []
            for url in urls:
                if isinstance(url, str) and re.fullmatch(r"https?://[^\s]+", url.strip()):
                    candidate = {"url": url.strip(), "fieldKey": field.get("field_key"), "fieldName": field.get("field_name")}
                    if candidate not in prd_candidates:
                        prd_candidates.append(candidate)
    prd_urls = {candidate["url"] for candidate in prd_candidates}
    prd = {"read": False, "source": "meego_field_value", "candidates": prd_candidates}
    if len(prd_urls) == 1:
        prd["url"] = next(iter(prd_urls))
    development_nodes, unresolved_nodes, excluded_nodes = [], [], []
    diagnostics = [] if workflow is not None else [{"reason": "workflow_unavailable"}]
    specific_roles = set()
    for node in dicts((workflow or {}).get("workflow_nodes")):
        name = str(node.get("name") or "")
        if not (re.search(r"(?:开发|研发)(?:中|[（(][^()（）]+[）)])?$", name.strip())
                or re.search(r"\b(?:development|dev)$", name.strip(), re.I)):
            continue
        if any(marker in name for marker in ("准备", "预研", "调研", "评审", "排期", "测试", "验收", "上线", "上车")):
            continue
        if re.search(r"\b(?:prep|preparation|prepare|review|test|testing|plan|planning|research|launch|release|acceptance|discovery|scheduling)\b", name, re.I):
            continue
        assignments = dicts(node.get("role_assignee"))
        if not assignments and len(node.get("owner_roles") or []) == 1:
            assignments = [{"role": node["owner_roles"][0], "owners": node.get("owners") or []}]
        if not assignments and node.get("owners"):
            unresolved_nodes.append({"role": "", "rawRoles": node.get("owner_roles") or [],
                                     "nodeId": str(node.get("id") or node.get("state_key") or ""), "title": name,
                                     "reason": "development_role_ambiguous",
                                     "candidates": people_from_keys(node["owners"], users)})
        for assignment in assignments:
            role = labeled_role(assignment.get("role"), labels)[0]
            candidates = people_from_keys(assignment.get("owners") or [], users)
            summary = {"role": role, "nodeId": str(node.get("id") or node.get("state_key") or ""), "title": name}
            if not role and candidates and assignment.get("exist") is not False:
                unresolved_nodes.append({**summary, "rawRole": assignment.get("role"),
                                         "reason": "development_role_unmapped", "candidates": candidates})
            if role not in DEVELOPMENT_ROLES:
                continue
            if name.strip().lower() not in {"开发", "development"}:
                specific_roles.add(role)
            if assignment.get("exist") is False:
                excluded_nodes.append({**summary, "reason": "role_not_required"})
                continue
            resolved = [candidate for candidate in candidates if candidate["resolved"]]
            if resolved:
                development_nodes.append({**summary, "assignee": resolved[0], "assignees": resolved,
                                          "assigneeCandidates": candidates,
                                          "firstAssigneeUnresolved": not candidates[0]["resolved"]})
                if not candidates[0]["resolved"]:
                    diagnostics.append({**summary, "reason": "first_assignee_unresolved"})
                if not summary["nodeId"]:
                    diagnostics.append({**summary, "reason": "development_node_id_missing"})
            missing = [candidate for candidate in candidates if not candidate["resolved"]]
            if missing or not candidates:
                unresolved_nodes.append({**summary, "reason": "username_unresolved" if missing else "owner_unassigned",
                                         "candidates": missing})
    # A concrete role node supplies better source data than its parent container.
    def relevant(node):
        return node["title"].strip().lower() not in {"开发", "development"} or node["role"] not in specific_roles
    development_nodes = [node for node in development_nodes if relevant(node)]
    unresolved_nodes = [node for node in unresolved_nodes if relevant(node)]
    excluded_nodes = [node for node in excluded_nodes if relevant(node)]
    # Multiple records for one actual node are one ordered roster, not a conflict.
    grouped = {}
    for node in development_nodes:
        key = (node["role"], node["nodeId"] or node["title"])
        if key not in grouped:
            grouped[key] = {**node, "assignees": list(node["assignees"]), "assigneeCandidates": list(node["assigneeCandidates"])}
        else:
            roster = grouped[key]["assignees"]
            known = {candidate["username"] for candidate in roster}
            roster.extend(candidate for candidate in node["assignees"] if candidate["username"] not in known)
            all_candidates = grouped[key]["assigneeCandidates"]
            all_candidates.extend(candidate for candidate in node["assigneeCandidates"] if candidate not in all_candidates)
    diagnostics.extend({key: value for key, value in record.items() if key != "candidates"}
                       for record in unresolved + unresolved_nodes)
    return {
        "requirement": {"url": target["url"], "title": item.get("name") or "", "meegoId": str(target["id"]),
                        "meegoSpace": target["project"], "projectKey": item.get("project_key"), "workItemType": target["type"]},
        "prd": prd, "owners": owners, "ownerCandidates": owner_candidates, "developmentNodes": list(grouped.values()),
        "unmappedOwners": unmapped_owners, "unresolvedOwners": unresolved, "unresolvedDevelopmentNodes": unresolved_nodes,
        "excludedDevelopmentNodes": excluded_nodes, "workflowComplete": workflow is not None,
        "diagnostics": diagnostics,
    }


def fetch(url: str, workspace: Path, *, user_key: str | None = None, requester_email: str | None = None,
          supplied_credentials: dict | None = None, env: dict | None = None, opener=None,
          allow_local_caller: bool = False) -> dict:
    env = os.environ if env is None else env
    client = None
    caller_source = None
    try:
        target = target_from_url(url)
        client = Client(target["host"], opener=opener)
        if user_key is not None and requester_email is not None:
            raise MeegoError("caller_arguments_conflict", "caller")
        if user_key is not None:
            caller, email = validate_user_key(user_key), None
            caller_source = "argument_user_key"
        elif requester_email is not None:
            caller, email = None, valid_email(requester_email)
            caller_source = "argument_email"
        else:
            caller, email = env.get("MEEGO_OPENAPI_USER_KEY"), env.get("MEEGO_REQUESTER_EMAIL")
            if caller:
                caller_source = "environment_user_key"
            elif email:
                caller_source = "environment_email"
        if caller:
            caller = validate_user_key(caller)
        elif email:
            email = valid_email(email)
        elif allow_local_caller:
            caller_source = "bytedcli_identity"
            email = local_caller_email(workspace)
        else:
            raise MeegoError("caller_identity_required", "caller")
        plugin_id, plugin_secret = credentials(client, env, supplied_credentials)
        token_body = client.request("plugin_token", "/open_api/authen/plugin_token", {"plugin_id": plugin_id, "plugin_secret": plugin_secret, "type": 0})
        token_data = token_body["data"]
        if not isinstance(token_data, dict) or not isinstance(token_data.get("token"), str) or not token_data["token"] or not all(33 <= ord(char) <= 126 for char in token_data["token"]):
            client.invalidate("empty_plugin_token", "plugin_token")
        client.token = token_data["token"]
        if not caller:
            body = client.request("caller", "/open_api/user/query", {"emails": [email]})
            matching = [u for u in dicts(body["data"]) if str(u.get("email") or "").casefold() == email.casefold() and u.get("user_key")]
            if len(matching) != 1:
                client.invalidate("caller_identity_unresolved", "caller")
            caller = validate_user_key(matching[0]["user_key"])
        path = f'/open_api/{target["project"]}/work_item/{target["type"]}'
        workitem_body = client.request("workitem", path + "/query", {"work_item_ids": [target["id"]], "expand": {"need_user_detail": True, "need_multi_text": True, "need_rich_text_mark_down": True}}, user_key=caller)
        raw_items = workitem_body["data"]
        items = dicts(raw_items)
        if not isinstance(raw_items, list) or len(raw_items) != 1 or len(items) != 1 or str(items[0].get("id")) != str(target["id"]):
            client.invalidate("workitem_target_mismatch_or_empty", "workitem")
        item = items[0]
        if not valid_workitem_shape(item):
            client.invalidate("invalid_api_response", "workitem")
        if item.get("work_item_type_key") != target["type"] or target["project"] not in {item.get("project_key"), item.get("simple_name")}:
            client.invalidate("workitem_target_mismatch_or_empty", "workitem")
        workflow = None
        warnings = []
        role_labels = {}
        try:
            body = client.request("roles", f'/open_api/{target["project"]}/flow_roles/{target["type"]}',
                                  user_key=caller, method="GET")
            role_labels = {str(role["id"]): role["name"].strip() for role in dicts(body["data"])
                           if isinstance(role.get("id"), str) and isinstance(role.get("name"), str) and role["name"].strip()}
        except MeegoError as exc:
            warnings.append(exc.record())
        try:
            body = client.request("workflow", path + f'/{target["id"]}/workflow/query', {"flow_type": 0, "expand": {"need_user_detail": True}}, user_key=caller)
            if not isinstance(body["data"], dict) or not dicts(body["data"].get("workflow_nodes")):
                client.invalidate("workflow_nodes_unavailable", "workflow")
            if not valid_workflow_shape(body["data"]):
                client.invalidate("invalid_api_response", "workflow")
            workflow = body["data"]
        except MeegoError as exc:
            warnings.append(exc.record())
        return {"ok": True, "mode": "plugin_openapi", "authRequired": False, "partial": workflow is None,
                "caller": {"source": caller_source},
                "data": {"work_item": item, "workflow": workflow},
                "context": normalized_context(target, item, workflow, role_labels), "warnings": warnings,
                "attempts": client.attempts}
    except MeegoError as exc:
        attempts = client.attempts if client else []
        if not attempts or attempts[-1] != exc.record():
            attempts.append(exc.record())
        return {"ok": False, "mode": "plugin_openapi", "authRequired": False, "reason": exc.reason,
                "caller": {"source": caller_source}, "attempts": attempts}
