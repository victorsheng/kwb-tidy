// Service worker. All durable state lives in chrome.storage (workers get killed).
import { DEFAULT_CONFIG, normalizeConfig, isManagedGroup, planReclaim, idleMinutesOf } from './policy.js';

const ALARM = 'kwb-tidy-sweep';
const MAX_LOG = 50;

// ---- storage helpers -------------------------------------------------------
async function getConfig() {
  const { config } = await chrome.storage.local.get('config');
  return normalizeConfig({ ...DEFAULT_CONFIG, ...(config || {}) });
}
async function getActivity() {
  const { activity } = await chrome.storage.session.get('activity');
  return activity || {};
}

// Serialize read-modify-write on activity to avoid lost updates from event bursts.
let queue = Promise.resolve();
function mutateActivity(fn) {
  queue = queue.then(async () => {
    const a = await getActivity();
    const next = fn(a) || a;
    await chrome.storage.session.set({ activity: next });
  }).catch((e) => console.warn('kwb-tidy activity error', e));
  return queue;
}
const touch = (tabId, ts = Date.now()) =>
  tabId >= 0 ? mutateActivity((a) => { a[tabId] = ts; }) : Promise.resolve();
const forget = (tabId) => mutateActivity((a) => { delete a[tabId]; });

// ---- snapshot --------------------------------------------------------------
async function snapshot() {
  const [tabs, groups, win] = await Promise.all([
    chrome.tabs.query({}),
    chrome.tabGroups.query({}),
    chrome.windows.getLastFocused().catch(() => null),
  ]);
  const titles = new Map(groups.map((g) => [g.id, g.title || '']));
  const list = tabs.map((t) => ({
    id: t.id, windowId: t.windowId, pinned: t.pinned, audible: Boolean(t.audible),
    active: t.active, groupId: t.groupId, title: t.title || '', url: t.url || '',
    groupTitle: t.groupId >= 0 ? titles.get(t.groupId) : undefined,
  }));
  return { list, focusedWindowId: win ? win.id : undefined };
}

/** Give unrecorded managed tabs "now" as start; prune records of vanished tabs. */
async function reconcile(list, config) {
  const live = new Set(list.map((t) => t.id));
  const now = Date.now();
  await mutateActivity((a) => {
    for (const id of Object.keys(a)) if (!live.has(Number(id))) delete a[id];
    for (const t of list) {
      if (isManagedGroup(t.groupTitle, config) && a[t.id] === undefined) a[t.id] = now;
    }
  });
}

// ---- sweep -----------------------------------------------------------------
async function appendLog(entries) {
  if (!entries.length) return;
  const { log } = await chrome.storage.local.get('log');
  const next = [...entries, ...(log || [])].slice(0, MAX_LOG);
  await chrome.storage.local.set({ log: next });
}

async function sweep({ force = false } = {}) {
  const config = await getConfig();
  if (config.paused && !force) return [];
  const { list, focusedWindowId } = await snapshot();
  await reconcile(list, config);
  const activity = await getActivity();
  const now = Date.now();
  const plan = planReclaim(list, { now, activity, config: { ...config, paused: false }, focusedWindowId });
  const byId = new Map(list.map((t) => [t.id, t]));
  const entries = [];
  for (const p of plan) {
    if (p.action === 'skip') continue;
    const t = byId.get(p.tabId);
    const entry = {
      time: now, group: t.groupTitle, title: t.title.slice(0, 120), url: t.url.slice(0, 200),
      idleMinutes: Math.round(p.idleMinutes), dryRun: p.action === 'dry-run',
    };
    if (p.action === 'close') {
      try {
        await chrome.tabs.ungroup(t.id); // avoid leaving a Saved Tab Group chip behind
        await chrome.tabs.remove(t.id);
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

// ---- events ----------------------------------------------------------------
chrome.tabs.onCreated.addListener((t) => touch(t.id));
chrome.tabs.onUpdated.addListener((id, info) => {
  if ('url' in info || 'status' in info || 'title' in info || 'groupId' in info) touch(id);
});
chrome.tabs.onActivated.addListener(({ tabId }) => touch(tabId));
chrome.tabs.onAttached.addListener((tabId) => touch(tabId));
chrome.tabs.onRemoved.addListener((tabId) => forget(tabId));
for (const ev of ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted', 'onHistoryStateUpdated', 'onReferenceFragmentUpdated']) {
  chrome.webNavigation[ev].addListener((d) => touch(d.tabId));
}

async function ensureAlarm() {
  const a = await chrome.alarms.get(ALARM);
  if (!a) chrome.alarms.create(ALARM, { periodInMinutes: 1 });
}
chrome.alarms.onAlarm.addListener((a) => { if (a.name === ALARM) sweep(); });
chrome.runtime.onInstalled.addListener(async () => { await ensureAlarm(); const { list } = await snapshot(); await reconcile(list, await getConfig()); });
chrome.runtime.onStartup.addListener(async () => { await ensureAlarm(); const { list } = await snapshot(); await reconcile(list, await getConfig()); });
ensureAlarm();

// ---- popup messaging -------------------------------------------------------
async function getState() {
  const config = await getConfig();
  const { list } = await snapshot();
  await reconcile(list, config);
  const activity = await getActivity();
  const now = Date.now();
  const groups = new Map();
  for (const t of list) {
    if (t.groupId < 0 || t.groupTitle === undefined) continue;
    if (!isManagedGroup(t.groupTitle, config) && !(t.groupTitle.toLowerCase().includes('[keep]') && config.prefixes.some((p) => t.groupTitle.startsWith(p)))) continue;
    if (!groups.has(t.groupId)) groups.set(t.groupId, { id: t.groupId, title: t.groupTitle, keep: !isManagedGroup(t.groupTitle, config), tabs: [] });
    groups.get(t.groupId).tabs.push({
      id: t.id, title: t.title, url: t.url,
      idleMinutes: Math.floor(idleMinutesOf(activity[t.id] ?? now, now)),
    });
  }
  const { log } = await chrome.storage.local.get('log');
  return { config, groups: [...groups.values()], log: log || [] };
}

chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
  (async () => {
    if (msg.type === 'getState') return getState();
    if (msg.type === 'sweepNow') return { entries: await sweep({ force: true }) };
    if (msg.type === 'togglePause') {
      const c = await getConfig();
      await chrome.storage.local.set({ config: { ...c, paused: !c.paused } });
      return { paused: !c.paused };
    }
    return { error: 'unknown message' };
  })().then(respond, (e) => respond({ error: String(e) }));
  return true; // async response
});
