"""Zero-dependency Python client for Kimi WebBridge (KWB) with automatic cleanup.

Unofficial client; not affiliated with Kimi / Moonshot AI.
Requires Python >= 3.9 (standard library only).
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Optional

DEFAULT_URL = "http://127.0.0.1:10086"
DEFAULT_PREFIX = "🤖 "
DEFAULT_TIMEOUT = 30.0

_LOCAL_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


class KwbError(Exception):
    """Structured error raised when a KWB daemon call fails."""

    def __init__(
        self,
        message: str,
        *,
        code: Optional[str] = None,
        status: Optional[int] = None,
        action: Optional[str] = None,
        session: Optional[str] = None,
        details: Any = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status = status
        self.action = action
        self.session = session
        self.details = details


def resolve_base_url(url: Optional[str] = None) -> str:
    """Resolve the daemon base URL from argument, KWB_URL env var, or default."""
    raw = url or os.environ.get("KWB_URL") or DEFAULT_URL
    return str(raw).rstrip("/")


def resolve_prefix(prefix: Optional[str] = None) -> str:
    """Resolve the tab-group title prefix from argument, KWB_TIDY_PREFIX, or default."""
    if prefix is not None:
        return str(prefix)
    if "KWB_TIDY_PREFIX" in os.environ:
        return os.environ["KWB_TIDY_PREFIX"]
    return DEFAULT_PREFIX


def apply_group_prefix(
    title: Optional[str], prefix: Optional[str] = None
) -> Optional[str]:
    """Prepend the configured prefix to a tab-group title if not already present."""
    if title is None or title == "":
        return title
    text = str(title)
    resolved = resolve_prefix(prefix)
    if not resolved or text.startswith(resolved):
        return text
    return f"{resolved}{text}"


def _open_url(request: urllib.request.Request, timeout: float):
    """Open URL, bypassing system proxies for loopback addresses."""
    host = urllib.parse.urlparse(request.full_url).hostname
    if host in _LOCAL_HOSTS:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        return opener.open(request, timeout=timeout)
    return urllib.request.urlopen(request, timeout=timeout)


def _count_closed(data: Any) -> int:
    if not isinstance(data, dict):
        return 0
    closed = data.get("closed")
    if isinstance(closed, int) and not isinstance(closed, bool):
        return closed
    closed_ids = data.get("closedTabIds")
    if isinstance(closed_ids, list):
        return len(closed_ids)
    return 0


def _extract_work_id(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return None
    work_id = data.get("workId")
    if isinstance(work_id, str) and work_id:
        return work_id
    tabs = data.get("tabs")
    if isinstance(tabs, list):
        for tab in tabs:
            if isinstance(tab, dict):
                tab_work_id = tab.get("workId")
                if isinstance(tab_work_id, str) and tab_work_id:
                    return tab_work_id
    return None


def get_status(url: Optional[str] = None, timeout: float = DEFAULT_TIMEOUT) -> dict[str, Any]:
    """Query GET /status on the KWB daemon."""
    base_url = resolve_base_url(url)
    endpoint = f"{base_url}/status"
    req = urllib.request.Request(endpoint, method="GET")

    try:
        with _open_url(req, timeout=timeout) as resp:
            status_code = resp.status
            raw_text = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as err:
        raw_text = err.read().decode("utf-8", errors="replace")
        try:
            payload = json.loads(raw_text) if raw_text else {}
        except json.JSONDecodeError:
            payload = None
        err_msg = None
        err_code = "http_error"
        if isinstance(payload, dict) and isinstance(payload.get("error"), dict):
            err_msg = payload["error"].get("message")
            err_code = payload["error"].get("code") or err_code
        raise KwbError(
            err_msg or f"GET /status failed with HTTP {err.code}",
            code=err_code,
            status=err.code,
            details=payload if payload is not None else raw_text[:200],
        ) from err
    except (urllib.error.URLError, TimeoutError, OSError) as err:
        raise KwbError(
            f"Failed to reach KWB daemon at {endpoint}: {err}",
            code="network_error",
            details=err,
        ) from err

    try:
        payload = json.loads(raw_text) if raw_text else {}
    except json.JSONDecodeError as err:
        raise KwbError(
            f"Invalid JSON from {endpoint} (HTTP {status_code})",
            code="invalid_json",
            status=status_code,
            details=raw_text[:200],
        ) from err

    return payload


class KwbClient:
    """Session-scoped client for Kimi WebBridge."""

    def __init__(
        self,
        session: str,
        url: Optional[str] = None,
        *,
        prefix: Optional[str] = None,
        group_title: Optional[str] = None,
        timeout: float = DEFAULT_TIMEOUT,
    ) -> None:
        if not isinstance(session, str) or not session.strip():
            raise ValueError("session must be a non-empty string")
        self.session = session
        self.url = resolve_base_url(url)
        self._prefix = prefix
        self.group_title = group_title
        self.timeout = timeout
        self.work_id: Optional[str] = None
        self._navigated = False

    def status(self) -> dict[str, Any]:
        """Fetch daemon status (GET /status)."""
        return get_status(url=self.url, timeout=self.timeout)

    def command(self, action: str, args: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        """Send a command to POST /command with session as a top-level field."""
        if not isinstance(action, str) or not action.strip():
            raise ValueError("action must be a non-empty string")

        endpoint = f"{self.url}/command"
        body = json.dumps(
            {
                "action": action,
                "args": args if args is not None else {},
                "session": self.session,
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            endpoint,
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )

        status_code: Optional[int] = None
        try:
            with _open_url(req, timeout=self.timeout) as resp:
                status_code = resp.status
                raw_text = resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as err:
            status_code = err.code
            raw_text = err.read().decode("utf-8", errors="replace")
            try:
                payload = json.loads(raw_text) if raw_text else None
            except json.JSONDecodeError:
                payload = None
            err_obj = payload.get("error") if isinstance(payload, dict) else None
            if isinstance(err_obj, dict):
                msg = err_obj.get("message")
                code = err_obj.get("code") or "command_error"
            elif isinstance(err_obj, str):
                msg = err_obj
                code = "command_error"
            else:
                msg = None
                code = "http_error"
            raise KwbError(
                msg or f'KWB command "{action}" failed (HTTP {status_code})',
                code=code,
                status=status_code,
                action=action,
                session=self.session,
                details=payload if payload is not None else raw_text[:200],
            ) from err
        except (urllib.error.URLError, TimeoutError, OSError) as err:
            raise KwbError(
                f'KWB command "{action}" failed to reach {endpoint}: {err}',
                code="network_error",
                action=action,
                session=self.session,
                details=err,
            ) from err

        try:
            payload = json.loads(raw_text) if raw_text else None
        except json.JSONDecodeError as err:
            raise KwbError(
                f'KWB command "{action}" returned invalid JSON (HTTP {status_code})',
                code="invalid_json",
                status=status_code,
                action=action,
                session=self.session,
                details=raw_text[:200],
            ) from err

        if not isinstance(payload, dict) or payload.get("ok") is not True:
            err_obj = payload.get("error") if isinstance(payload, dict) else None
            if isinstance(err_obj, dict):
                msg = err_obj.get("message")
                code = err_obj.get("code") or "command_error"
            elif isinstance(err_obj, str):
                msg = err_obj
                code = "command_error"
            else:
                msg = None
                code = "command_error"
            raise KwbError(
                msg or f'KWB command "{action}" failed (HTTP {status_code})',
                code=code,
                status=status_code,
                action=action,
                session=self.session,
                details=payload,
            )

        data = payload.get("data")
        if data is None:
            data = {}
        found_work_id = _extract_work_id(data)
        if not self.work_id and found_work_id:
            self.work_id = found_work_id
        return data

    def navigate(
        self,
        url: str,
        *,
        new_tab: Optional[bool] = None,
        group_title: Optional[str] = None,
        **extra: Any,
    ) -> dict[str, Any]:
        """Navigate to a URL, auto-prefixing group_title and recording initial work_id."""
        args: dict[str, Any] = dict(extra)
        args["url"] = url

        if new_tab is not None:
            args["newTab"] = bool(new_tab)

        raw_title = group_title
        if raw_title is None and "groupTitle" in args:
            raw_title = args.pop("groupTitle")
        if raw_title is None and not self._navigated:
            raw_title = self.group_title

        if raw_title is not None and raw_title != "":
            args["group_title"] = apply_group_prefix(raw_title, self._prefix)

        data = self.command("navigate", args)
        self._navigated = True

        found_work_id = _extract_work_id(data)
        if not self.work_id and found_work_id:
            self.work_id = found_work_id
        return data

    def cleanup(self) -> dict[str, Any]:
        """Clean up task-created tabs using a 3-tier fallback chain.

        1. finish_browser_work({workId}) using recorded work_id
        2. list_tabs({}) to discover workId, then finish_browser_work({workId})
        3. close_session({mode: "explicit"})

        Never raises; writes a warning to stderr if all tiers fail.
        """
        last_error: Optional[Exception] = None
        tried_work_id: Optional[str] = None

        # Tier 1: finish_browser_work with already-recorded work_id
        if self.work_id:
            tried_work_id = self.work_id
            try:
                data = self.command("finish_browser_work", {"workId": tried_work_id})
                if data.get("success") is not False:
                    self.work_id = None
                    return {
                        "ok": True,
                        "method": "finish_browser_work",
                        "work_id": tried_work_id,
                        "closed": _count_closed(data),
                        "data": data,
                    }
                last_error = KwbError(
                    "finish_browser_work reported success=false",
                    code="finish_unsuccessful",
                    action="finish_browser_work",
                    session=self.session,
                    details=data,
                )
            except Exception as err:  # noqa: BLE001
                last_error = err

        # Tier 2: discover workId via list_tabs, then finish_browser_work
        try:
            list_data = self.command("list_tabs", {})
            discovered_work_id = _extract_work_id(list_data)
            if discovered_work_id and discovered_work_id != tried_work_id:
                data = self.command(
                    "finish_browser_work", {"workId": discovered_work_id}
                )
                if data.get("success") is not False:
                    self.work_id = None
                    return {
                        "ok": True,
                        "method": "finish_browser_work",
                        "via_list_tabs": True,
                        "work_id": discovered_work_id,
                        "closed": _count_closed(data),
                        "data": data,
                    }
                last_error = KwbError(
                    "finish_browser_work reported success=false",
                    code="finish_unsuccessful",
                    action="finish_browser_work",
                    session=self.session,
                    details=data,
                )
        except Exception as err:  # noqa: BLE001
            last_error = err

        # Tier 3: explicit close_session fallback
        try:
            data = self.command("close_session", {"mode": "explicit"})
            if data.get("success") is not False:
                self.work_id = None
                return {
                    "ok": True,
                    "method": "close_session",
                    "closed": _count_closed(data),
                    "data": data,
                }
            last_error = KwbError(
                "close_session reported success=false",
                code="close_session_unsuccessful",
                action="close_session",
                session=self.session,
                details=data,
            )
        except Exception as err:  # noqa: BLE001
            last_error = err

        reason = str(last_error) if last_error is not None else "unknown error"
        sys.stderr.write(
            f'[kwb-tidy] Warning: cleanup failed for session "{self.session}": {reason}\n'
        )
        return {
            "ok": False,
            "method": "failed",
            "closed": 0,
            "error": last_error,
        }


class _SessionContext:
    """Context manager guaranteeing KwbClient.cleanup() on exit (including KeyboardInterrupt)."""

    def __init__(
        self,
        name: str,
        keep: bool = False,
        group_title: Optional[str] = None,
        *,
        url: Optional[str] = None,
        prefix: Optional[str] = None,
        timeout: float = DEFAULT_TIMEOUT,
    ) -> None:
        self._keep = keep
        self._client = KwbClient(
            name,
            url=url,
            prefix=prefix,
            group_title=group_title,
            timeout=timeout,
        )

    def __enter__(self) -> KwbClient:
        return self._client

    def __exit__(self, exc_type, exc_val, exc_tb) -> bool:
        if not self._keep:
            self._client.cleanup()
        return False


def session(
    name: str,
    keep: bool = False,
    group_title: Optional[str] = None,
    *,
    url: Optional[str] = None,
    prefix: Optional[str] = None,
    timeout: float = DEFAULT_TIMEOUT,
) -> _SessionContext:
    """Context manager yielding a KwbClient that always cleans up on exit unless keep=True."""
    return _SessionContext(
        name,
        keep=keep,
        group_title=group_title,
        url=url,
        prefix=prefix,
        timeout=timeout,
    )
