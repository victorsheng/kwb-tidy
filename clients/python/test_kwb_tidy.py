"""Unit tests for kwb_tidy using unittest and a local ephemeral http.server."""

from __future__ import annotations

import contextlib
import http.server
import io
import json
import os
import threading
import unittest
from typing import Any, Callable, Optional

import kwb_tidy


class MockDaemon:
    """Ephemeral local HTTP server simulating KWB on 127.0.0.1:0."""

    def __init__(self, handler: Callable[[str, str, Any], tuple[int, dict[str, Any]]]) -> None:
        self.handler = handler
        self.requests: list[dict[str, Any]] = []
        daemon = self

        class RequestHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                self._handle("GET")

            def do_POST(self) -> None:  # noqa: N802
                self._handle("POST")

            def _handle(self, method: str) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length).decode("utf-8") if length > 0 else ""
                body = json.loads(raw) if raw else None
                daemon.requests.append({"method": method, "path": self.path, "body": body})
                status, payload = daemon.handler(method, self.path, body)
                encoded = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), RequestHandler)
        self.port = self._server.server_address[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


class TestPrefixing(unittest.TestCase):
    def setUp(self) -> None:
        self._saved_prefix = os.environ.get("KWB_TIDY_PREFIX")

    def tearDown(self) -> None:
        if self._saved_prefix is None:
            os.environ.pop("KWB_TIDY_PREFIX", None)
        else:
            os.environ["KWB_TIDY_PREFIX"] = self._saved_prefix

    def test_default_prefix_and_idempotency(self) -> None:
        os.environ.pop("KWB_TIDY_PREFIX", None)
        self.assertEqual(kwb_tidy.apply_group_prefix("Research"), "🤖 Research")
        self.assertEqual(kwb_tidy.apply_group_prefix("🤖 Research"), "🤖 Research")
        self.assertEqual(kwb_tidy.apply_group_prefix(""), "")
        self.assertIsNone(kwb_tidy.apply_group_prefix(None))

    def test_env_prefix_override_and_empty(self) -> None:
        os.environ["KWB_TIDY_PREFIX"] = "[bot] "
        self.assertEqual(kwb_tidy.apply_group_prefix("Docs"), "[bot] Docs")
        self.assertEqual(kwb_tidy.apply_group_prefix("[bot] Docs"), "[bot] Docs")

        os.environ["KWB_TIDY_PREFIX"] = ""
        self.assertEqual(kwb_tidy.apply_group_prefix("Plain"), "Plain")

    def test_navigate_applies_prefix_and_records_work_id(self) -> None:
        os.environ.pop("KWB_TIDY_PREFIX", None)

        def handler(method: str, path: str, body: Any):
            if body and body.get("action") == "navigate":
                return 200, {
                    "ok": True,
                    "data": {
                        "success": True,
                        "url": body["args"]["url"],
                        "tabId": 1,
                        "workId": "w-py-1",
                    },
                }
            return 200, {"ok": True, "data": {}}

        daemon = MockDaemon(handler)
        try:
            client = kwb_tidy.KwbClient(
                "py-prefix", url=daemon.base_url, group_title="Search"
            )
            client.navigate("https://example.com/1", new_tab=True)
            client.navigate("https://example.com/2", new_tab=True)
            client.navigate(
                "https://example.com/3", new_tab=True, group_title="🤖 Already"
            )

            self.assertEqual(client.work_id, "w-py-1")
            self.assertEqual(daemon.requests[0]["body"]["session"], "py-prefix")
            self.assertEqual(
                daemon.requests[0]["body"]["args"]["group_title"], "🤖 Search"
            )
            self.assertNotIn("group_title", daemon.requests[1]["body"]["args"])
            self.assertEqual(
                daemon.requests[2]["body"]["args"]["group_title"], "🤖 Already"
            )
        finally:
            daemon.close()


class TestStatusAndEnv(unittest.TestCase):
    def setUp(self) -> None:
        self._saved_url = os.environ.get("KWB_URL")

    def tearDown(self) -> None:
        if self._saved_url is None:
            os.environ.pop("KWB_URL", None)
        else:
            os.environ["KWB_URL"] = self._saved_url

    def test_status_uses_kwb_url_env(self) -> None:
        def handler(method: str, path: str, body: Any):
            self.assertEqual(method, "GET")
            self.assertEqual(path, "/status")
            return 200, {"status": "running", "capabilities": {"tab_lifecycle": 1}}

        daemon = MockDaemon(handler)
        try:
            os.environ["KWB_URL"] = daemon.base_url
            info = kwb_tidy.get_status()
            self.assertEqual(info["capabilities"]["tab_lifecycle"], 1)

            client = kwb_tidy.KwbClient("py-status")
            self.assertEqual(client.status()["status"], "running")
        finally:
            daemon.close()


class TestCleanupFallbackChain(unittest.TestCase):
    def test_tier1_finish_browser_work_with_recorded_work_id(self) -> None:
        def handler(method: str, path: str, body: Any):
            action = body["action"]
            if action == "navigate":
                return 200, {"ok": True, "data": {"success": True, "workId": "w-1"}}
            if action == "finish_browser_work":
                return 200, {
                    "ok": True,
                    "data": {"success": True, "closed": 2, "closedTabIds": [1, 2]},
                }
            raise AssertionError(f"Unexpected action: {action}")

        daemon = MockDaemon(handler)
        try:
            client = kwb_tidy.KwbClient("py-t1", url=daemon.base_url)
            client.navigate("https://example.com", new_tab=True)
            res = client.cleanup()

            self.assertTrue(res["ok"])
            self.assertEqual(res["method"], "finish_browser_work")
            self.assertEqual(res["closed"], 2)
            self.assertIsNone(client.work_id)
            self.assertEqual(
                [r["body"]["action"] for r in daemon.requests],
                ["navigate", "finish_browser_work"],
            )
            self.assertEqual(daemon.requests[1]["body"]["args"], {"workId": "w-1"})
        finally:
            daemon.close()

    def test_tier2_list_tabs_then_finish_browser_work(self) -> None:
        def handler(method: str, path: str, body: Any):
            action = body["action"]
            if action == "list_tabs":
                return 200, {
                    "ok": True,
                    "data": {"success": True, "workId": "w-list", "tabs": []},
                }
            if action == "finish_browser_work":
                return 200, {"ok": True, "data": {"success": True, "closed": 1}}
            raise AssertionError(f"Unexpected action: {action}")

        daemon = MockDaemon(handler)
        try:
            client = kwb_tidy.KwbClient("py-t2", url=daemon.base_url)
            res = client.cleanup()

            self.assertTrue(res["ok"])
            self.assertEqual(res["method"], "finish_browser_work")
            self.assertTrue(res["via_list_tabs"])
            self.assertEqual(res["closed"], 1)
            self.assertEqual(
                [r["body"]["action"] for r in daemon.requests],
                ["list_tabs", "finish_browser_work"],
            )
            self.assertEqual(daemon.requests[1]["body"]["args"], {"workId": "w-list"})
        finally:
            daemon.close()

    def test_tier2_recovery_when_cached_work_id_fails(self) -> None:
        def handler(method: str, path: str, body: Any):
            action = body["action"]
            if action == "navigate":
                return 200, {"ok": True, "data": {"success": True, "workId": "w-old"}}
            if action == "finish_browser_work" and body["args"]["workId"] == "w-old":
                return 400, {
                    "ok": False,
                    "error": {"code": "stale_work_id", "message": "stale"},
                }
            if action == "list_tabs":
                return 200, {
                    "ok": True,
                    "data": {"success": True, "tabs": [{"tabId": 9, "workId": "w-new"}]},
                }
            if action == "finish_browser_work" and body["args"]["workId"] == "w-new":
                return 200, {"ok": True, "data": {"success": True, "closed": 1}}
            raise AssertionError(f"Unexpected action: {action}")

        daemon = MockDaemon(handler)
        try:
            client = kwb_tidy.KwbClient("py-t2-rec", url=daemon.base_url)
            client.navigate("https://example.com")
            res = client.cleanup()

            self.assertTrue(res["ok"])
            self.assertEqual(res["work_id"], "w-new")
            self.assertEqual(
                [r["body"]["action"] for r in daemon.requests],
                ["navigate", "finish_browser_work", "list_tabs", "finish_browser_work"],
            )
        finally:
            daemon.close()

    def test_tier3_close_session_explicit_fallback(self) -> None:
        def handler(method: str, path: str, body: Any):
            action = body["action"]
            if action == "navigate":
                return 200, {"ok": True, "data": {"success": True, "workId": "w-bad"}}
            if action == "finish_browser_work":
                return 500, {
                    "ok": False,
                    "error": {"code": "unsupported", "message": "no lifecycle"},
                }
            if action == "list_tabs":
                return 200, {"ok": True, "data": {"success": True, "tabs": []}}
            if action == "close_session":
                return 200, {"ok": True, "data": {"success": True, "closed": 3}}
            raise AssertionError(f"Unexpected action: {action}")

        daemon = MockDaemon(handler)
        try:
            client = kwb_tidy.KwbClient("py-t3", url=daemon.base_url)
            client.navigate("https://example.com")
            res = client.cleanup()

            self.assertTrue(res["ok"])
            self.assertEqual(res["method"], "close_session")
            self.assertEqual(res["closed"], 3)
            self.assertEqual(
                [r["body"]["action"] for r in daemon.requests],
                ["navigate", "finish_browser_work", "list_tabs", "close_session"],
            )
            self.assertEqual(
                daemon.requests[3]["body"]["args"], {"mode": "explicit"}
            )
        finally:
            daemon.close()

    def test_all_tiers_fail_warns_stderr_and_does_not_raise(self) -> None:
        def handler(method: str, path: str, body: Any):
            return 500, {
                "ok": False,
                "error": {"code": "extension_not_connected", "message": "offline"},
            }

        daemon = MockDaemon(handler)
        stderr_buf = io.StringIO()
        try:
            client = kwb_tidy.KwbClient("py-fail", url=daemon.base_url)
            with contextlib.redirect_stderr(stderr_buf):
                res = client.cleanup()

            self.assertFalse(res["ok"])
            self.assertEqual(res["method"], "failed")
            self.assertEqual(res["closed"], 0)
            self.assertIsInstance(res["error"], kwb_tidy.KwbError)
            self.assertIn('cleanup failed for session "py-fail"', stderr_buf.getvalue())
        finally:
            daemon.close()


class TestSessionContextManager(unittest.TestCase):
    def setUp(self) -> None:
        def handler(method: str, path: str, body: Any):
            action = body["action"]
            if action == "navigate":
                return 200, {"ok": True, "data": {"success": True, "workId": "w-ctx"}}
            if action == "finish_browser_work":
                return 200, {"ok": True, "data": {"success": True, "closed": 1}}
            if action == "list_tabs":
                return 200, {"ok": True, "data": {"success": True, "tabs": []}}
            if action == "close_session":
                return 200, {"ok": True, "data": {"success": True, "closed": 1}}
            return 200, {"ok": True, "data": {}}

        self.daemon = MockDaemon(handler)

    def tearDown(self) -> None:
        self.daemon.close()

    def test_normal_exit_cleans_up_and_prefixes_group_title(self) -> None:
        with kwb_tidy.session(
            "ctx-ok", group_title="Report", url=self.daemon.base_url
        ) as client:
            client.navigate("https://example.com", new_tab=True)

        self.assertEqual(
            [r["body"]["action"] for r in self.daemon.requests],
            ["navigate", "finish_browser_work"],
        )
        self.assertEqual(
            self.daemon.requests[0]["body"]["args"]["group_title"], "🤖 Report"
        )

    def test_exception_still_cleans_up(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "boom"):
            with kwb_tidy.session("ctx-err", url=self.daemon.base_url) as client:
                client.navigate("https://example.com")
                raise RuntimeError("boom")

        self.assertEqual(
            [r["body"]["action"] for r in self.daemon.requests],
            ["navigate", "finish_browser_work"],
        )

    def test_keyboard_interrupt_still_cleans_up(self) -> None:
        with self.assertRaises(KeyboardInterrupt):
            with kwb_tidy.session("ctx-kb", url=self.daemon.base_url) as client:
                client.navigate("https://example.com")
                raise KeyboardInterrupt()

        self.assertEqual(
            [r["body"]["action"] for r in self.daemon.requests],
            ["navigate", "finish_browser_work"],
        )

    def test_keep_true_skips_cleanup(self) -> None:
        with kwb_tidy.session(
            "ctx-keep", keep=True, url=self.daemon.base_url
        ) as client:
            client.navigate("https://example.com")

        self.assertEqual(
            [r["body"]["action"] for r in self.daemon.requests],
            ["navigate"],
        )


if __name__ == "__main__":
    unittest.main()
