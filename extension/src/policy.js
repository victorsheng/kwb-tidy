// Pure policy logic. No chrome.* dependencies so it can be unit-tested in Node.

export const KEEP_MARKER = '[keep]';

export const DEFAULT_CONFIG = Object.freeze({
  prefixes: ['🤖'],
  idleMinutes: 30,
  dryRun: false,
  paused: false,
});

/** Merge user config over defaults and sanitize values. */
export function normalizeConfig(raw = {}) {
  const prefixes = Array.isArray(raw.prefixes)
    ? raw.prefixes.map((p) => String(p).trim()).filter(Boolean)
    : [...DEFAULT_CONFIG.prefixes];
  const idle = Number(raw.idleMinutes);
  return {
    prefixes,
    idleMinutes: Number.isFinite(idle) && idle > 0 ? idle : DEFAULT_CONFIG.idleMinutes,
    dryRun: Boolean(raw.dryRun),
    paused: Boolean(raw.paused),
  };
}

/** True if the group title contains the [keep] marker (case-insensitive). */
export function isKeepGroup(title) {
  return typeof title === 'string' && title.toLowerCase().includes(KEEP_MARKER);
}

/** True if the title starts with any configured prefix (and is not [keep]). */
export function isManagedGroup(title, config) {
  if (typeof title !== 'string' || title === '') return false;
  if (isKeepGroup(title)) return false;
  return config.prefixes.some((p) => p !== '' && title.startsWith(p));
}

export function idleMinutesOf(lastActivity, now) {
  return Math.max(0, (now - lastActivity) / 60000);
}

/**
 * Decide for a single tab, ignoring the "last tab in window" rule
 * (that needs the whole batch; see planReclaim).
 * tab: {id, pinned, audible, active, windowId, groupTitle}
 * ctx: {now, lastActivity, config, focusedWindowId}
 * Returns {eligible: boolean, reason: string}
 */
export function evaluateTab(tab, ctx) {
  const { config, now, lastActivity, focusedWindowId } = ctx;
  if (!isManagedGroup(tab.groupTitle, config)) return { eligible: false, reason: 'not-managed' };
  if (tab.pinned) return { eligible: false, reason: 'pinned' };
  if (tab.audible) return { eligible: false, reason: 'audible' };
  if (tab.active && tab.windowId === focusedWindowId) return { eligible: false, reason: 'active-in-focused-window' };
  if (typeof lastActivity !== 'number') return { eligible: false, reason: 'no-activity-record' };
  // Boundary: idle exactly idleMinutes is eligible.
  if (now - lastActivity < config.idleMinutes * 60000) return { eligible: false, reason: 'not-idle' };
  return { eligible: true, reason: 'idle' };
}

/**
 * Plan a reclaim pass.
 * tabs: array of tab descriptors (see evaluateTab), covering ALL tabs
 *       (needed to count tabs per window); non-grouped tabs have groupTitle undefined.
 * ctx: {now, activity: {[tabId]: ts}, config, focusedWindowId}
 * Returns [{tabId, action: 'close'|'dry-run'|'skip', reason, idleMinutes}] for managed tabs only.
 */
export function planReclaim(tabs, ctx) {
  const { config, now, activity, focusedWindowId } = ctx;
  const remaining = new Map();
  for (const t of tabs) remaining.set(t.windowId, (remaining.get(t.windowId) || 0) + 1);

  const out = [];
  if (config.paused) return out;
  for (const t of tabs) {
    if (!isManagedGroup(t.groupTitle, config)) continue;
    const last = activity[t.id];
    const idleMin = typeof last === 'number' ? idleMinutesOf(last, now) : 0;
    const ev = evaluateTab(t, { now, lastActivity: last, config, focusedWindowId });
    if (!ev.eligible) {
      out.push({ tabId: t.id, action: 'skip', reason: ev.reason, idleMinutes: idleMin });
      continue;
    }
    if ((remaining.get(t.windowId) || 0) <= 1) {
      out.push({ tabId: t.id, action: 'skip', reason: 'last-tab-in-window', idleMinutes: idleMin });
      continue;
    }
    // In dry-run nothing is closed, so the window count is not reduced.
    if (!config.dryRun) remaining.set(t.windowId, remaining.get(t.windowId) - 1);
    out.push({ tabId: t.id, action: config.dryRun ? 'dry-run' : 'close', reason: 'idle', idleMinutes: idleMin });
  }
  return out;
}
