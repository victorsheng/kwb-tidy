// Pure policy logic. No chrome.* dependencies so it can be unit-tested in Node.

export const KEEP_MARKER = '[keep]';
export const AUTO_PREFIX = 'agent:';
export const BORN_WINDOW_MS = 5000;
export const PROBE_WINDOW_MS = 15000;
export const PROBE_DELAYS_MS = Object.freeze([0, 300, 1000, 2500, 5000, 9000, 15000]);

export const DEFAULT_CONFIG = Object.freeze({
  prefixes: ['🤖', 'agent:'],
  autoDetect: true,
  idleMinutes: 30,
  dryRun: false,
  paused: false,
});

export const EMPTY_DETECT = Object.freeze({
  createdAt: Object.freeze({}),
  bornInGroup: Object.freeze({}),
  autoGroups: Object.freeze({}),
  pendingProbes: Object.freeze({}),
});

/** Merge user config over defaults and sanitize values. */
export function normalizeConfig(raw = {}) {
  const prefixes = Array.isArray(raw.prefixes)
    ? raw.prefixes.map((p) => String(p).trim()).filter(Boolean)
    : [...DEFAULT_CONFIG.prefixes];
  const idle = Number(raw.idleMinutes);
  return {
    prefixes,
    autoDetect: raw.autoDetect === undefined ? DEFAULT_CONFIG.autoDetect : Boolean(raw.autoDetect),
    idleMinutes: Number.isFinite(idle) && idle > 0 ? idle : DEFAULT_CONFIG.idleMinutes,
    dryRun: Boolean(raw.dryRun),
    paused: Boolean(raw.paused),
  };
}

/** Return a mutable shallow copy of auto-detection session state. */
export function normalizeDetect(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const pendingProbes = {};
  if (src.pendingProbes && typeof src.pendingProbes === 'object') {
    for (const [k, v] of Object.entries(src.pendingProbes)) {
      if (v && typeof v === 'object' && typeof v.groupId === 'number' && typeof v.enteredAt === 'number') {
        pendingProbes[k] = { groupId: v.groupId, enteredAt: v.enteredAt };
      }
    }
  }
  return {
    createdAt: src.createdAt && typeof src.createdAt === 'object' ? { ...src.createdAt } : {},
    bornInGroup: src.bornInGroup && typeof src.bornInGroup === 'object' ? { ...src.bornInGroup } : {},
    autoGroups: src.autoGroups && typeof src.autoGroups === 'object' ? { ...src.autoGroups } : {},
    pendingProbes,
  };
}

/** True if the group title contains the [keep] marker (case-insensitive). */
export function isKeepGroup(title) {
  return typeof title === 'string' && title.toLowerCase().includes(KEEP_MARKER);
}

/** True if title starts with any explicitly configured prefix. */
export function hasConfiguredPrefix(title, config) {
  return typeof title === 'string' && title !== ''
    && config.prefixes.some((p) => p !== '' && title.startsWith(p));
}

/**
 * True if the group title is managed by prefix or built-in auto-detect prefix
 * (and is not [keep]).
 */
export function isManagedGroup(title, config) {
  if (typeof title !== 'string' || title === '') return false;
  if (isKeepGroup(title)) return false;
  if (hasConfiguredPrefix(title, config)) return true;
  return Boolean(config.autoDetect) && title.startsWith(AUTO_PREFIX);
}

/**
 * Classify a tab group by how it is recognized.
 * Returns { source: 'prefix' | 'auto' | null, managed: boolean, keep: boolean, mode: 'group' | 'born-only' | null }.
 * - mode === 'group': all tabs in the group are managed (configured prefix or built-in `agent:`).
 * - mode === 'born-only': only tabs created and placed into this group within BORN_WINDOW_MS are managed.
 */
