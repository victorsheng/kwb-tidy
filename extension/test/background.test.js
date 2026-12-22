import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackground } from '../src/background.js';

const MIN = 60000;

function makeEmitter() {
  const listeners = [];
  return {
    addListener(fn) { listeners.push(fn); },
    emit(...args) { return listeners.map((fn) => fn(...args)); },
  };
}

function makeFakeChrome({ tabs = [], groups = [], config, targets = [] } = {}) {
  const localStore = config ? { config } : {};
  const sessionStore = {};
  const ops = [];
  let attachedTargets = targets;

  const state = {
    tabs: tabs.map((t) => ({ ...t })),
    groups: groups.map((g) => ({ ...g })),
    alarms: new Map(),
  };

  const events = {
    tabsOnCreated: makeEmitter(),
    tabsOnUpdated: makeEmitter(),
    tabsOnActivated: makeEmitter(),
    tabsOnAttached: makeEmitter(),
    tabsOnRemoved: makeEmitter(),
    tabGroupsOnRemoved: makeEmitter(),
    alarmsOnAlarm: makeEmitter(),
    runtimeOnInstalled: makeEmitter(),
    runtimeOnStartup: makeEmitter(),
    runtimeOnMessage: makeEmitter(),
    webNav: Object.fromEntries(
      ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted', 'onHistoryStateUpdated', 'onReferenceFragmentUpdated']
        .map((k) => [k, makeEmitter()]),
    ),
  };

  const makeArea = (store) => ({
    async get(key) {
      if (typeof key === 'string') return { [key]: store[key] };
      return { ...store };
    },
    async set(obj) {
      Object.assign(store, obj);
    },
  });

  const api = {
    storage: {
      local: makeArea(localStore),
      session: makeArea(sessionStore),
    },
    tabs: {
      async query() { return state.tabs.map((t) => ({ ...t })); },
      async ungroup(id) {
        ops.push(['ungroup', id]);
        const t = state.tabs.find((x) => x.id === id);
        if (t) t.groupId = -1;
      },
      async remove(id) {
        ops.push(['remove', id]);
        state.tabs = state.tabs.filter((x) => x.id !== id);
      },
      onCreated: events.tabsOnCreated,
      onUpdated: events.tabsOnUpdated,
      onActivated: events.tabsOnActivated,
      onAttached: events.tabsOnAttached,
      onRemoved: events.tabsOnRemoved,
    },
    tabGroups: {
      async query() { return state.groups.map((g) => ({ ...g })); },
      onRemoved: events.tabGroupsOnRemoved,
    },
    windows: {
      async getLastFocused() { return { id: 1 }; },
    },
    webNavigation: events.webNav,
    alarms: {
      async get(name) { return state.alarms.get(name) || null; },
      create(name, info) { state.alarms.set(name, { name, ...info }); },
      onAlarm: events.alarmsOnAlarm,
    },
    runtime: {
      onInstalled: events.runtimeOnInstalled,
      onStartup: events.runtimeOnStartup,
      onMessage: events.runtimeOnMessage,
    },
    debugger: {
      async getTargets() {
        ops.push(['getTargets']);
        return attachedTargets.map((t) => ({ ...t }));
      },
      async attach() {
        ops.push(['attach']);
        throw new Error('kwb-tidy must NEVER call chrome.debugger.attach');
      },
    },
  };

  return {
    api,
    state,
    events,
    ops,
    localStore,
    sessionStore,
    setTargets(next) { attachedTargets = next; },
  };
}

function makeFakeClock(start) {
  let current = start;
  let nextId = 1;
  const timers = new Map();

  return {
    now: () => current,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: current + ms, fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      current += ms;
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= current)
        .sort((a, b) => a[1].at - b[1].at);
      for (const [id, t] of due) {
        if (!timers.has(id)) continue;
        timers.delete(id);
        t.fn();
      }
    },
    pendingCount: () => timers.size,
  };
}

