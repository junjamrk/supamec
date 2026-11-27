from __future__ import annotations

import contextlib
import http.client
import io
import json
import sys
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import meego_mutate  # noqa: E402


class RecordingClient:
    def __init__(self, host: str, responses: dict[str, dict]):
        self.host = host
        self.token = ""
        self.attempts: list[dict] = []
        self.calls: list[dict] = []
        self._responses = responses

    def request(self, step: str, path: str, payload=None, *, user_key: str = "", config: bool = False, method: str = ""):
        self.calls.append(
            {"step": step, "path": path, "payload": payload, "user_key": user_key, "method": method or "POST"}
        )
        self.attempts.append({"kind": step, "ok": True, "httpStatus": 200})
        return self._responses[step]


class TestMeegoMutate(unittest.TestCase):
    URL = "https://meego.feishu.cn/demo_proj/issue/detail/4521"
    ENV = {"MEEGO_PLUGIN_ID": "pid_test", "MEEGO_PLUGIN_SECRET": "psec_test"}

    def test_comment_transition_and_delete_comment_use_real_target_from_url(self) -> None:
        parser = meego_mutate.build_parser()

        comment_client: list[RecordingClient] = []

        def make_comment_client(host: str):
            c = RecordingClient(
                host,
                {
                    "plugin_token": {"err_code": 0, "data": {"token": "tok_1"}},
                    "comment_create": {"err_code": 0, "data": {"comment_id": "cmt_999"}},
                },
            )
            comment_client.append(c)
            return c

        args = parser.parse_args(["comment", "--url", self.URL, "--user-key", "uk_123", "--comment", "PR ready"])
        res = meego_mutate.run_mutation(args, env=self.ENV, client_factory=make_comment_client)
        self.assertTrue(res["ok"])
        self.assertEqual(res["work_item_id"], "4521")
        self.assertEqual(res["comment_id"], "cmt_999")
        self.assertEqual(
            comment_client[0].calls[1]["path"],
            "/open_api/demo_proj/work_item/issue/4521/comment/create",
        )
        self.assertEqual(comment_client[0].calls[1]["payload"], {"content": "PR ready"})

        trans_client: list[RecordingClient] = []

        def make_trans_client(host: str):
            c = RecordingClient(
                host,
                {
                    "plugin_token": {"err_code": 0, "data": {"token": "tok_1"}},
                    "state_change": {"err_code": 0, "data": {"state_key": "待验证"}},
                },
            )
            trans_client.append(c)
            return c

        t_args = parser.parse_args(["transition", "--url", self.URL, "--user-key", "uk_123", "--state", "待验证"])
        t_res = meego_mutate.run_mutation(t_args, env=self.ENV, client_factory=make_trans_client)
        self.assertTrue(t_res["ok"])
        self.assertEqual(t_res["state"], "待验证")
        self.assertEqual(
            trans_client[0].calls[1]["path"],
            "/open_api/demo_proj/work_item/issue/4521/node/state_change",
        )

        del_client: list[RecordingClient] = []

        def make_del_client(host: str):
            c = RecordingClient(
                host,
                {
                    "plugin_token": {"err_code": 0, "data": {"token": "tok_1"}},
                    "comment_delete": {"err_code": 0, "data": {}},
                },
            )
            del_client.append(c)
            return c

        d_args = parser.parse_args(
            ["delete-comment", "--url", self.URL, "--user-key", "uk_123", "--comment-id", "cmt_999"]
        )
        d_res = meego_mutate.run_mutation(d_args, env=self.ENV, client_factory=make_del_client)
        self.assertTrue(d_res["ok"])
        self.assertTrue(d_res["deleted"])
        self.assertEqual(
            del_client[0].calls[1]["path"],
            "/open_api/demo_proj/work_item/issue/4521/comment/cmt_999",
        )
        self.assertEqual(del_client[0].calls[1]["method"], "DELETE")

    def test_missing_receipt_after_write_marks_uncertain(self) -> None:
        parser = meego_mutate.build_parser()

        def make_empty_receipt_client(host: str):
            return RecordingClient(
                host,
                {
                    "plugin_token": {"err_code": 0, "data": {"token": "tok_1"}},
                    "comment_create": {"err_code": 0, "data": {}},
                },
            )

        args = parser.parse_args(["comment", "--url", self.URL, "--user-key", "uk_123", "--comment", "hi"])
        res = meego_mutate.run_mutation(args, env=self.ENV, client_factory=make_empty_receipt_client)
        self.assertFalse(res["ok"])
        self.assertTrue(res["write_attempted"])
        self.assertTrue(res["uncertain"])
        self.assertEqual(res["status"], "uncertain")
        self.assertEqual(res["reason"], "missing_comment_id_receipt")

    def test_r4_07_rejects_boolean_comment_id_and_preserves_untrimmed_text(self) -> None:
        parser = meego_mutate.build_parser()
        recorded_bodies: list[bytes] = []

        class FakeResponse:
            def __init__(self, status: int, body: dict):
                self.status = status
                self._raw = json.dumps(body).encode("utf-8")

            def read(self, _n: int = -1) -> bytes:
                return self._raw

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        class RecordingOpener:
            def open(self, req, timeout=25):
                if req.data:
                    recorded_bodies.append(req.data)
                if "/plugin_token" in req.full_url:
                    return FakeResponse(200, {"err_code": 0, "data": {"token": "tok_real"}})
                return FakeResponse(200, {"err_code": 0, "data": False})

        args = parser.parse_args(
            ["comment", "--url", self.URL, "--user-key", "uk_123", "--comment", "  keep spaces  "]
        )
        res = meego_mutate.run_mutation(
            args,
            env=self.ENV,
            client_factory=lambda host: meego_mutate.Client(host, opener=RecordingOpener()),
        )
        self.assertFalse(res["ok"])
        self.assertTrue(res["uncertain"])
        self.assertEqual(res["status"], "uncertain")
        self.assertEqual(res["reason"], "missing_comment_id_receipt")
        self.assertNotIn("comment_id", res)
        # R4-25: Exact untrimmed text sent in POST body!
        comment_payload = json.loads(recorded_bodies[-1].decode("utf-8"))
        self.assertEqual(comment_payload, {"content": "  keep spaces  "})

    def test_r4_07_write_http_500_is_uncertain_while_400_and_business_err_are_definite_error(self) -> None:
        class FakeResponse:
            def __init__(self, status: int, body: dict):
                self.status = status
                self._raw = json.dumps(body).encode("utf-8")

            def read(self, _n: int = -1) -> bytes:
                return self._raw

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        orig_client = meego_mutate.Client

        def run_cli_with_write_behavior(write_handler):
            class Opener:
                def open(self, req, timeout=25):
                    if "/plugin_token" in req.full_url:
                        return FakeResponse(200, {"err_code": 0, "data": {"token": "tok_real"}})
                    return write_handler(req)

            buf = io.StringIO()
            with (
                mock.patch.dict(meego_mutate.os.environ, self.ENV, clear=False),
                mock.patch.object(
                    meego_mutate,
                    "Client",
                    side_effect=lambda host: orig_client(host, opener=Opener()),
                ),
                contextlib.redirect_stdout(buf),
            ):
                code = meego_mutate.main(
                    ["comment", "--url", self.URL, "--user-key", "uk_123", "--comment", "hello"]
                )
            return code, json.loads(buf.getvalue())

        # 1. HTTP 500 after POST -> uncertain!
        def raise_500(req):
            raise urllib.error.HTTPError(req.full_url, 500, "Internal Server Error", {}, None)

        code500, out500 = run_cli_with_write_behavior(raise_500)
        self.assertEqual(code500, 1)
        self.assertEqual(out500["status"], "uncertain")
        self.assertTrue(out500["uncertain"])
        self.assertTrue(out500["write_attempted"])
        self.assertEqual(out500["http_status"], 500)

        # 2. HTTP 408 timeout -> uncertain!
        def raise_408(req):
            raise urllib.error.HTTPError(req.full_url, 408, "Request Timeout", {}, None)

        code408, out408 = run_cli_with_write_behavior(raise_408)
        self.assertEqual(code408, 1)
        self.assertEqual(out408["status"], "uncertain")
        self.assertTrue(out408["uncertain"])

        # 3. RemoteDisconnected mid-write -> uncertain!
        def raise_disconnect(_req):
            raise http.client.RemoteDisconnected("closed without response")

        code_dc, out_dc = run_cli_with_write_behavior(raise_disconnect)
        self.assertEqual(code_dc, 1)
        self.assertEqual(out_dc["status"], "uncertain")
        self.assertTrue(out_dc["uncertain"])

        # 4. Explicit HTTP 400 rejection -> definite error (NOT uncertain)!
        def raise_400(req):
            raise urllib.error.HTTPError(req.full_url, 400, "Bad Request", {}, None)

        code400, out400 = run_cli_with_write_behavior(raise_400)
        self.assertEqual(code400, 1)
        self.assertEqual(out400["status"], "error")
        self.assertFalse(out400["uncertain"])

        # 5. Explicit Meego business error (err_code != 0) -> definite error (NOT uncertain)!
        code_biz, out_biz = run_cli_with_write_behavior(
            lambda _req: FakeResponse(200, {"err_code": 20001, "err_msg": "invalid field"})
        )
        self.assertEqual(code_biz, 1)
        self.assertEqual(out_biz["status"], "error")
        self.assertFalse(out_biz["uncertain"])

    def test_r4_07_check_comment_paginates_and_classifies_500_as_uncertain(self) -> None:
        parser = meego_mutate.build_parser()

        class PaginatedCheckClient:
            def __init__(self, host: str):
                self.host = host
                self.token = ""
                self.attempts: list[dict] = []
                self.paths: list[str] = []

            def request(self, step: str, path: str, payload=None, *, user_key: str = "", config: bool = False, method: str = ""):
                self.paths.append(path)
                self.attempts.append({"kind": step, "ok": True, "httpStatus": 200})
                if step == "plugin_token":
                    return {"err_code": 0, "data": {"token": "tok_chk"}}
                if "page_num=1" in path:
                    return {
                        "err_code": 0,
                        "data": {"items": [{"id": f"other_{i}"} for i in range(200)], "has_more": True},
                    }
                return {
                    "err_code": 0,
                    "data": {"items": [{"id": "cmt_target_2"}], "has_more": False},
                }

        args_found = parser.parse_args(
            ["check-comment", "--url", self.URL, "--user-key", "uk_123", "--comment-id", "cmt_target_2"]
        )
        res_found = meego_mutate.run_mutation(args_found, env=self.ENV, client_factory=PaginatedCheckClient)
        self.assertTrue(res_found["ok"])
        self.assertEqual(res_found["status"], "ok")
        self.assertTrue(res_found["exists"])

        args_missing = parser.parse_args(
            ["check-comment", "--url", self.URL, "--user-key", "uk_123", "--comment-id", "cmt_gone"]
        )
        res_missing = meego_mutate.run_mutation(args_missing, env=self.ENV, client_factory=PaginatedCheckClient)
        self.assertTrue(res_missing["ok"])
        self.assertFalse(res_missing["exists"])

        # HTTP 500 during check-comment via CLI -> status: "uncertain"
        orig_client = meego_mutate.Client

        class FakeResp:
            def __init__(self, body: dict):
                self.status = 200
                self._raw = json.dumps(body).encode("utf-8")

            def read(self, _n: int = -1) -> bytes:
                return self._raw

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        class Fail500Opener:
            def open(self, req, timeout=25):
                if "/plugin_token" in req.full_url:
                    return FakeResp({"err_code": 0, "data": {"token": "tok_1"}})
                raise urllib.error.HTTPError(req.full_url, 500, "Server Error", {}, None)

        buf = io.StringIO()
        with (
            mock.patch.dict(meego_mutate.os.environ, self.ENV, clear=False),
            mock.patch.object(
                meego_mutate,
                "Client",
                side_effect=lambda host: orig_client(host, opener=Fail500Opener()),
            ),
            contextlib.redirect_stdout(buf),
        ):
            code = meego_mutate.main(
                ["check-comment", "--url", self.URL, "--user-key", "uk_123", "--comment-id", "cmt_500"]
            )
        out = json.loads(buf.getvalue())
        self.assertEqual(code, 1)
        self.assertEqual(out["status"], "uncertain")
        self.assertTrue(out["uncertain"])

    def test_r4_07_check_comment_short_page_with_has_more_and_page_cap_return_uncertain(self) -> None:
        parser = meego_mutate.build_parser()

        # 1. Short page 1 (`len(items) == 1 < 200`) with `has_more: True` MUST continue to page 2!
        class ShortPageHasMoreClient:
            def __init__(self, host: str):
                self.host = host
                self.token = ""
                self.attempts: list[dict] = []
                self.pages_requested: list[str] = []

            def request(self, step: str, path: str, payload=None, *, user_key: str = "", config: bool = False, method: str = ""):
                self.attempts.append({"kind": step, "ok": True, "httpStatus": 200})
                if step == "plugin_token":
                    return {"err_code": 0, "data": {"token": "tok_short"}}
                self.pages_requested.append(path)
                if "page_num=1" in path:
                    return {
                        "err_code": 0,
                        "data": {"items": [{"id": "cmt_other_only_one"}], "has_more": True},
                    }
                return {
                    "err_code": 0,
                    "data": {"items": [{"id": "cmt_on_page_2"}], "has_more": False},
                }

        created_clients: list[ShortPageHasMoreClient] = []

        def make_short_client(host: str):
            c = ShortPageHasMoreClient(host)
            created_clients.append(c)
            return c

        args_short = parser.parse_args(
            ["check-comment", "--url", self.URL, "--user-key", "uk_123", "--comment-id", "cmt_on_page_2"]
        )
        res_short = meego_mutate.run_mutation(args_short, env=self.ENV, client_factory=make_short_client)
        self.assertTrue(res_short["ok"])
        self.assertEqual(res_short["status"], "ok")
        self.assertTrue(res_short["exists"])
        self.assertEqual(len(created_clients[0].pages_requested), 2)

        # 2. Hitting 50-page cap while `has_more` remains True MUST return `uncertain` (NEVER `exists: False`)!
        class NeverEndingClient:
            def __init__(self, host: str):
                self.host = host
                self.token = ""
                self.attempts: list[dict] = []
                self.page_count = 0

            def request(self, step: str, path: str, payload=None, *, user_key: str = "", config: bool = False, method: str = ""):
                self.attempts.append({"kind": step, "ok": True, "httpStatus": 200})
                if step == "plugin_token":
                    return {"err_code": 0, "data": {"token": "tok_cap"}}
                self.page_count += 1
                return {
                    "err_code": 0,
                    "data": {"items": [{"id": f"other_p{self.page_count}"}], "has_more": True},
                }

        cap_clients: list[NeverEndingClient] = []

        def make_cap_client(host: str):
            c = NeverEndingClient(host)
            cap_clients.append(c)
            return c

        args_cap = parser.parse_args(
            ["check-comment", "--url", self.URL, "--user-key", "uk_123", "--comment-id", "cmt_never_found"]
        )
        res_cap = meego_mutate.run_mutation(args_cap, env=self.ENV, client_factory=make_cap_client)
        self.assertEqual(cap_clients[0].page_count, 50)
        self.assertFalse(res_cap["ok"])
        self.assertEqual(res_cap["status"], "uncertain")
        self.assertTrue(res_cap["uncertain"])
        self.assertEqual(res_cap["reason"], "comment_listing_incomplete")
        self.assertNotIn("exists", res_cap)

    def test_r4_07_check_comment_sdk_top_level_pagination_with_array_data(self) -> None:
        parser = meego_mutate.build_parser()

        # Codex R7 exact probe: SDK `ListCommentsResp` has array `data: [...]` + sibling `pagination: {page_num: 1, page_size: 1, total: 2}`!
        class SdkPaginationFoundClient:
            def __init__(self, host: str):
                self.host = host
                self.token = ""
                self.attempts: list[dict] = []
                self.pages: list[str] = []

            def request(self, step: str, path: str, payload=None, *, user_key: str = "", config: bool = False, method: str = ""):
                self.attempts.append({"kind": step, "ok": True, "httpStatus": 200})
                if step == "plugin_token":
                    return {"err_code": 0, "data": {"token": "tok_sdk"}}
                self.pages.append(path)
                if "page_num=1" in path:
                    return {
                        "err_code": 0,
                        "data": [{"id": "c_other"}],
                        "pagination": {"page_num": 1, "page_size": 1, "total": 2},
                    }
                return {
                    "err_code": 0,
                    "data": [{"id": "c_surviving"}],
                    "pagination": {"page_num": 2, "page_size": 1, "total": 2},
                }

        found_clients: list[SdkPaginationFoundClient] = []

        def make_found_client(host: str):
            c = SdkPaginationFoundClient(host)
            found_clients.append(c)
            return c

        args_found = parser.parse_args(
            ["check-comment", "--url", self.URL, "--user-key", "uk_123", "--comment-id", "c_surviving"]
        )
        res_found = meego_mutate.run_mutation(args_found, env=self.ENV, client_factory=make_found_client)
        self.assertEqual(len(found_clients[0].pages), 2)
        self.assertTrue(res_found["ok"])
        self.assertTrue(res_found["exists"])

        # Truncated page 2 (empty array while pagination says total: 2) -> MUST return `uncertain`, NOT `exists: False`!
        class SdkPaginationTruncatedClient:
            def __init__(self, host: str):
                self.host = host
                self.token = ""
                self.attempts: list[dict] = []

            def request(self, step: str, path: str, payload=None, *, user_key: str = "", config: bool = False, method: str = ""):
                self.attempts.append({"kind": step, "ok": True, "httpStatus": 200})
                if step == "plugin_token":
                    return {"err_code": 0, "data": {"token": "tok_sdk2"}}
                if "page_num=1" in path:
                    return {
                        "err_code": 0,
                        "data": [{"id": "c_other"}],
                        "pagination": {"page_num": 1, "page_size": 1, "total": 2},
                    }
                return {
                    "err_code": 0,
                    "data": [],
                    "pagination": {"page_num": 2, "page_size": 1, "total": 2},
                }

        args_trunc = parser.parse_args(
            ["check-comment", "--url", self.URL, "--user-key", "uk_123", "--comment-id", "c_missing"]
        )
        res_trunc = meego_mutate.run_mutation(args_trunc, env=self.ENV, client_factory=SdkPaginationTruncatedClient)
        self.assertFalse(res_trunc["ok"])
        self.assertEqual(res_trunc["status"], "uncertain")
        self.assertTrue(res_trunc["uncertain"])
        self.assertEqual(res_trunc["reason"], "comment_listing_incomplete")

    def test_r8_r4_07_check_comment_tracks_cumulative_received_items_not_page_offset(self) -> None:
        parser = meego_mutate.build_parser()

        # Codex R8 exact probe: page_size=200, total=2; page 1 returns 1 unrelated item, page 2 returns [].
        # Previous formula `(2 - 1) * 200 + 0 = 200 >= 2` falsely declared exhausted/absent!
        class ShortPageLargePageSizeClient:
            def __init__(self, host: str):
                self.host = host
                self.token = ""
                self.attempts: list[dict] = []
                self.pages: list[str] = []

            def request(self, step: str, path: str, payload=None, *, user_key: str = "", config: bool = False, method: str = ""):
                self.attempts.append({"kind": step, "ok": True, "httpStatus": 200})
                if step == "plugin_token":
                    return {"err_code": 0, "data": {"token": "tok_r8"}}
                self.pages.append(path)
                if "page_num=1" in path:
                    return {
                        "err_code": 0,
                        "data": [{"id": "c_other_1"}],
                        "pagination": {"page_num": 1, "page_size": 200, "total": 2},
                    }
                return {
                    "err_code": 0,
                    "data": [],
                    "pagination": {"page_num": 2, "page_size": 200, "total": 2},
                }

        args_short = parser.parse_args(
            ["check-comment", "--url", self.URL, "--user-key", "uk_123", "--comment-id", "c_missing"]
        )
        res_short = meego_mutate.run_mutation(
            args_short, env=self.ENV, client_factory=ShortPageLargePageSizeClient
        )
        self.assertFalse(res_short["ok"])
        self.assertEqual(res_short["status"], "uncertain")
        self.assertTrue(res_short["uncertain"])
        self.assertEqual(res_short["reason"], "comment_listing_incomplete")
        self.assertNotIn("exists", res_short)

        # Duplicate page probe: server ignores page_num and repeats page 1 item on page 2 while total=2 -> uncertain!
        class RepeatedPageClient:
            def __init__(self, host: str):
                self.host = host
                self.token = ""
                self.attempts: list[dict] = []
                self.pages: list[str] = []

            def request(self, step: str, path: str, payload=None, *, user_key: str = "", config: bool = False, method: str = ""):
                self.attempts.append({"kind": step, "ok": True, "httpStatus": 200})
                if step == "plugin_token":
                    return {"err_code": 0, "data": {"token": "tok_r8_dup"}}
                self.pages.append(path)
                return {
                    "err_code": 0,
                    "data": [{"id": "c_other_only"}],
                    "pagination": {"page_num": 1, "page_size": 200, "total": 2},
                }

        dup_clients: list[RepeatedPageClient] = []

        def make_dup_client(host: str):
            c = RepeatedPageClient(host)
            dup_clients.append(c)
            return c

        res_dup = meego_mutate.run_mutation(args_short, env=self.ENV, client_factory=make_dup_client)
        self.assertEqual(len(dup_clients[0].pages), 2)
        self.assertFalse(res_dup["ok"])
        self.assertEqual(res_dup["status"], "uncertain")
        self.assertEqual(res_dup["reason"], "comment_listing_incomplete")

        # Complete cumulative coverage across 2 short pages (1 + 1 == total 2) -> confirmed absent (`exists: False`)!
        class CompleteShortPagesClient:
            def __init__(self, host: str):
                self.host = host
                self.token = ""
                self.attempts: list[dict] = []

            def request(self, step: str, path: str, payload=None, *, user_key: str = "", config: bool = False, method: str = ""):
                self.attempts.append({"kind": step, "ok": True, "httpStatus": 200})
                if step == "plugin_token":
                    return {"err_code": 0, "data": {"token": "tok_r8_ok"}}
                if "page_num=1" in path:
                    return {
                        "err_code": 0,
                        "data": [{"id": "c_other_1"}],
                        "pagination": {"page_num": 1, "page_size": 200, "total": 2},
                    }
                return {
                    "err_code": 0,
                    "data": [{"id": "c_other_2"}],
                    "pagination": {"page_num": 2, "page_size": 200, "total": 2},
                }

        res_ok = meego_mutate.run_mutation(
            args_short, env=self.ENV, client_factory=CompleteShortPagesClient
        )
        self.assertTrue(res_ok["ok"])
        self.assertEqual(res_ok["status"], "ok")
        self.assertFalse(res_ok["exists"])

    def test_r9_r4_07_idless_comment_rows_never_count_toward_coverage_or_establish_absence(self) -> None:
        parser = meego_mutate.build_parser()

        # Codex R9 exact probe: same ID-less comment row returned on 2 pages advertising total=2
        # MUST return `status: "uncertain"` (NEVER `exists: False` / `already_deleted`!).
        class RepeatedIdlessClient:
            def __init__(self, host: str):
                self.host = host
                self.token = ""
                self.attempts: list[dict] = []

            def request(self, step: str, path: str, payload=None, *, user_key: str = "", config: bool = False, method: str = ""):
                self.attempts.append({"kind": step, "ok": True, "httpStatus": 200})
                if step == "plugin_token":
                    return {"err_code": 0, "data": {"token": "tok_r9_idless"}}
                return {
                    "err_code": 0,
                    "data": [{"content": "missing comment id"}],
                    "pagination": {"page_num": 1 if "page_num=1" in path else 2, "page_size": 200, "total": 2},
                }

        args_missing = parser.parse_args(
            ["check-comment", "--url", self.URL, "--user-key", "uk_123", "--comment-id", "c_missing"]
        )
        res_idless = meego_mutate.run_mutation(
            args_missing, env=self.ENV, client_factory=RepeatedIdlessClient
        )
        self.assertFalse(res_idless["ok"])
        self.assertEqual(res_idless["status"], "uncertain")
        self.assertTrue(res_idless["uncertain"])
        self.assertEqual(res_idless["reason"], "comment_listing_incomplete")
        self.assertNotIn("exists", res_idless)

        # Mixed page with 1 valid ID + 1 ID-less row (has_more: False, total: 2) -> STILL uncertain!
        class MixedIdlessClient:
            def __init__(self, host: str):
                self.host = host
                self.token = ""
                self.attempts: list[dict] = []

            def request(self, step: str, path: str, payload=None, *, user_key: str = "", config: bool = False, method: str = ""):
                self.attempts.append({"kind": step, "ok": True, "httpStatus": 200})
                if step == "plugin_token":
                    return {"err_code": 0, "data": {"token": "tok_r9_mix"}}
                return {
                    "err_code": 0,
                    "data": [{"id": "c_other_1"}, {"content": "no id row"}],
                    "pagination": {"page_num": 1, "page_size": 200, "total": 2, "has_more": False},
                }

        res_mixed = meego_mutate.run_mutation(
            args_missing, env=self.ENV, client_factory=MixedIdlessClient
        )
        self.assertFalse(res_mixed["ok"])
        self.assertEqual(res_mixed["status"], "uncertain")
        self.assertTrue(res_mixed["uncertain"])

        # Target IS present alongside an ID-less row -> confirmed `exists: True`!
        args_present = parser.parse_args(
            ["check-comment", "--url", self.URL, "--user-key", "uk_123", "--comment-id", "c_other_1"]
        )
        res_present = meego_mutate.run_mutation(
            args_present, env=self.ENV, client_factory=MixedIdlessClient
        )
        self.assertTrue(res_present["ok"])
        self.assertTrue(res_present["exists"])


if __name__ == "__main__":
    unittest.main()
