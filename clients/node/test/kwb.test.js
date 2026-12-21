import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  KwbClient,
  KwbError,
  withSession,
  applyGroupPrefix,
  getStatus,
} from '../kwb.js';

/**
 * Start an ephemeral mock KWB daemon on 127.0.0.1:0 (never touches port 10086).
 */
async function startMockDaemon(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method, url: req.url, body });

      const result = handler({ method: req.method, url: req.url, body, requests });
      const status = result?.status ?? 200;
      const payload = result?.payload ?? { ok: true, data: {} };
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe('group_title prefixing', () => {
  const savedPrefix = process.env.KWB_TIDY_PREFIX;

  afterEach(() => {
    if (savedPrefix === undefined) {
      delete process.env.KWB_TIDY_PREFIX;
    } else {
      process.env.KWB_TIDY_PREFIX = savedPrefix;
    }
  });

  it('adds default robot prefix and avoids double-prefixing', () => {
    delete process.env.KWB_TIDY_PREFIX;
    assert.equal(applyGroupPrefix('Research'), '🤖 Research');
    assert.equal(applyGroupPrefix('🤖 Research'), '🤖 Research');
    assert.equal(applyGroupPrefix(''), '');
    assert.equal(applyGroupPrefix(undefined), undefined);
  });

  it('respects KWB_TIDY_PREFIX env var including empty string', () => {
    process.env.KWB_TIDY_PREFIX = '[bot] ';
    assert.equal(applyGroupPrefix('Docs'), '[bot] Docs');
    assert.equal(applyGroupPrefix('[bot] Docs'), '[bot] Docs');

    process.env.KWB_TIDY_PREFIX = '';
    assert.equal(applyGroupPrefix('Plain'), 'Plain');
  });

  it('applies prefix in navigate() and uses default groupTitle on first navigate only', async () => {
    delete process.env.KWB_TIDY_PREFIX;
    const daemon = await startMockDaemon(({ body }) => {
      if (body?.action === 'navigate') {
        return {
          payload: {
            ok: true,
            data: { success: true, url: body.args.url, tabId: 1, workId: 'w-first' },
          },
        };
      }
      return { payload: { ok: true, data: {} } };
    });

    try {
      const client = new KwbClient('prefix-test', {
        url: daemon.baseUrl,
        groupTitle: 'Search task',
      });

      await client.navigate('https://example.com/1', { newTab: true });
      await client.navigate('https://example.com/2', { newTab: true });
      await client.navigate('https://example.com/3', {
        newTab: true,
        groupTitle: '🤖 Already prefixed',
      });

      assert.equal(client.workId, 'w-first');
      assert.equal(daemon.requests.length, 3);
      assert.equal(daemon.requests[0].body.session, 'prefix-test');
      assert.equal(daemon.requests[0].body.args.group_title, '🤖 Search task');
      assert.equal(daemon.requests[1].body.args.group_title, undefined);
      assert.equal(daemon.requests[2].body.args.group_title, '🤖 Already prefixed');
    } finally {
      await daemon.close();
    }
  });
});

describe('KwbClient status & KWB_URL env override', () => {
  const savedUrl = process.env.KWB_URL;

  afterEach(() => {
    if (savedUrl === undefined) {
      delete process.env.KWB_URL;
    } else {
      process.env.KWB_URL = savedUrl;
    }
  });

  it('reads GET /status via KWB_URL override', async () => {
    const daemon = await startMockDaemon(({ method, url }) => {
      assert.equal(method, 'GET');
      assert.equal(url, '/status');
      return {
        payload: {
          status: 'running',
          capabilities: { tab_lifecycle: 1 },
        },
      };
    });

    try {
      process.env.KWB_URL = daemon.baseUrl;
      const status = await getStatus();
      assert.equal(status.capabilities.tab_lifecycle, 1);

      const client = new KwbClient('status-sess');
      const status2 = await client.status();
      assert.equal(status2.status, 'running');
    } finally {
      await daemon.close();
    }
  });
});