export function classifyGroup(groupId, groupTitle, config, detect = EMPTY_DETECT) {
  const autoGroups = detect?.autoGroups || EMPTY_DETECT.autoGroups;
  const keep = isKeepGroup(groupTitle);

  if (hasConfiguredPrefix(groupTitle, config)) {
    return { source: 'prefix', managed: !keep, keep, mode: keep ? null : 'group' };
  }
  if (config.autoDetect) {
    if (typeof groupTitle === 'string' && groupTitle.startsWith(AUTO_PREFIX)) {
      return { source: 'auto', managed: !keep, keep, mode: keep ? null : 'group' };
    }
    if (typeof groupId === 'number' && groupId >= 0 && Boolean(autoGroups[groupId])) {
      return { source: 'auto', managed: !keep, keep, mode: keep ? null : 'born-only' };
    }
  }
  return { source: null, managed: false, keep: false, mode: null };
}

/**
 * Classify whether a single tab is managed.
 * tab: { id, groupId, groupTitle }
 * Returns { managed: boolean, source: 'prefix' | 'auto' | null, keep: boolean, reason: string }.
 */
export function classifyTab(tab, config, detect = EMPTY_DETECT) {
  const grp = classifyGroup(tab.groupId, tab.groupTitle, config, detect);
  if (!grp.source) return { managed: false, source: null, keep: false, reason: 'not-managed' };
  if (grp.keep) return { managed: false, source: grp.source, keep: true, reason: 'keep' };
  if (grp.mode === 'group') {
    return { managed: true, source: grp.source, keep: false, reason: 'managed' };
  }
  const bornInGroup = detect?.bornInGroup || EMPTY_DETECT.bornInGroup;
  if (bornInGroup[tab.id] === tab.groupId) {
    return { managed: true, source: 'auto', keep: false, reason: 'managed' };
  }
  return { managed: false, source: 'auto', keep: false, reason: 'not-born-in-group' };
}

/** Record tab creation for auto-detection. */
export function recordTabCreated(rawDetect, tabId, groupId, now) {
  const d = normalizeDetect(rawDetect);
  if (typeof tabId !== 'number' || tabId < 0) return { detect: d, shouldProbe: false };
  if (typeof groupId === 'number' && groupId >= 0) {
    d.bornInGroup[tabId] = groupId;
    delete d.createdAt[tabId];
    if (!d.autoGroups[groupId]) {
      d.pendingProbes[tabId] = { groupId, enteredAt: now };
      return { detect: d, shouldProbe: true };
    }
    return { detect: d, shouldProbe: false };
  }
  d.createdAt[tabId] = now;
  return { detect: d, shouldProbe: false };
}

/** Record a tab entering, changing, or leaving a tab group. */
export function recordTabGroupChanged(rawDetect, tabId, groupId, now) {
  const d = normalizeDetect(rawDetect);
  if (typeof tabId !== 'number' || tabId < 0) return { detect: d, shouldProbe: false };

  if (typeof groupId !== 'number' || groupId < 0) {
    if (d.bornInGroup[tabId] !== undefined) delete d.createdAt[tabId];
    delete d.bornInGroup[tabId];
    delete d.pendingProbes[tabId];
    return { detect: d, shouldProbe: false };
  }

  if (d.bornInGroup[tabId] === groupId) {
    return { detect: d, shouldProbe: false };
  }

  // Moved from its birth group into another group: no longer managed as a group-born tab.
  if (d.bornInGroup[tabId] !== undefined) {
    delete d.bornInGroup[tabId];
    delete d.pendingProbes[tabId];
    delete d.createdAt[tabId];
    return { detect: d, shouldProbe: false };
  }

  const created = d.createdAt[tabId];
  delete d.createdAt[tabId];
  if (typeof created === 'number' && now - created <= BORN_WINDOW_MS) {
    d.bornInGroup[tabId] = groupId;
    if (!d.autoGroups[groupId]) {
      d.pendingProbes[tabId] = { groupId, enteredAt: now };
      return { detect: d, shouldProbe: true };
    }
  }
  return { detect: d, shouldProbe: false };
}

