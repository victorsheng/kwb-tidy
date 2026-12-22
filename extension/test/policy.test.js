import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONFIG,
  BORN_WINDOW_MS,
  PROBE_WINDOW_MS,
  normalizeConfig,
  normalizeDetect,
  isManagedGroup,
  isKeepGroup,
  classifyGroup,
  classifyTab,
  recordTabCreated,
  recordTabGroupChanged,
  applyDebuggerTargets,
  pruneDetect,
  forgetTabFromDetect,
  forgetGroupFromDetect,
  nextProbeDelayMs,
  evaluateTab,
  planReclaim,
} from '../src/policy.js';

const MIN = 60000;
const NOW = 1_000_000_000_000;
const cfg = (o = {}) => normalizeConfig({ ...DEFAULT_CONFIG, ...o });
const tab = (o = {}) => ({
  id: 1, windowId: 1, pinned: false, audible: false, active: false,
  groupId: 10, groupTitle: '🤖 job', ...o,
});
const ev = (t, o = {}) => evaluateTab(t, {
  now: NOW, lastActivity: NOW - 31 * MIN, config: cfg(), focusedWindowId: 1, ...o,
});

test('matching: default prefix, multiple prefixes, non-match', () => {
  assert.equal(isManagedGroup('🤖 task', cfg()), true);
  assert.equal(isManagedGroup('agent:sess', cfg()), true);
  assert.equal(isManagedGroup('work 🤖', cfg()), false);
  assert.equal(isManagedGroup('bot: x', cfg({ prefixes: ['🤖', 'bot:'] })), true);
  assert.equal(isManagedGroup('', cfg()), false);
  assert.equal(isManagedGroup(undefined, cfg()), false);
});

test('[keep] groups are never managed', () => {
  assert.equal(isKeepGroup('🤖 x [keep]'), true);
  assert.equal(isManagedGroup('🤖 x [KEEP]', cfg()), false);
  assert.equal(isManagedGroup('agent:sess [keep]', cfg()), false);

  const detect = { ...normalizeDetect(), autoGroups: { 7: true }, bornInGroup: { 1: 7 } };
  const keptAutoTab = tab({ id: 1, groupId: 7, groupTitle: 'Research [KEEP]' });
  assert.deepEqual(classifyGroup(7, 'Research [KEEP]', cfg(), detect), {
    source: 'auto', managed: false, keep: true, mode: null,
  });
  assert.equal(ev(keptAutoTab, { detect }).eligible, false);
  assert.equal(ev(keptAutoTab, { detect }).reason, 'keep');
  assert.deepEqual(planReclaim([keptAutoTab, tab({ id: 2, groupId: -1, groupTitle: undefined })], {
    now: NOW, activity: { 1: NOW - 60 * MIN }, config: cfg(), focusedWindowId: 1, detect,
  }), []);
});

test('ungrouped tabs are never touched', () => {
  assert.equal(ev(tab({ groupId: -1, groupTitle: undefined })).eligible, false);
});

test('skip rules', () => {
  assert.equal(ev(tab({ pinned: true })).reason, 'pinned');
  assert.equal(ev(tab({ audible: true })).reason, 'audible');
  assert.equal(ev(tab({ active: true })).reason, 'active-in-focused-window');
  assert.equal(ev(tab({ active: true, windowId: 2 })).eligible, true); // active in unfocused window
  assert.equal(ev(tab(), { lastActivity: undefined }).reason, 'no-activity-record');
});

test('idle threshold boundary', () => {
  assert.equal(ev(tab(), { lastActivity: NOW - 30 * MIN + 1 }).eligible, false);
  assert.equal(ev(tab(), { lastActivity: NOW - 30 * MIN }).eligible, true);
  assert.equal(ev(tab(), { config: cfg({ idleMinutes: 5 }), lastActivity: NOW - 5 * MIN }).eligible, true);
});

test('normalizeConfig sanitizes and preserves backward compatibility', () => {
  assert.equal(normalizeConfig({ idleMinutes: -3 }).idleMinutes, 30);
  assert.deepEqual(normalizeConfig({ prefixes: [' a ', ''] }).prefixes, ['a']);
  assert.deepEqual(DEFAULT_CONFIG.prefixes, ['🤖', 'agent:']);
  assert.equal(DEFAULT_CONFIG.autoDetect, true);

  // Old saved config without autoDetect and with only 🤖 prefix
  const oldCfg = normalizeConfig({ prefixes: ['🤖'], idleMinutes: 30, dryRun: false, paused: false });
  assert.equal(oldCfg.autoDetect, true);
  assert.deepEqual(oldCfg.prefixes, ['🤖']);
  assert.equal(normalizeConfig({ autoDetect: false }).autoDetect, false);
});

