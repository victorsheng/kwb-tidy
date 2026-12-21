const DEFAULTS = { prefixes: ['🤖'], idleMinutes: 30, dryRun: false, paused: false };
const $ = (id) => document.getElementById(id);

async function load() {
  const { config } = await chrome.storage.local.get('config');
  const c = { ...DEFAULTS, ...(config || {}) };
  $('prefixes').value = c.prefixes.join('\n');
  $('idle').value = c.idleMinutes;
  $('dry').checked = c.dryRun;
  $('paused').checked = c.paused;
}

$('save').onclick = async () => {
  const prefixes = $('prefixes').value.split('\n').map((s) => s.trim()).filter(Boolean);
  const idle = Number($('idle').value);
  const config = {
    prefixes: prefixes.length ? prefixes : DEFAULTS.prefixes,
    idleMinutes: Number.isFinite(idle) && idle > 0 ? idle : DEFAULTS.idleMinutes,
    dryRun: $('dry').checked,
    paused: $('paused').checked,
  };
  await chrome.storage.local.set({ config });
  $('msg').textContent = 'Saved.';
  await load();
};
load();
