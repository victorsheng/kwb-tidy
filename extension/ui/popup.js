const $ = (id) => document.getElementById(id);
const send = (type) => chrome.runtime.sendMessage({ type });

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

async function render() {
  const s = await send('getState');
  const c = s.config;
  $('status').textContent =
    `${c.paused ? 'PAUSED' : 'active'} | idle limit ${c.idleMinutes} min${c.autoDetect ? '' : ' | auto-detect off'}${c.dryRun ? ' | dry run' : ''}`;
  $('pause').textContent = c.paused ? 'Resume' : 'Pause';
  const g = $('groups');
  g.replaceChildren();
  if (!s.groups.length) g.append(el('div', 'No matching groups.', 'muted'));
  for (const grp of s.groups) {
    const header = el('div', undefined, 'g');
    header.append(
      el('span', (grp.title || '(untitled)') + (grp.keep ? ' (kept)' : '')),
      el('span', grp.source === 'auto' ? 'auto' : 'prefix', 'badge'),
    );
    g.append(header);
    for (const t of grp.tabs) {
      const row = el('div', undefined, 't');
      row.append(el('span', t.title || t.url), el('span', `${t.idleMinutes} min`, 'muted'));
      g.append(row);
    }
  }
  const l = $('log');
  l.replaceChildren();
  if (!s.log.length) l.append(el('div', 'Nothing yet.', 'muted'));
  for (const e of s.log) {
    const when = new Date(e.time).toLocaleString();
    l.append(el('div', `${when} ${e.dryRun ? '[dry] ' : ''}${e.group}: ${e.title || e.url} (idle ${e.idleMinutes} min)${e.error ? ' ERROR ' + e.error : ''}`));
  }
}

$('sweep').onclick = async () => { await send('sweepNow'); render(); };
$('pause').onclick = async () => { await send('togglePause'); render(); };
$('opts').onclick = (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); };
render();
