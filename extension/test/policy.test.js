import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONFIG, normalizeConfig, isManagedGroup, isKeepGroup, evaluateTab, planReclaim,
} from '../src/policy.js';

const MIN = 60000;
const NOW = 1_000_000_000_000;
const cfg = (o = {}) => normalizeConfig({ ...DEFAULT_CONFIG, ...o });
const tab = (o = {}) => ({ id: 1, windowId: 1, pinned: false, audible: false, active: false, groupTitle: '🤖 job', ...o });
const ev = (t, o = {}) => evaluateTab(t, { now: NOW, lastActivity: NOW - 31 * MIN, config: cfg(), focusedWindowId: 1, ...o });

test('matching: default prefix, multiple prefixes, non-match', () => {
  assert.equal(isManagedGroup('🤖 task', cfg()), true);
  assert.equal(isManagedGroup('work 🤖', cfg()), false);
  assert.equal(isManagedGroup('bot: x', cfg({ prefixes: ['🤖', 'bot:'] })), true);
  assert.equal(isManagedGroup('', cfg()), false);
  assert.equal(isManagedGroup(undefined, cfg()), false);
});

test('[keep] groups are never managed', () => {
  assert.equal(isKeepGroup('🤖 x [keep]'), true);
  assert.equal(isManagedGroup('🤖 x [KEEP]', cfg()), false);
});

test('ungrouped tabs are never touched', () => {
  assert.equal(ev(tab({ groupTitle: undefined })).eligible, false);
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

test('normalizeConfig sanitizes', () => {
  assert.equal(normalizeConfig({ idleMinutes: -3 }).idleMinutes, 30);
  assert.deepEqual(normalizeConfig({ prefixes: [' a ', ''] }).prefixes, ['a']);
});

const old = NOW - 60 * MIN;
const ctx = (o = {}) => ({ now: NOW, activity: {}, config: cfg(), focusedWindowId: 1, ...o });

test('planReclaim closes idle managed tabs only', () => {
  const tabs = [tab({ id: 1 }), tab({ id: 2, groupTitle: undefined }), tab({ id: 3, groupTitle: 'other' })];
  const plan = planReclaim(tabs, ctx({ activity: { 1: old, 2: old, 3: old } }));
  assert.deepEqual(plan.map((p) => [p.tabId, p.action]), [[1, 'close']]);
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
  const plan = planReclaim([tab(), tab({ id: 2, groupTitle: undefined })], ctx({ activity: { 1: NOW - 5 * MIN } }));
  assert.equal(plan[0].reason, 'not-idle');
});