const old = NOW - 60 * MIN;
const ctx = (o = {}) => ({ now: NOW, activity: {}, config: cfg(), focusedWindowId: 1, ...o });

test('planReclaim closes idle managed tabs only', () => {
  const tabs = [
    tab({ id: 1 }),
    tab({ id: 2, groupId: -1, groupTitle: undefined }),
    tab({ id: 3, groupId: 11, groupTitle: 'other' }),
  ];
  const plan = planReclaim(tabs, ctx({ activity: { 1: old, 2: old, 3: old } }));
  assert.deepEqual(plan.map((p) => [p.tabId, p.action, p.source]), [[1, 'close', 'prefix']]);
});

test('planReclaim never closes the last tab of a window', () => {
  const tabs = [tab({ id: 1 }), tab({ id: 2 })];
  const plan = planReclaim(tabs, ctx({ activity: { 1: old, 2: old } }));
  assert.deepEqual(plan.map((p) => p.action), ['close', 'skip']);
  assert.equal(plan[1].reason, 'last-tab-in-window');
});

test('planReclaim last-tab rule is per window', () => {
  const tabs = [tab({ id: 1, windowId: 1 }), tab({ id: 2, windowId: 2 })];
  const plan = planReclaim(tabs, ctx({ activity: { 1: old, 2: old }, focusedWindowId: 3 }));
  assert.deepEqual(plan.map((p) => p.action), ['skip', 'skip']);
});

test('dryRun reports but does not close, and does not shrink window count', () => {
  const tabs = [tab({ id: 1 }), tab({ id: 2 })];
  const plan = planReclaim(tabs, ctx({ activity: { 1: old, 2: old }, config: cfg({ dryRun: true }) }));
  assert.deepEqual(plan.map((p) => p.action), ['dry-run', 'dry-run']);
});

test('paused yields empty plan', () => {
  const plan = planReclaim([tab(), tab({ id: 2 })], ctx({ activity: { 1: old, 2: old }, config: cfg({ paused: true }) }));
  assert.deepEqual(plan, []);
});

test('recent activity is skipped as not-idle', () => {
  const plan = planReclaim(
    [tab(), tab({ id: 2, groupId: -1, groupTitle: undefined })],
    ctx({ activity: { 1: NOW - 5 * MIN } }),
  );
  assert.equal(plan[0].reason, 'not-idle');
});

// ---- Auto-detection tests --------------------------------------------------

test('auto-detect: arbitrary-titled KWB group is detected and reclaimed', () => {
  let d = normalizeDetect();
  ({ detect: d } = recordTabCreated(d, 10, -1, NOW - 60 * MIN));
  const grouped = recordTabGroupChanged(d, 10, 7, NOW - 60 * MIN + 500);
  d = grouped.detect;
  assert.equal(grouped.shouldProbe, true);
  assert.equal(d.bornInGroup[10], 7);

  // Debugger attaches 1s after grouping
  const probed = applyDebuggerTargets(d, [{ tabId: 10, type: 'page', attached: true }], NOW - 60 * MIN + 1500);
  d = probed.detect;
  assert.deepEqual(probed.newlyDetectedGroups, [7]);
  assert.equal(probed.hasPending, false);
  assert.equal(d.autoGroups[7], true);

  const tabs = [
    tab({ id: 10, groupId: 7, groupTitle: 'PR Review' }),
    tab({ id: 20, groupId: -1, groupTitle: undefined }),
  ];
  const plan = planReclaim(tabs, ctx({ activity: { 10: old, 20: old }, detect: d }));
  assert.deepEqual(plan.map((p) => [p.tabId, p.action, p.source]), [[10, 'close', 'auto']]);
});

test('auto-detect: user-created group without debugger attach is unaffected', () => {
  let d = normalizeDetect();
  const t0 = NOW - 60 * MIN;
  ({ detect: d } = recordTabCreated(d, 10, -1, t0));
  ({ detect: d } = recordTabGroupChanged(d, 10, 8, t0 + 1000));

  // Multiple probes over 15s, never attached
  let res = applyDebuggerTargets(d, [{ tabId: 10, type: 'page', attached: false }], t0 + 5000);
  assert.equal(res.hasPending, true);
  res = applyDebuggerTargets(res.detect, [{ tabId: 10, type: 'page', attached: false }], t0 + 1000 + PROBE_WINDOW_MS);
  d = res.detect;
  assert.equal(res.hasPending, false);
  assert.equal(Boolean(d.autoGroups[8]), false);

  const tabs = [
    tab({ id: 10, groupId: 8, groupTitle: 'My Reading' }),
    tab({ id: 20, groupId: -1, groupTitle: undefined }),
  ];
  assert.deepEqual(planReclaim(tabs, ctx({ activity: { 10: old, 20: old }, detect: d })), []);
});

