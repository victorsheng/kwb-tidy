# kwb-tidy Clients & CLI

> **Unofficial project** — `kwb-tidy` is an independent community toolkit and is **not affiliated with, endorsed by, or maintained by Kimi or Moonshot AI**.

Zero-dependency Node.js and Python clients plus a CLI wrapper for Kimi WebBridge (KWB) that guarantee browser tab cleanup when tasks finish, fail, or receive termination signals.

## Why `kwb-tidy`?

By default, KWB does not automatically close task-created tabs when a script exits, throws an exception, or gets interrupted by `Ctrl-C` / `SIGTERM`. Over repeated runs, orphaned tab groups pile up in your browser.

`kwb-tidy` wraps session lifecycle management so that:

- Cleanup always runs on normal completion, uncaught errors, and signals (`SIGINT` / `SIGTERM` in Node & CLI, `KeyboardInterrupt` in Python) unless `keep` is explicitly enabled.
- Cleanup follows a 3-tier fallback chain and never closes borrowed or pre-existing user tabs:
  1. `finish_browser_work({ workId })` using the `workId` captured from `navigate` (or earlier responses).
  2. `list_tabs({})` to recover a `workId`, then `finish_browser_work({ workId })`.
  3. `close_session({ mode: "explicit" })` as a final fallback.
- Cleanup errors are logged to `stderr` as warnings and never mask your task's return value or exception.

## Tab Group Prefix Convention (`🤖 `)

To cooperate with the companion browser extension, `navigate()` automatically prepends a prefix to `group_title` (default: `🤖 `):

- Existing prefixes are not duplicated (`"🤖 Research"` stays `"🤖 Research"`).
- Override the prefix via the `KWB_TIDY_PREFIX` environment variable (set `KWB_TIDY_PREFIX=""` to disable).
- Override the daemon URL via `KWB_URL` (default: `http://127.0.0.1:10086`).

---

## Node.js Client (`clients/node`)

Requires Node.js ≥ 18 (ES modules, built-in `fetch`, zero runtime dependencies).

### `withSession` (recommended)

```js
import { withSession } from './node/kwb.js';

await withSession(
  'docs-check',
  async (client) => {
    await client.navigate('https://example.com', { newTab: true });
    const page = await client.command('read_page', {});
    console.log(page.text);
  },
  {
    groupTitle: 'Docs check', // sent as "🤖 Docs check" on first navigate
    // keep: true,            // uncomment to leave tabs open for inspection
  },
);
```

`withSession` registers `SIGINT` / `SIGTERM` handlers that run `cleanup()` before exiting with code `130` / `143`, and removes the listeners when the callback settles.

### `KwbClient`

```js
import { KwbClient } from './node/kwb.js';

const client = new KwbClient('manual-task', {
  // url: 'http://127.0.0.1:10086', // defaults to KWB_URL or http://127.0.0.1:10086
});

try {
  await client.navigate('https://example.com', {
    newTab: true,
    groupTitle: 'Manual check',
  });
  await client.command('snapshot', { format: 'aria' });
} finally {
  await client.cleanup();
}
```

### CLI (`kwb-tidy`)

```bash
# Check daemon status and capabilities.tab_lifecycle
node clients/node/bin/kwb-tidy.js status

# Clean up one or more sessions and report closed tab counts
node clients/node/bin/kwb-tidy.js cleanup research-1 research-2

# Run any command with KIMI_WEBBRIDGE_SESSION set and guaranteed cleanup on exit/failure/signal
node clients/node/bin/kwb-tidy.js exec my-task -- node my-script.js

# Keep tabs open after the command finishes
node clients/node/bin/kwb-tidy.js exec my-task --keep -- node my-script.js
```

`exec` inherits `stdio`, passes `KIMI_WEBBRIDGE_SESSION=<session>` to the child process, runs cleanup regardless of child exit status or signal interruption (unless `--keep`), and forwards the child's exit code.

---

## Python Client (`clients/python`)

Single-file module `kwb_tidy.py`, standard library only, Python ≥ 3.9.

### `session` context manager (recommended)

```python
from kwb_tidy import session

with session("docs-check", group_title="Docs check") as client:
    client.navigate("https://example.com", new_tab=True)
    page = client.command("read_page", {})
    print(page.get("text", ""))
```

Pass `keep=True` to skip cleanup on exit. Cleanup runs in `__exit__`, including on exceptions and `KeyboardInterrupt`.

### `KwbClient`

```python
from kwb_tidy import KwbClient

client = KwbClient("manual-task")
try:
    client.navigate("https://example.com", new_tab=True, group_title="Manual check")
    snap = client.command("snapshot", {"format": "aria"})
finally:
    client.cleanup()
```

---

## Running Tests

All tests use ephemeral local mock HTTP servers on `127.0.0.1:0` and never connect to port `10086`.

```bash
# Node.js tests
npm --prefix clients/node test

# Python tests
python3 -m unittest discover -s clients/python -v
```

---

## 简短中文说明

本项目为非官方社区工具，与 Kimi / Moonshot AI 无关。KWB 在任务结束、抛错或被信号中断时不会自动关页；`kwb-tidy` 提供零依赖的 Node / Python 客户端与 CLI：

- 自动为 `group_title` 添加 `🤖 ` 前缀（可通过 `KWB_TIDY_PREFIX` 修改，已带前缀不重复添加），便于与配套浏览器扩展识别自动化标签组。
- 结束时按 `finish_browser_work(workId)` → `list_tabs` 取 `workId` 再 `finish_browser_work` → `close_session({mode: "explicit"})` 三级兜底收尾，保留借用页与用户已有页；失败仅输出 stderr 警告、不抛出异常。
- 通过 `KWB_URL` 覆盖 daemon 地址（默认 `http://127.0.0.1:10086`）。