/** Apply a chrome.debugger.getTargets() snapshot against pending probes. */
export function applyDebuggerTargets(rawDetect, targets, now) {
  const d = normalizeDetect(rawDetect);
  const attachedTabs = new Set();
  if (Array.isArray(targets)) {
    for (const t of targets) {
      if (t && typeof t.tabId === 'number' && t.attached === true && (!t.type || t.type === 'page')) {
        attachedTabs.add(t.tabId);
      }
    }
  }

  const newlyDetectedGroups = [];
  for (const [idStr, probe] of Object.entries(d.pendingProbes)) {
    const tabId = Number(idStr);
    const { groupId, enteredAt } = probe;
    if (d.bornInGroup[tabId] !== groupId) {
      delete d.pendingProbes[idStr];
      continue;
    }
    if (d.autoGroups[groupId]) {
      delete d.pendingProbes[idStr];
      continue;
    }
    if (attachedTabs.has(tabId)) {
      d.autoGroups[groupId] = true;
      delete d.pendingProbes[idStr];
      newlyDetectedGroups.push(groupId);
      continue;
    }
    if (now - enteredAt >= PROBE_WINDOW_MS) {
      delete d.pendingProbes[idStr];
    }
  }

  // Drop any remaining pending probes for groups that were just confirmed.
  for (const [idStr, probe] of Object.entries(d.pendingProbes)) {
    if (d.autoGroups[probe.groupId]) delete d.pendingProbes[idStr];
  }

  return {
    detect: d,
    newlyDetectedGroups,
    hasPending: Object.keys(d.pendingProbes).length > 0,
  };
}

/** Remove stale entries for tabs/groups that vanished or drifted out of their birth group. */
export function pruneDetect(rawDetect, tabs, groups, now) {
  const d = normalizeDetect(rawDetect);
  const liveTabGroup = new Map(tabs.map((t) => [t.id, t.groupId]));
  const liveGroups = new Set(groups.map((g) => g.id));

  for (const [idStr, ts] of Object.entries(d.createdAt)) {
    const id = Number(idStr);
    if (!liveTabGroup.has(id) || typeof ts !== 'number' || now - ts > BORN_WINDOW_MS) {
      delete d.createdAt[idStr];
    }
  }
  for (const [idStr, groupId] of Object.entries(d.bornInGroup)) {
    const id = Number(idStr);
    if (!liveTabGroup.has(id) || liveTabGroup.get(id) !== groupId || !liveGroups.has(groupId)) {
      delete d.bornInGroup[idStr];
    }
  }
  for (const gidStr of Object.keys(d.autoGroups)) {
    if (!liveGroups.has(Number(gidStr))) {
      delete d.autoGroups[gidStr];
    }
  }
  for (const [idStr, probe] of Object.entries(d.pendingProbes)) {
    const id = Number(idStr);
    if (
      !liveTabGroup.has(id)
      || liveTabGroup.get(id) !== probe.groupId
      || d.bornInGroup[id] !== probe.groupId
      || d.autoGroups[probe.groupId]
      || now - probe.enteredAt >= PROBE_WINDOW_MS
    ) {
      delete d.pendingProbes[idStr];
    }
  }
  return d;
}

/** Remove a closed tab from auto-detection state (preserving autoGroups for remaining tabs). */
export function forgetTabFromDetect(rawDetect, tabId) {
  const d = normalizeDetect(rawDetect);
  delete d.createdAt[tabId];
  delete d.bornInGroup[tabId];
  delete d.pendingProbes[tabId];
  return d;
}

/** Remove a removed group and any references to it from auto-detection state. */
export function forgetGroupFromDetect(rawDetect, groupId) {
  const d = normalizeDetect(rawDetect);
  delete d.autoGroups[groupId];
  for (const [idStr, gid] of Object.entries(d.bornInGroup)) {
    if (gid === groupId) delete d.bornInGroup[idStr];
  }
  for (const [idStr, probe] of Object.entries(d.pendingProbes)) {
    if (probe.groupId === groupId) delete d.pendingProbes[idStr];
  }
  return d;
}

