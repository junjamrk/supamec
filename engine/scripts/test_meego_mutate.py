from __future__ import annotations

import sys
import unittest
from pathlib import Path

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
        self.assertEqual(res["reason"], "missing_comment_id_receipt")


if __name__ == "__main__":
    unittest.main()