test('event flow: create -> group -> attach -> idle -> ungroup before remove', async () => {
  const clock = makeFakeClock(1_000_000_000_000);
  const env = makeFakeChrome({
    tabs: [
      // Existing user tab so window 1 never becomes empty
      { id: 1, windowId: 1, pinned: false, audible: false, active: true, groupId: -1, title: 'Home', url: 'https://example.com' },
    ],
    groups: [],
    targets: [],
  });

  const bg = createBackground(env.api, {
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  await bg.flush();

  // 1. KWB creates background tab 10
  const kwbTab = {
    id: 10, windowId: 1, pinned: false, audible: false, active: false,
    groupId: -1, title: 'Task Page', url: 'https://task.example',
  };
  env.state.tabs.push(kwbTab);
  env.events.tabsOnCreated.emit(kwbTab);

  // 2. Immediately (<5s) KWB puts tab 10 into an arbitrary-titled tab group (no prefix)
  clock.advance(50);
  env.state.groups.push({ id: 5, title: 'Custom KWB Task' });
  kwbTab.groupId = 5;
  // Fire immediately without awaiting onCreated first to also verify serialized storage writes
  env.events.tabsOnUpdated.emit(10, { groupId: 5 });
  await bg.flush();

  // First immediate probe saw attached: false, so a follow-up probe timer is scheduled
  assert.equal(clock.pendingCount(), 1);
  assert.equal(Boolean(env.sessionStore.detect.autoGroups[5]), false);

  // 3. KWB attaches debugger shortly after grouping
  clock.advance(100);
  env.setTargets([{ tabId: 10, type: 'page', attached: true }]);

  // Advance to the next scheduled probe (300ms after grouping -> 200ms more)
  clock.advance(200);
  await bg.flush();

  assert.equal(env.sessionStore.detect.autoGroups[5], true);
  assert.equal(env.sessionStore.detect.bornInGroup[10], 5);
  assert.equal(clock.pendingCount(), 0); // probe stopped once confirmed
  assert.equal(env.ops.some(([op]) => op === 'attach'), false);

  // Verify popup state reports the group with source 'auto'
  const popupState = await bg.getState();
  assert.equal(popupState.groups.length, 1);
  assert.equal(popupState.groups[0].title, 'Custom KWB Task');
  assert.equal(popupState.groups[0].source, 'auto');
  assert.equal(popupState.groups[0].keep, false);
  assert.deepEqual(popupState.groups[0].tabs.map((t) => t.id), [10]);

  // 4. Advance past idle limit (30 min) and trigger sweep via alarm
  clock.advance(31 * MIN);
  await Promise.all(env.events.alarmsOnAlarm.emit({ name: 'kwb-tidy-sweep' }));
  await bg.flush();

  // 5. Verify ungroup happened strictly BEFORE remove
  const tabOps = env.ops.filter(([op]) => op === 'ungroup' || op === 'remove');
  assert.deepEqual(tabOps, [['ungroup', 10], ['remove', 10]]);
  assert.deepEqual(env.state.tabs.map((t) => t.id), [1]);
  assert.equal(env.sessionStore.activity[10], undefined);
  assert.equal(env.sessionStore.detect.bornInGroup[10], undefined);
  assert.equal(env.localStore.log.length, 1);
  assert.equal(env.localStore.log[0].source, 'auto');
  bg.clearProbeTimer();
});

test('event flow: dragged-in tab untouched, moved-out tab unmanaged, SW restart resumes probe, group removal cleans up', async () => {
  const clock = makeFakeClock(2_000_000_000_000);
  const env = makeFakeChrome({
    tabs: [
      { id: 1, windowId: 1, pinned: false, audible: false, active: true, groupId: -1, title: 'Home', url: 'https://example.com' },
      { id: 2, windowId: 1, pinned: false, audible: false, active: false, groupId: -1, title: 'User Existing', url: 'https://user.example' },
    ],
    groups: [],
    targets: [],
  });

  // First SW instance: creates KWB tabs 10 & 11 in group 7, then SW gets killed before attach
  let bg = createBackground(env.api, {
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  await bg.flush();

  const t10 = { id: 10, windowId: 1, pinned: false, audible: false, active: false, groupId: -1, title: 'KWB 1', url: 'https://a.example' };
  const t11 = { id: 11, windowId: 1, pinned: false, audible: false, active: false, groupId: -1, title: 'KWB 2', url: 'https://b.example' };
  env.state.tabs.push(t10, t11);
  env.events.tabsOnCreated.emit(t10);
  env.events.tabsOnCreated.emit(t11);

  clock.advance(100);
  env.state.groups.push({ id: 7, title: 'Research' });
  t10.groupId = 7;
  t11.groupId = 7;
  env.events.tabsOnUpdated.emit(10, { groupId: 7 });
  env.events.tabsOnUpdated.emit(11, { groupId: 7 });
  await bg.flush();

  // Simulate SW suspension: clear in-memory timer and create a fresh background instance sharing storage.session
  bg.clearProbeTimer();
  clock.advance(500);
  env.setTargets([{ tabId: 10, type: 'page', attached: true }]);

  bg = createBackground(env.api, {
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  await bg.flush();

  assert.equal(env.sessionStore.detect.autoGroups[7], true);

  // User drags pre-existing tab 2 into KWB group 7
  clock.advance(10_000);
  env.state.tabs.find((t) => t.id === 2).groupId = 7;
  env.events.tabsOnUpdated.emit(2, { groupId: 7 });

  // User moves KWB tab 11 out of group 7
  t11.groupId = -1;
  env.events.tabsOnUpdated.emit(11, { groupId: -1 });
  await bg.flush();

  // Popup should only show tab 10 as managed in group 7
  const st = await bg.getState();
  assert.deepEqual(st.groups.map((g) => [g.id, g.source, g.tabs.map((t) => t.id)]), [[7, 'auto', [10]]]);

  // Idle sweep closes ONLY tab 10; dragged-in tab 2 and moved-out tab 11 stay open
  clock.advance(31 * MIN);
  await bg.sweep();
  await bg.flush();

  assert.deepEqual(env.state.tabs.map((t) => t.id), [1, 2, 11]);
  assert.deepEqual(
    env.ops.filter(([op]) => op === 'ungroup' || op === 'remove'),
    [['ungroup', 10], ['remove', 10]],
  );

  // Removing group 7 cleans up autoGroups[7]
  env.state.groups = [];
  env.events.tabGroupsOnRemoved.emit({ id: 7 });
  await bg.flush();
  assert.equal(env.sessionStore.detect.autoGroups[7], undefined);
  bg.clearProbeTimer();
});
