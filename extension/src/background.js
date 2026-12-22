// Service worker. All durable state lives in chrome.storage (workers get killed).
import {
  PROBE_DELAYS_MS,
  normalizeConfig,
  normalizeDetect,
  classifyGroup,
  classifyTab,
  recordTabCreated,
  recordTabGroupChanged,
  applyDebuggerTargets,
  pruneDetect,
  forgetTabFromDetect,
  forgetGroupFromDetect,
  nextProbeDelayMs,
  planReclaim,
  idleMinutesOf,
} from './policy.js';

const ALARM = 'kwb-tidy-sweep';
const MAX_LOG = 50;

/**
 * Wire up background service worker listeners against a chrome-compatible API.
 * Exported so unit tests can drive the full event flow with a fake chrome object.
 */
export function createBackground(api, opts = {}) {
  const now = opts.now || (() => Date.now());
  const scheduleTimer = opts.setTimeout || ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer = opts.clearTimeout || ((id) => clearTimeout(id));
  const probeDelays = opts.probeDelaysMs || PROBE_DELAYS_MS;

  // ---- storage helpers -----------------------------------------------------
  async function getConfig() {
    const { config } = await api.storage.local.get('config');
    return normalizeConfig(config || {});
  }
  async function getActivity() {
    const { activity } = await api.storage.session.get('activity');
    return { ...(activity || {}) };
  }
  async function getDetect() {
    const { detect } = await api.storage.session.get('detect');
    return normalizeDetect(detect);
  }

  // Serialize read-modify-write per storage key to avoid lost updates from event bursts.
  let activityQueue = Promise.resolve();
  function mutateActivity(fn) {
    activityQueue = activityQueue.then(async () => {
      const a = await getActivity();
      const next = fn(a) || a;
      await api.storage.session.set({ activity: next });
    }).catch((e) => console.warn('kwb-tidy activity error', e));
    return activityQueue;
  }

  let detectQueue = Promise.resolve(normalizeDetect());
  function mutateDetect(fn) {
    const next = detectQueue.then(async () => {
      const d = await getDetect();
      const updated = fn(d) || d;
      await api.storage.session.set({ detect: updated });
      return updated;
    });
    detectQueue = next.catch((e) => {
      console.warn('kwb-tidy detect error', e);
      return normalizeDetect();
    });
    return detectQueue;
  }

  const touch = (tabId, ts = now()) =>
    tabId >= 0 ? mutateActivity((a) => { a[tabId] = ts; }) : Promise.resolve();
  const forget = (tabId) => Promise.all([
    mutateActivity((a) => { delete a[tabId]; }),
    mutateDetect((d) => forgetTabFromDetect(d, tabId)),
  ]);

  // ---- debugger target probing (read-only: getTargets only, never attach) --
  let probeTimer = null;
  let probing = null;
  let reprobeNeeded = false;

  function clearProbeTimer() {
    if (probeTimer !== null) {
      cancelTimer(probeTimer);
      probeTimer = null;
    }
  }

  function scheduleNextProbe(detect) {
    clearProbeTimer();
    const wait = nextProbeDelayMs(detect, now(), probeDelays);
    if (wait !== null) {
      probeTimer = scheduleTimer(() => {
        probeTimer = null;
        probeOnce();
      }, wait);
    }
  }

  async function runProbePass() {
    const config = await getConfig();
    if (!config.autoDetect) {
      clearProbeTimer();
      return;
    }
    await detectQueue;
    const current = await getDetect();
    if (!Object.keys(current.pendingProbes).length) {
      clearProbeTimer();
      return;
    }
    let targets = [];
    if (api.debugger && typeof api.debugger.getTargets === 'function') {
      try {
        targets = await api.debugger.getTargets();
      } catch (e) {
        console.warn('kwb-tidy debugger.getTargets error', e);
        targets = [];
      }
    }
    const updated = await mutateDetect((d) => applyDebuggerTargets(d, targets, now()).detect);
    scheduleNextProbe(updated);
  }

  function probeOnce() {
    if (probing) {
      reprobeNeeded = true;
      return probing;
    }
    probing = (async () => {
      do {
        reprobeNeeded = false;
        await runProbePass();
      } while (reprobeNeeded);
    })().finally(() => {
      probing = null;
    });
    return probing;
  }

  // ---- snapshot & reconcile ------------------------------------------------
  async function snapshot() {
    const [tabs, groups, win] = await Promise.all([
      api.tabs.query({}),
      api.tabGroups.query({}),
      api.windows.getLastFocused().catch(() => null),
    ]);
    const titles = new Map(groups.map((g) => [g.id, g.title || '']));
    const list = tabs.map((t) => ({
      id: t.id, windowId: t.windowId, pinned: t.pinned, audible: Boolean(t.audible),
      active: t.active, groupId: t.groupId, title: t.title || '', url: t.url || '',
      groupTitle: t.groupId >= 0 ? titles.get(t.groupId) : undefined,
    }));
    return { list, groups, focusedWindowId: win ? win.id : undefined };
  }

  /** Prune stale detection/activity records and seed unrecorded managed tabs with "now". */
  async function reconcile(list, groups, config) {
    const live = new Set(list.map((t) => t.id));
    const ts = now();
    const detect = await mutateDetect((d) => pruneDetect(d, list, groups, ts));
    await mutateActivity((a) => {
      for (const id of Object.keys(a)) if (!live.has(Number(id))) delete a[id];
      for (const t of list) {
        if (classifyTab(t, config, detect).managed && a[t.id] === undefined) a[t.id] = ts;
      }
    });
    return detect;
  }

  // ---- sweep ---------------------------------------------------------------
  async function appendLog(entries) {
    if (!entries.length) return;
    const { log } = await api.storage.local.get('log');
    const next = [...entries, ...(log || [])].slice(0, MAX_LOG);
    await api.storage.local.set({ log: next });
  }

  async function sweep({ force = false } = {}) {
    const config = await getConfig();
    if (config.paused && !force) return [];
    await probeOnce();
    const { list, groups, focusedWindowId } = await snapshot();
    const detect = await reconcile(list, groups, config);
    const activity = await getActivity();
    const ts = now();
    const plan = planReclaim(list, {
      now: ts,
      activity,
      detect,
      config: { ...config, paused: false },
      focusedWindowId,
    });
    const byId = new Map(list.map((t) => [t.id, t]));
    const entries = [];
    for (const p of plan) {
      if (p.action === 'skip') continue;
      const t = byId.get(p.tabId);
      const entry = {
        time: ts,
        group: t.groupTitle || '(untitled)',
        title: t.title.slice(0, 120),
        url: t.url.slice(0, 200),
        idleMinutes: Math.round(p.idleMinutes),
        dryRun: p.action === 'dry-run',
        source: p.source,
      };
      if (p.action === 'close') {
        try {
          await api.tabs.ungroup(t.id); // avoid leaving a Saved Tab Group chip behind
          await api.tabs.remove(t.id);
          await forget(t.id);
        } catch (e) {
          entry.error = String(e && e.message || e);
        }
      }
      entries.push(entry);
    }
    await appendLog(entries);
    return entries;
  }

  // ---- events --------------------------------------------------------------
  api.tabs.onCreated.addListener((t) => {
    const ts = now();
    touch(t.id, ts);
    let shouldProbe = false;
    mutateDetect((d) => {
      const res = recordTabCreated(d, t.id, t.groupId, ts);
      shouldProbe = res.shouldProbe;
      return res.detect;
    }).then(() => {
      if (shouldProbe) probeOnce();
    });
  });

  api.tabs.onUpdated.addListener((id, info) => {
    const ts = now();
    if ('url' in info || 'status' in info || 'title' in info || 'groupId' in info) touch(id, ts);
    if ('groupId' in info) {
      let shouldProbe = false;
      mutateDetect((d) => {
        const res = recordTabGroupChanged(d, id, info.groupId, ts);
        shouldProbe = res.shouldProbe;
        return res.detect;
      }).then(() => {
        if (shouldProbe) probeOnce();
      });
    }
  });

  api.tabs.onActivated.addListener(({ tabId }) => touch(tabId));
  api.tabs.onAttached.addListener((tabId) => touch(tabId));
  api.tabs.onRemoved.addListener((tabId) => forget(tabId));

  if (api.tabGroups && api.tabGroups.onRemoved) {
    api.tabGroups.onRemoved.addListener((g) => {
      if (g && typeof g.id === 'number') mutateDetect((d) => forgetGroupFromDetect(d, g.id));
    });
  }

  for (const ev of ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted', 'onHistoryStateUpdated', 'onReferenceFragmentUpdated']) {
    api.webNavigation[ev].addListener((d) => touch(d.tabId));
  }

  async function ensureAlarm() {
    const a = await api.alarms.get(ALARM);
    if (!a) api.alarms.create(ALARM, { periodInMinutes: 1 });
  }

  async function bootstrap() {
    await ensureAlarm();
    const { list, groups } = await snapshot();
    await reconcile(list, groups, await getConfig());
    await probeOnce();
  }

  api.alarms.onAlarm.addListener((a) => (a.name === ALARM ? sweep() : undefined));
  api.runtime.onInstalled.addListener(() => bootstrap());
  api.runtime.onStartup.addListener(() => bootstrap());
  ensureAlarm();
  probeOnce();

  // ---- popup messaging -----------------------------------------------------
  async function getState() {
    const config = await getConfig();
    await probeOnce();
    const { list, groups: rawGroups } = await snapshot();
    const detect = await reconcile(list, rawGroups, config);
    const activity = await getActivity();
    const ts = now();
    const groups = new Map();
    for (const t of list) {
      if (t.groupId < 0 || t.groupTitle === undefined) continue;
      const grp = classifyGroup(t.groupId, t.groupTitle, config, detect);
      if (!grp.source) continue;
      const tabCls = classifyTab(t, config, detect);
      if (!grp.keep && !tabCls.managed) continue;
      if (!groups.has(t.groupId)) {
        groups.set(t.groupId, {
          id: t.groupId,
          title: t.groupTitle,
          source: grp.source,
          keep: grp.keep,
          tabs: [],
        });
      }
      groups.get(t.groupId).tabs.push({
        id: t.id,
        title: t.title,
        url: t.url,
        idleMinutes: Math.floor(idleMinutesOf(activity[t.id] ?? ts, ts)),
      });
    }
    const { log } = await api.storage.local.get('log');
    return { config, groups: [...groups.values()], log: log || [] };
  }

  api.runtime.onMessage.addListener((msg, _sender, respond) => {
    (async () => {
      if (msg.type === 'getState') return getState();
      if (msg.type === 'sweepNow') return { entries: await sweep({ force: true }) };
      if (msg.type === 'togglePause') {
        const c = await getConfig();
        await api.storage.local.set({ config: { ...c, paused: !c.paused } });
        return { paused: !c.paused };
      }
      return { error: 'unknown message' };
    })().then(respond, (e) => respond({ error: String(e) }));
    return true; // async response
  });

  async function flush() {
    await Promise.all([activityQueue, detectQueue]);
    if (probing) await probing;
    await Promise.all([activityQueue, detectQueue]);
  }

  return { sweep, getState, probeOnce, flush, clearProbeTimer };
}

if (typeof chrome !== 'undefined' && chrome?.runtime) {
  createBackground(chrome);
}