describe('cleanup 3-tier fallback chain', () => {
  it('Tier 1: calls finish_browser_work directly using workId from navigate', async () => {
    const daemon = await startMockDaemon(({ body }) => {
      if (body.action === 'navigate') {
        return { payload: { ok: true, data: { success: true, tabId: 10, workId: 'w-1' } } };
      }
      if (body.action === 'finish_browser_work') {
        return {
          payload: {
            ok: true,
            data: { success: true, closed: 2, closedTabIds: [10, 11] },
          },
        };
      }
      throw new Error(`Unexpected action: ${body.action}`);
    });

    try {
      const client = new KwbClient('tier1', { url: daemon.baseUrl });
      await client.navigate('https://example.com', { newTab: true });
      const res = await client.cleanup();

      assert.equal(res.ok, true);
      assert.equal(res.method, 'finish_browser_work');
      assert.equal(res.closed, 2);
      assert.equal(client.workId, null);

      const actions = daemon.requests.map((r) => r.body.action);
      assert.deepEqual(actions, ['navigate', 'finish_browser_work']);
      assert.deepEqual(daemon.requests[1].body.args, { workId: 'w-1' });
    } finally {
      await daemon.close();
    }
  });

  it('Tier 2: queries list_tabs for workId when none recorded, then calls finish_browser_work', async () => {
    const daemon = await startMockDaemon(({ body }) => {
      if (body.action === 'list_tabs') {
        return {
          payload: {
            ok: true,
            data: {
              success: true,
              workId: 'w-from-list',
              tabs: [{ tabId: 20, url: 'https://example.com', borrowed: false }],
            },
          },
        };
      }
      if (body.action === 'finish_browser_work') {
        return { payload: { ok: true, data: { success: true, closed: 1 } } };
      }
      throw new Error(`Unexpected action: ${body.action}`);
    });

    try {
      const client = new KwbClient('tier2', { url: daemon.baseUrl });
      const res = await client.cleanup();

      assert.equal(res.ok, true);
      assert.equal(res.method, 'finish_browser_work');
      assert.equal(res.viaListTabs, true);
      assert.equal(res.closed, 1);

      const actions = daemon.requests.map((r) => r.body.action);
      assert.deepEqual(actions, ['list_tabs', 'finish_browser_work']);
      assert.deepEqual(daemon.requests[1].body.args, { workId: 'w-from-list' });
    } finally {
      await daemon.close();
    }
  });

  it('Tier 2 recovery: falls through to list_tabs when cached workId fails finish_browser_work', async () => {
    const daemon = await startMockDaemon(({ body }) => {
      if (body.action === 'navigate') {
        return { payload: { ok: true, data: { success: true, workId: 'w-stale' } } };
      }
      if (body.action === 'finish_browser_work' && body.args.workId === 'w-stale') {
        return {
          status: 400,
          payload: { ok: false, error: { code: 'stale_work_id', message: 'stale' } },
        };
      }
      if (body.action === 'list_tabs') {
        return {
          payload: {
            ok: true,
            data: { success: true, tabs: [{ tabId: 5, workId: 'w-fresh' }] },
          },
        };
      }
      if (body.action === 'finish_browser_work' && body.args.workId === 'w-fresh') {
        return { payload: { ok: true, data: { success: true, closed: 1 } } };
      }
      throw new Error(`Unexpected action: ${body.action}`);
    });

    try {
      const client = new KwbClient('tier2-recover', { url: daemon.baseUrl });
      await client.navigate('https://example.com');
      const res = await client.cleanup();

      assert.equal(res.ok, true);
      assert.equal(res.workId, 'w-fresh');
      assert.equal(res.closed, 1);
      const actions = daemon.requests.map((r) => r.body.action);
      assert.deepEqual(actions, [
        'navigate',
        'finish_browser_work',
        'list_tabs',
        'finish_browser_work',
      ]);
    } finally {
      await daemon.close();
    }
  });

  it('Tier 3: falls back to close_session({mode:"explicit"}) when no workId is available', async () => {
    const daemon = await startMockDaemon(({ body }) => {
      if (body.action === 'list_tabs') {
        return { payload: { ok: true, data: { success: true, tabs: [] } } };
      }
      if (body.action === 'close_session') {
        return { payload: { ok: true, data: { success: true, closed: 3 } } };
      }
      throw new Error(`Unexpected action: ${body.action}`);
    });

    try {
      const client = new KwbClient('tier3', { url: daemon.baseUrl });
      const res = await client.cleanup();

      assert.equal(res.ok, true);
      assert.equal(res.method, 'close_session');
      assert.equal(res.closed, 3);
      const actions = daemon.requests.map((r) => r.body.action);
      assert.deepEqual(actions, ['list_tabs', 'close_session']);
      assert.deepEqual(daemon.requests[1].body.args, { mode: 'explicit' });
    } finally {
      await daemon.close();
    }
  });

  it('Tier 3 full chain: finish_browser_work fails -> list_tabs fails -> close_session succeeds', async () => {
    const daemon = await startMockDaemon(({ body }) => {
      if (body.action === 'navigate') {
        return { payload: { ok: true, data: { success: true, workId: 'w-bad' } } };
      }
      if (body.action === 'finish_browser_work') {
        return {
          status: 500,
          payload: { ok: false, error: { code: 'unsupported', message: 'not supported' } },
        };
      }
      if (body.action === 'list_tabs') {
        return {
          status: 500,
          payload: { ok: false, error: { code: 'err', message: 'list failed' } },
        };
      }
      if (body.action === 'close_session') {
        return { payload: { ok: true, data: { success: true, closed: 1 } } };
      }
      throw new Error(`Unexpected action: ${body.action}`);
    });

    try {
      const client = new KwbClient('tier3-full', { url: daemon.baseUrl });
      await client.navigate('https://example.com');
      const res = await client.cleanup();

      assert.equal(res.ok, true);
      assert.equal(res.method, 'close_session');
      assert.equal(res.closed, 1);
      assert.deepEqual(
        daemon.requests.map((r) => r.body.action),
        ['navigate', 'finish_browser_work', 'list_tabs', 'close_session'],
      );
      assert.deepEqual(daemon.requests[3].body.args, { mode: 'explicit' });
    } finally {
      await daemon.close();
    }
  });

  it('warns to stderr and never throws when all cleanup tiers fail', async () => {
    const daemon = await startMockDaemon(() => ({
      status: 500,
      payload: { ok: false, error: { code: 'extension_not_connected', message: 'offline' } },
    }));

    const stderrChunks = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, ...args) => {
      stderrChunks.push(String(chunk));
      return true;
    };

    try {
      const client = new KwbClient('all-fail', { url: daemon.baseUrl });
      const res = await client.cleanup();
      assert.equal(res.ok, false);
      assert.equal(res.method, 'failed');
      assert.equal(res.closed, 0);
      assert.ok(res.error instanceof KwbError);
      assert.match(stderrChunks.join(''), /cleanup failed for session "all-fail"/);
    } finally {
      process.stderr.write = origWrite;
      await daemon.close();
    }
  });
});