/** Compute milliseconds until the next probe tick across all pending probes, or null if none. */
export function nextProbeDelayMs(rawDetect, now, delays = PROBE_DELAYS_MS) {
  const probes = Object.values(rawDetect?.pendingProbes || {});
  if (!probes.length) return null;
  let minWait = Infinity;
  for (const { enteredAt } of probes) {
    const elapsed = Math.max(0, now - enteredAt);
    const next = delays.find((d) => d > elapsed);
    const target = next !== undefined ? next : PROBE_WINDOW_MS;
    const wait = Math.max(1, target - elapsed);
    if (wait < minWait) minWait = wait;
  }
  return Number.isFinite(minWait) ? minWait : null;
}

export function idleMinutesOf(lastActivity, now) {
  return Math.max(0, (now - lastActivity) / 60000);
}

/**
 * Decide for a single tab, ignoring the "last tab in window" rule
 * (that needs the whole batch; see planReclaim).
 * tab: {id, pinned, audible, active, windowId, groupId, groupTitle}
 * ctx: {now, lastActivity, config, focusedWindowId, detect?}
 * Returns {eligible: boolean, reason: string, source?: 'prefix' | 'auto'}
 */
export function evaluateTab(tab, ctx) {
  const { config, now, lastActivity, focusedWindowId, detect = EMPTY_DETECT } = ctx;
  const cls = classifyTab(tab, config, detect);
  if (!cls.managed) return { eligible: false, reason: cls.reason };
  if (tab.pinned) return { eligible: false, reason: 'pinned' };
  if (tab.audible) return { eligible: false, reason: 'audible' };
  if (tab.active && tab.windowId === focusedWindowId) return { eligible: false, reason: 'active-in-focused-window' };
  if (typeof lastActivity !== 'number') return { eligible: false, reason: 'no-activity-record' };
  // Boundary: idle exactly idleMinutes is eligible.
  if (now - lastActivity < config.idleMinutes * 60000) return { eligible: false, reason: 'not-idle' };
  return { eligible: true, reason: 'idle', source: cls.source };
}

/**
 * Plan a reclaim pass.
 * tabs: array of tab descriptors (see evaluateTab), covering ALL tabs
 *       (needed to count tabs per window); non-grouped tabs have groupTitle undefined.
 * ctx: {now, activity: {[tabId]: ts}, config, focusedWindowId, detect?}
 * Returns [{tabId, action: 'close'|'dry-run'|'skip', reason, idleMinutes, source}] for managed tabs only.
 */
export function planReclaim(tabs, ctx) {
  const { config, now, activity, focusedWindowId, detect = EMPTY_DETECT } = ctx;
  const remaining = new Map();
  for (const t of tabs) remaining.set(t.windowId, (remaining.get(t.windowId) || 0) + 1);

  const out = [];
  if (config.paused) return out;
  for (const t of tabs) {
    const cls = classifyTab(t, config, detect);
    if (!cls.managed) continue;
    const last = activity[t.id];
    const idleMin = typeof last === 'number' ? idleMinutesOf(last, now) : 0;
    const ev = evaluateTab(t, { now, lastActivity: last, config, focusedWindowId, detect });
    if (!ev.eligible) {
      out.push({ tabId: t.id, action: 'skip', reason: ev.reason, idleMinutes: idleMin, source: cls.source });
      continue;
    }
    if ((remaining.get(t.windowId) || 0) <= 1) {
      out.push({ tabId: t.id, action: 'skip', reason: 'last-tab-in-window', idleMinutes: idleMin, source: cls.source });
      continue;
    }
    // In dry-run nothing is closed, so the window count is not reduced.
    if (!config.dryRun) remaining.set(t.windowId, remaining.get(t.windowId) - 1);
    out.push({
      tabId: t.id,
      action: config.dryRun ? 'dry-run' : 'close',
      reason: 'idle',
      idleMinutes: idleMin,
      source: cls.source,
    });
  }
  return out;
}
