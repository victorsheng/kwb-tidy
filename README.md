# kwb-tidy

Keep Chrome clean when AI agents drive it through [Kimi WebBridge](https://www.kimi.com/products/kimi-webbridge) (KWB).

> Unofficial. Not affiliated with, endorsed by, or maintained by Kimi / Moonshot AI.

## The problem

KWB lets agents (Claude Code, Codex, scripts, ...) control your real Chrome. Each task opens its pages in a tab group, and the pages are closed only when the caller explicitly finishes its browser work. When a caller crashes, is interrupted, forgets to clean up, or the KWB daemon restarts, those tabs stay open forever and pile up.

KWB has no idle timeout, and its extension always connects to the default daemon port, so a transparent proxy in front of the daemon is not an option.

## What's inside

Two independent layers. Use either or both.

| Layer | Directory | What it does |
|---|---|---|
| Client libraries + CLI | [`clients/`](clients/) | Node and Python clients that always finish browser work on exit (success, error, Ctrl-C). `kwb-tidy exec <session> -- <cmd>` wraps any command; `kwb-tidy cleanup <session>` closes a session's pages. |
| Companion Chrome extension | [`extension/`](extension/) | Safety net. Closes idle tabs inside tab groups whose title starts with a configured prefix (default `🤖`). Never touches other tabs. Catches orphans the clients can't, e.g. after a daemon restart. |

## The convention that links them

Name agent tab groups with a prefix: pass `group_title: "🤖 <task name>"` on the first `navigate`. The clients add the prefix automatically; the extension only reclaims groups that carry it. Add `[keep]` to a group title to exempt it.

## Quick start

```bash
# wrap any KWB-using command so its tabs are closed when it exits
node clients/node/bin/kwb-tidy.js exec my-task -- python3 my_script.py

# close leftover pages of a session
node clients/node/bin/kwb-tidy.js cleanup my-task
```

Load the extension: `chrome://extensions` → enable Developer mode → **Load unpacked** → select `extension/`.

See [`clients/README.md`](clients/README.md) and [`extension/README.md`](extension/README.md) for details.

## 中文说明

kwb-tidy 是 [Kimi WebBridge](https://www.kimi.com/products/kimi-webbridge)（KWB）的非官方配套工具，用来清理 AI agent 通过 KWB 操作 Chrome 后遗留的标签页。本项目与 Kimi / Moonshot AI 无任何关联。

**问题**：KWB 让 agent（Claude Code、Codex、脚本等）控制你真实的 Chrome，每个任务的页面放在一个标签组里，只有调用方显式结束浏览器工作时才会关闭。调用方崩溃、被中断、忘了清理，或 KWB daemon 重启，这些标签页就会一直留着，越积越多。KWB 没有空闲超时，扩展也固定连接默认端口，没法在 daemon 前面加透明代理。

**组成**（两层相互独立，可单独使用，也可一起用）：

- [`clients/`](clients/)：Node 和 Python 客户端。进程无论正常结束、报错还是按 Ctrl-C 退出，都会结束浏览器工作。`kwb-tidy exec <session> -- <cmd>` 可包装任意命令；`kwb-tidy cleanup <session>` 关闭某个 session 的页面。
- [`extension/`](extension/)：配套 Chrome 扩展，作为兜底。只关闭标题以指定前缀（默认 `🤖`）开头的标签组里的闲置标签页，不碰其他标签页，能清理客户端管不到的残留（例如 daemon 重启后）。

**约定**：agent 的标签组标题加前缀，即首次 `navigate` 时传 `group_title: "🤖 <任务名>"`。客户端会自动加前缀，扩展只回收带前缀的组。标题里带 `[keep]` 的组不会被回收。

用法见上方 Quick start，加载扩展：`chrome://extensions` → 打开开发者模式 → **加载已解压的扩展程序** → 选择 `extension/`。

## License

[MIT](LICENSE)
