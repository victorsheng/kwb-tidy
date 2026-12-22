import { DEFAULT_CONFIG, normalizeConfig } from '../src/policy.js';

const $ = (id) => document.getElementById(id);

async function load() {
  const { config } = await chrome.storage.local.get('config');
  const c = normalizeConfig(config || {});
  $('prefixes').value = c.prefixes.join('\n');
  $('autoDetect').checked = c.autoDetect;
  $('idle').value = c.idleMinutes;
  $('dry').checked = c.dryRun;
  $('paused').checked = c.paused;
}

$('save').onclick = async () => {
  const prefixes = $('prefixes').value.split('\n').map((s) => s.trim()).filter(Boolean);
  const idle = Number($('idle').value);
  const config = normalizeConfig({
    prefixes: prefixes.length ? prefixes : DEFAULT_CONFIG.prefixes,
    autoDetect: $('autoDetect').checked,
    idleMinutes: Number.isFinite(idle) && idle > 0 ? idle : DEFAULT_CONFIG.idleMinutes,
    dryRun: $('dry').checked,
    paused: $('paused').checked,
  });
  await chrome.storage.local.set({ config });
  $('msg').textContent = 'Saved.';
  await load();
};
load();