describe('withSession', () => {
  let daemon;

  beforeEach(async () => {
    daemon = await startMockDaemon(({ body }) => {
      if (body.action === 'navigate') {
        return { payload: { ok: true, data: { success: true, workId: 'w-sess' } } };
      }
      if (body.action === 'finish_browser_work') {
        return { payload: { ok: true, data: { success: true, closed: 1 } } };
      }
      if (body.action === 'list_tabs') {
        return { payload: { ok: true, data: { success: true, tabs: [] } } };
      }
      if (body.action === 'close_session') {
        return { payload: { ok: true, data: { success: true, closed: 1 } } };
      }
      return { payload: { ok: true, data: {} } };
    });
  });

  afterEach(async () => {
    await daemon.close();
  });

  it('cleans up on normal return and removes signal listeners', async () => {
    const beforeInt = process.listenerCount('SIGINT');
    const beforeTerm = process.listenerCount('SIGTERM');

    const value = await withSession(
      'ws-ok',
      async (client) => {
        await client.navigate('https://example.com', { newTab: true });
        return 42;
      },
      { url: daemon.baseUrl, groupTitle: 'Demo' },
    );

    assert.equal(value, 42);
    assert.equal(process.listenerCount('SIGINT'), beforeInt);
    assert.equal(process.listenerCount('SIGTERM'), beforeTerm);
    assert.deepEqual(
      daemon.requests.map((r) => r.body.action),
      ['navigate', 'finish_browser_work'],
    );
    assert.equal(daemon.requests[0].body.args.group_title, '🤖 Demo');
  });

  it('cleans up when callback throws and rethrows original error', async () => {
    const beforeInt = process.listenerCount('SIGINT');
    const beforeTerm = process.listenerCount('SIGTERM');

    await assert.rejects(
      () =>
        withSession(
          'ws-err',
          async (client) => {
            await client.navigate('https://example.com');
            throw new Error('boom');
          },
          { url: daemon.baseUrl },
        ),
      /boom/,
    );

    assert.equal(process.listenerCount('SIGINT'), beforeInt);
    assert.equal(process.listenerCount('SIGTERM'), beforeTerm);
    assert.deepEqual(
      daemon.requests.map((r) => r.body.action),
      ['navigate', 'finish_browser_work'],
    );
  });

  it('skips cleanup when keep=true', async () => {
    await withSession(
      'ws-keep',
      async (client) => {
        await client.navigate('https://example.com');
      },
      { url: daemon.baseUrl, keep: true },
    );

    assert.deepEqual(
      daemon.requests.map((r) => r.body.action),
      ['navigate'],
    );
  });

  it('runs cleanup and exits with 130 on SIGINT and 143 on SIGTERM', async () => {
    for (const [signal, expectedCode] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ]) {
      daemon.requests.length = 0;
      let exitCode = null;
      let resolveExit;
      const exited = new Promise((r) => {
        resolveExit = r;
      });
      let releaseFn;
      const fnHold = new Promise((r) => {
        releaseFn = r;
      });

      const runPromise = withSession(
        `ws-${signal}`,
        async (client) => {
          await client.navigate('https://example.com');
          process.emit(signal);
          await fnHold;
        },
        {
          url: daemon.baseUrl,
          exit: (code) => {
            exitCode = code;
            resolveExit();
            releaseFn();
          },
        },
      );

      await exited;
      await runPromise;

      assert.equal(exitCode, expectedCode);
      assert.deepEqual(
        daemon.requests.map((r) => r.body.action),
        ['navigate', 'finish_browser_work'],
      );
    }
  });
});
