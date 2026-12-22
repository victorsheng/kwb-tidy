# KWB Tidy extension (unofficial)

A small Chrome MV3 extension that closes **idle tabs inside KWB and prefixed tab groups**.
It is an independent, unofficial companion for tools that drive your real Chrome
via a local bridge such as Kimi WebBridge (KWB). It is **not affiliated with or
endorsed by Kimi / Moonshot**. It does not talk to KWB; it only watches Chrome tabs.

Why: if a caller crashes, forgets to clean up, or the daemon restarts, the pages it
opened stay in Chrome forever. This extension reclaims them automatically.

## Install

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this `extension/` directory.
3. Open the extension's **Options** page to adjust settings.

## How it works

Tab groups are recognized in two ways (both respect `[keep]`):

- **Title prefix (`prefix`)**: a tab group is managed if its title starts with any
  configured prefix (default `🤖` and `agent:`). All tabs inside a prefix-matched
  group are managed.
- **Auto-detect (`auto`, enabled by default)**: works without requiring a title prefix:
  - Always recognizes KWB's default `agent:` title prefix even on previously saved
    configs that only list `🤖`.
  - Recognizes KWB groups with **any custom title**: when a tab enters a tab group
    within 5 seconds of creation ("group-born" tab), KWB Tidy polls
    `chrome.debugger.getTargets()` over the next ~15 seconds; if that tab shows
    `attached: true`, the group is marked as a KWB group.
  - For auto-detected custom-titled groups, **only** group-born tabs are reclaimed.
    Existing tabs that you later drag into the group are never closed, and moving a
    tab out of the group stops managing it. DevTools attached to an existing tab
    alone will not trigger auto-detection.
- A group title containing `[keep]` (case-insensitive) is never reclaimed, regardless
  of whether it was recognized by prefix or auto-detection. Tabs outside matching
  groups are never touched.
- Last-activity time and auto-detection records are persisted in
  `chrome.storage.session` (surviving service worker restarts within a browser
  session). On startup, managed tabs with no activity record start counting from "now".
- An alarm runs every minute. Managed tabs idle longer than `idleMinutes` are closed
  (ungrouped first, then removed, to avoid leftover Saved Tab Group chips), except:
  pinned tabs, audible tabs, the active tab of the focused window, and any tab whose
  closing would empty its window.
- The popup lists managed groups with their recognition source (`prefix` / `auto`)
  and per-tab idle minutes, offers "Reclaim idle tabs now" and Pause/Resume, and
  shows the last 50 reclaim records.

## Why the `debugger` permission is needed

The `debugger` permission is used **strictly read-only** to call
`chrome.debugger.getTargets()` and check whether another tool (such as KWB) has
attached to a newly created grouped tab. KWB Tidy **never** calls
`chrome.debugger.attach()` and never inspects or modifies page contents.

## Configuration (Options page)

| Setting | Default | Meaning |
|---|---|---|
| Prefixes | `🤖`, `agent:` | One per line; a group matches if its title starts with any |
| Auto-detect | on | Automatically detect KWB tab groups without a title prefix (and recognize `agent:` even on older saved configs) |
| Idle minutes | 30 | Idle time before a tab is closed |
| Dry run | off | Only log what would be closed |
| Paused | off | Disable the automatic sweep (manual button still works) |

## Using with KWB

With auto-detect enabled, KWB tab groups are picked up automatically even with custom
titles (and `agent:<session>` titles). For persistence across browser restarts, you
can still set `group_title` to `🤖 <task name>`. Add `[keep]` to any group title to
protect it.

## Known limitations

- **Pre-existing and post-restart custom-titled groups**: auto-detection state is
  stored in `chrome.storage.session`. Groups created before the extension was
  installed, and custom-titled groups surviving a browser restart, cannot be
  auto-detected; use a configured prefix (e.g. `🤖`) if you need them tracked across
  restarts.
- **Other automation tools**: other extensions or tools that similarly create a tab,
  group it within 5 seconds, and attach via `chrome.debugger` may also be
  auto-detected.
- **Leftover Saved Tab Group chips from KWB**: when KWB Tidy closes a tab, it calls
  `ungroup` before `remove` to avoid leaving a chip behind. However, when **KWB
  itself** closes its pages, Chrome may still leave a Saved Tab Group chip on the
  bookmarks bar; extensions cannot delete Saved Tab Groups.
- Only tab events are visible; commands running inside KWB are not. A long
  background operation that produces no page events may be judged idle. Use
  `idleMinutes` >= 30.
- Not verified in a real browser by the author of this scaffold; load it and try
  dry-run mode first.

## Tests

`npm test` (Node built-in test runner, zero dependencies) covers the pure policy in
`src/policy.js` and an end-to-end event-flow test for `src/background.js` using a
mock `chrome` API.

## 简述

非官方伴生扩展：支持按标题前缀（默认 `🤖`、`agent:`）和自动识别（`autoDetect`，默认开启）回收 KWB 闲置标签页；标题含 `[keep]` 的组永不回收。

- **自动识别**：新建标签 5 秒内入组记为「组内新生标签」，随后约 15 秒内多次调用 `chrome.debugger.getTargets()`（只读，绝不 `attach`），检测到该标签被附着即标记该组；自动识别的自定义标题组**只回收组内新生标签**，用户拖入的已有标签绝不关闭，移出组后不再受管；同时兼容仅保存了 `🤖` 的旧配置，自动识别 `agent:` 前缀。Popup 会标明识别来源（`prefix` / `auto`）。
- **为何需要 `debugger` 权限**：仅用于只读调用 `chrome.debugger.getTargets()` 观察标签是否被外部工具附着，绝不调用 `attach` 或读取页面内容。
- **已知限制**：安装前已存在的组、浏览器重启后自定义标题的组无法自动识别（依赖 `chrome.storage.session`）；其他同样「建组 + debugger 附着」的自动化工具可能被误认；KWB 自己关闭页面时可能在书签栏留下已保存标签组色块，扩展无权删除。建议 `idleMinutes` 不低于 30。
