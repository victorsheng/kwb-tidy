# KWB Tidy extension (unofficial)

A small Chrome MV3 extension that closes **idle tabs inside named tab groups**.
It is an independent, unofficial companion for tools that drive your real Chrome
via a local bridge such as Kimi WebBridge (KWB). It is **not affiliated with or
endorsed by Kimi / Moonshot**. It does not talk to KWB; it only watches Chrome tabs.

Why: if a caller crashes, forgets to clean up, or the daemon restarts, the pages it
opened stay in Chrome forever. This extension reclaims them by tab group title.

## Install

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this `extension/` directory.
3. Open the extension's **Options** page to adjust settings.

## How it works

- A tab group is *managed* if its title starts with any configured prefix
  (default `🤖`). A title containing `[keep]` (case-insensitive) is never reclaimed.
  Tabs outside matching groups are never touched.
- Last-activity time is tracked per tab (created, updated, activated, attached,
  and webNavigation events) and persisted in `chrome.storage.session`. On startup,
  managed tabs with no record start counting from "now".
- An alarm runs every minute. Managed tabs idle longer than `idleMinutes` are closed
  (ungrouped first, then removed, to avoid leftover Saved Tab Group chips), except:
  pinned tabs, audible tabs, the active tab of the focused window, and any tab whose
  closing would empty its window.
- The popup lists managed groups with per-tab idle minutes, offers "Reclaim idle tabs
  now" and Pause/Resume, and shows the last 50 reclaim records.

## Configuration (Options page)

| Setting | Default | Meaning |
|---|---|---|
| Prefixes | `🤖` | One per line; a group matches if its title starts with any |
| Idle minutes | 30 | Idle time before a tab is closed |
| Dry run | off | Only log what would be closed |
| Paused | off | Disable the automatic sweep (manual button still works) |

## Using with KWB

Have the caller set the group title to `🤖 <task name>` when opening pages. Add
`[keep]` to a title to protect a group.

## Known limitations

- Only tab events are visible; commands running inside KWB are not. A long
  background operation that produces no page events may be judged idle. Use
  `idleMinutes` >= 30.
- Not verified in a real browser by the author of this scaffold; load it and try
  dry-run mode first.

## Tests

`npm test` (Node built-in test runner, zero dependencies) covers the pure policy in `src/policy.js`.

## 简述

非官方伴生扩展：按标签组标题前缀（默认 `🤖`）回收空闲标签页；标题含 `[keep]` 的组不回收。建议调用方把 group_title 设为 `🤖 <任务名>`，`idleMinutes` 不低于 30。