test('auto-detect: existing tab dragged into KWB group is never reclaimed; moving out unmanages tab', () => {
  let d = normalizeDetect();
  const t0 = NOW - 60 * MIN;
  // KWB tab 10 created & grouped immediately
  ({ detect: d } = recordTabCreated(d, 10, -1, t0));
  ({ detect: d } = recordTabGroupChanged(d, 10, 7, t0 + 200));
  ({ detect: d } = applyDebuggerTargets(d, [{ tabId: 10, type: 'page', attached: true }], t0 + 400));

  // Existing user tab 11 created earlier (> 5s ago), then dragged into group 7
  ({ detect: d } = recordTabCreated(d, 11, -1, t0));
  const dragged = recordTabGroupChanged(d, 11, 7, t0 + BORN_WINDOW_MS + 1);
  d = dragged.detect;
  assert.equal(dragged.shouldProbe, false);
  assert.equal(d.bornInGroup[11], undefined);

  // Also tab 12 with no createdAt record at all (pre-existing tab) in group 7
  const tabs = [
    tab({ id: 10, groupId: 7, groupTitle: 'Arbitrary' }),
    tab({ id: 11, groupId: 7, groupTitle: 'Arbitrary' }),
    tab({ id: 12, groupId: 7, groupTitle: 'Arbitrary' }),
    tab({ id: 99, groupId: -1, groupTitle: undefined }),
  ];
  assert.equal(classifyTab(tabs[1], cfg(), d).reason, 'not-born-in-group');
  assert.equal(ev(tabs[1], { detect: d }).eligible, false);
  assert.equal(ev(tabs[1], { detect: d }).reason, 'not-born-in-group');

  const plan = planReclaim(tabs, ctx({ activity: { 10: old, 11: old, 12: old, 99: old }, detect: d }));
  assert.deepEqual(plan.map((p) => [p.tabId, p.action]), [[10, 'close']]);

  // Tab 10 moved out of group 7 (ungrouped): no longer managed even if dragged back
  ({ detect: d } = recordTabGroupChanged(d, 10, -1, t0 + 1000));
  assert.equal(d.bornInGroup[10], undefined);
  ({ detect: d } = recordTabGroupChanged(d, 10, 7, t0 + 1200));
  assert.equal(d.bornInGroup[10], undefined);
  assert.deepEqual(planReclaim(tabs, ctx({ activity: { 10: old, 11: old, 12: old, 99: old }, detect: d })), []);
});

test('auto-detect: DevTools attached alone does not cause false positive', () => {
  let d = normalizeDetect();
  const t0 = NOW - 60 * MIN;

  // Case 1: existing tab (>5s old) grouped by user while DevTools is attached
  ({ detect: d } = recordTabCreated(d, 10, -1, t0));
  const grouped = recordTabGroupChanged(d, 10, 5, t0 + BORN_WINDOW_MS + 1000);
  d = grouped.detect;
  assert.equal(grouped.shouldProbe, false);
  ({ detect: d } = applyDebuggerTargets(d, [{ tabId: 10, type: 'page', attached: true }], t0 + BORN_WINDOW_MS + 1500));
  assert.equal(Boolean(d.autoGroups[5]), false);

  // Case 2: freshly created ungrouped tab with DevTools attached
  ({ detect: d } = recordTabCreated(d, 20, -1, t0));
  ({ detect: d } = applyDebuggerTargets(d, [{ tabId: 20, type: 'page', attached: true }], t0 + 500));
  assert.deepEqual(d.autoGroups, {});

  // Case 3: non-page target (e.g. worker) attached does not confirm group
  ({ detect: d } = recordTabCreated(d, 30, -1, t0));
  ({ detect: d } = recordTabGroupChanged(d, 30, 6, t0 + 100));
  ({ detect: d } = applyDebuggerTargets(d, [{ tabId: 30, type: 'worker', attached: true }], t0 + 200));
  assert.equal(Boolean(d.autoGroups[6]), false);

  const tabs = [
    tab({ id: 10, groupId: 5, groupTitle: 'Debugging' }),
    tab({ id: 20, groupId: -1, groupTitle: undefined }),
    tab({ id: 30, groupId: 6, groupTitle: 'Worker Group' }),
    tab({ id: 99, groupId: -1, groupTitle: undefined }),
  ];
  assert.deepEqual(planReclaim(tabs, ctx({ activity: { 10: old, 20: old, 30: old, 99: old }, detect: d })), []);
});

