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
| Companion Chrome extension | [`extension/`](extension/) | Safety net. Automatically detects KWB tab groups (without requiring a title prefix) and also matches configured prefixes (default `🤖`, `agent:`), closing idle tabs inside them. Catches orphans the clients can't, e.g. after a daemon restart. |

## How the extension recognizes groups

- **Auto-detect (default on)**: tracks tabs placed into a tab group within 5 seconds of creation ("group-born" tabs) and polls `chrome.debugger.getTargets()` over ~15 seconds for `attached: true`. Requires the `debugger` permission strictly for read-only `getTargets()` calls — it never calls `attach()`. For auto-detected custom-titled groups, only group-born tabs are reclaimed; existing tabs dragged in by the user are never closed, and tabs moved out of the group stop being managed. Also recognizes KWB's default `agent:` title prefix even on saved configs that only contain `🤖`.
- **Title prefix**: pass `group_title: "🤖 <task name>"` on the first `navigate` (done automatically by `clients/`). Prefix-matched groups remain tracked even across browser restarts.
- **Exemptions**: add `[keep]` to any group title to prevent reclamation.

Known extension limits: groups existing before install and custom-titled groups after a browser restart cannot be auto-detected; other automation tools that similarly create grouped tabs and attach via `chrome.debugger` may be auto-detected; when KWB itself closes pages it may leave a Saved Tab Group chip on the bookmarks bar, which extensions cannot delete. See [`extension/README.md`](extension/README.md) for full details.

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
- [`extension/`](extension/)：配套 Chrome 扩展，作为兜底。默认开启自动识别（不依赖标题前缀），同时支持标题前缀（默认 `🤖`、`agent:`），回收其中闲置标签页，能清理客户端管不到的残留（例如 daemon 重启后）。

**扩展识别方式、权限与限制**：

- **识别方式**：（1）**前缀匹配**（默认 `🤖`、`agent:`），`clients/` 会自动加 `🤖` 前缀；（2）**自动识别**（`autoDetect`，默认开启）：监控创建后 5 秒内进入标签组的「组内新生标签」，入组后约 15 秒内多次调用 `chrome.debugger.getTargets()`，若该标签 `attached` 为 true 即标记为 KWB 组；同时对只保存了 `🤖` 的旧配置也自动识别 `agent:`。自动识别的自定义标题组**只回收组内新生标签**，用户后来拖进去的已有标签绝不关闭，移出该组后不再受管。任何标题含 `[keep]` 的组都不会被回收。
- **为何需要 `debugger` 权限**：只用于只读调用 `chrome.debugger.getTargets()` 观察标签是否被附着，绝不调用 `chrome.debugger.attach()`，也不接触页面内容。
- **限制**：安装前已存在的组、浏览器重启后自定义标题的组识别不到（记录存在 `chrome.storage.session`，如需跨重启持续识别请加前缀）；其他同样建组并附着的自动化工具可能被误认；KWB 自己关闭页面时可能在书签栏留下已保存标签组色块，扩展无法删除。

用法见上方 Quick start，加载扩展：`chrome://extensions` → 打开开发者模式 → **加载已解压的扩展程序** → 选择 `extension/`。

## License

[MIT](LICENSE)