test('autoDetect disabled ignores auto-detected groups and built-in agent: fallback', () => {
  const detect = { ...normalizeDetect(), autoGroups: { 7: true }, bornInGroup: { 1: 7 } };
  const offOldCfg = normalizeConfig({ prefixes: ['🤖'], autoDetect: false });

  const tabs = [
    tab({ id: 1, groupId: 7, groupTitle: 'Arbitrary' }),
    tab({ id: 2, groupId: 8, groupTitle: 'agent:sess1' }),
    tab({ id: 3, groupId: 9, groupTitle: '🤖 explicit' }),
    tab({ id: 99, groupId: -1, groupTitle: undefined }),
  ];
  const plan = planReclaim(tabs, ctx({
    activity: { 1: old, 2: old, 3: old, 99: old },
    config: offOldCfg,
    detect,
  }));
  assert.deepEqual(plan.map((p) => [p.tabId, p.action, p.source]), [[3, 'close', 'prefix']]);
});

test('old config compatibility: saved config with only 🤖 still manages agent: via autoDetect', () => {
  const oldCfg = normalizeConfig({ prefixes: ['🤖'], idleMinutes: 30, dryRun: false, paused: false });
  assert.equal(oldCfg.autoDetect, true);

  // Even with empty detect (e.g., after browser restart), agent: groups work as auto-detected
  const agentTab = tab({ id: 1, groupId: 12, groupTitle: 'agent:my-session' });
  const keepAgentTab = tab({ id: 2, groupId: 13, groupTitle: 'agent:keep-me [keep]' });
  const otherTab = tab({ id: 3, groupId: -1, groupTitle: undefined });

  assert.deepEqual(classifyGroup(12, 'agent:my-session', oldCfg), {
    source: 'auto', managed: true, keep: false, mode: 'group',
  });
  const plan = planReclaim([agentTab, keepAgentTab, otherTab], ctx({
    activity: { 1: old, 2: old, 3: old },
    config: oldCfg,
  }));
  assert.deepEqual(plan.map((p) => [p.tabId, p.action, p.source]), [[1, 'close', 'auto']]);

  // Fresh default config recognizes agent: as configured prefix
  assert.deepEqual(classifyGroup(12, 'agent:my-session', cfg()), {
    source: 'prefix', managed: true, keep: false, mode: 'group',
  });
});

test('pruneDetect, forgetTabFromDetect, forgetGroupFromDetect, and nextProbeDelayMs', () => {
  let d = normalizeDetect({
    createdAt: { 1: NOW - 1000, 2: NOW - 10000, 3: NOW - 1000 },
    bornInGroup: { 10: 5, 11: 5, 12: 6 },
    autoGroups: { 5: true, 6: true },
    pendingProbes: { 10: { groupId: 5, enteredAt: NOW - 500 }, 13: { groupId: 9, enteredAt: NOW - 200 } },
  });

  // Tab 1 live & fresh, tab 2 expired, tab 3 vanished; tab 10 in group 5, tab 11 moved to group 99, group 6 vanished
  d = pruneDetect(
    d,
    [{ id: 1, groupId: -1 }, { id: 2, groupId: -1 }, { id: 10, groupId: 5 }, { id: 11, groupId: 99 }],
    [{ id: 5 }, { id: 99 }],
    NOW,
  );
  assert.deepEqual(d.createdAt, { 1: NOW - 1000 });
  assert.deepEqual(d.bornInGroup, { 10: 5 });
  assert.deepEqual(d.autoGroups, { 5: true });
  assert.deepEqual(d.pendingProbes, {});

  // Forgetting a single tab preserves autoGroups for the group
  const afterTabForget = forgetTabFromDetect(d, 10);
  assert.equal(afterTabForget.bornInGroup[10], undefined);
  assert.equal(afterTabForget.autoGroups[5], true);

  // Forgetting the group clears autoGroups and any bornInGroup/pendingProbes referencing it
  const afterGroupForget = forgetGroupFromDetect(d, 5);
  assert.deepEqual(afterGroupForget.autoGroups, {});
  assert.deepEqual(afterGroupForget.bornInGroup, {});

  // Next probe delay calculation
  const withProbe = normalizeDetect({ pendingProbes: { 20: { groupId: 7, enteredAt: NOW - 200 } } });
  assert.equal(nextProbeDelayMs(withProbe, NOW), 100); // next tick is 300ms -> 100ms remaining
  assert.equal(nextProbeDelayMs(normalizeDetect(), NOW), null);
});
