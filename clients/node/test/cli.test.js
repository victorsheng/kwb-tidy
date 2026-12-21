import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../bin/kwb-tidy.js');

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

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('close', (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
}

describe('kwb-tidy CLI', () => {
  it('prints usage with --help', async () => {
    const res = await runCli(['--help']);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /Usage:/);
    assert.match(res.stdout, /kwb-tidy status/);
    assert.match(res.stdout, /kwb-tidy cleanup/);
    assert.match(res.stdout, /kwb-tidy exec/);
  });

  it('status prints daemon status and capabilities.tab_lifecycle', async () => {
    const daemon = await startMockDaemon(({ method, url }) => {
      if (method === 'GET' && url === '/status') {
        return {
          payload: {
            status: 'running',
            version: '2.0.0',
            capabilities: { tab_lifecycle: 1 },
          },
        };
      }
      return { status: 404, payload: { ok: false } };
    });

    try {
      const res = await runCli(['status'], { KWB_URL: daemon.baseUrl });
      assert.equal(res.code, 0);
      assert.match(res.stdout, /capabilities\.tab_lifecycle: 1 \(supported\)/);
      assert.match(res.stdout, /status: running/);
    } finally {
      await daemon.close();
    }
  });

  it('cleanup cleans multiple sessions and reports closed tab counts', async () => {
    const daemon = await startMockDaemon(({ body }) => {
      if (body.action === 'list_tabs') {
        if (body.session === 'sess-a') {
          return { payload: { ok: true, data: { success: true, workId: 'wa' } } };
        }
        return { payload: { ok: true, data: { success: true, tabs: [] } } };
      }
      if (body.action === 'finish_browser_work') {
        return { payload: { ok: true, data: { success: true, closed: 2 } } };
      }
      if (body.action === 'close_session') {
        return { payload: { ok: true, data: { success: true, closed: 1 } } };
      }
      return { payload: { ok: true, data: {} } };
    });

    try {
      const res = await runCli(['cleanup', 'sess-a', 'sess-b'], {
        KWB_URL: daemon.baseUrl,
      });
      assert.equal(res.code, 0);
      assert.match(res.stdout, /sess-a: closed 2 tab\(s\) \(via finish_browser_work\)/);
      assert.match(res.stdout, /sess-b: closed 1 tab\(s\) \(via close_session\)/);
    } finally {
      await daemon.close();
    }
  });

  it('exec sets KIMI_WEBBRIDGE_SESSION, passes exit code 0, and cleans up', async () => {
    const daemon = await startMockDaemon(({ body }) => {
      if (body.action === 'list_tabs') {
        return { payload: { ok: true, data: { success: true, workId: 'w-exec-ok' } } };
      }
      if (body.action === 'finish_browser_work') {
        return { payload: { ok: true, data: { success: true, closed: 2 } } };
      }
      return { payload: { ok: true, data: {} } };
    });

    try {
      const res = await runCli(
        [
          'exec',
          'exec-ok',
          '--',
          process.execPath,
          '-e',
          'process.stdout.write(process.env.KIMI_WEBBRIDGE_SESSION || "")',
        ],
        { KWB_URL: daemon.baseUrl },
      );

      assert.equal(res.code, 0);
      assert.equal(res.stdout, 'exec-ok');
      assert.deepEqual(
        daemon.requests.map((r) => [r.body.session, r.body.action]),
        [
          ['exec-ok', 'list_tabs'],
          ['exec-ok', 'finish_browser_work'],
        ],
      );
    } finally {
      await daemon.close();
    }
  });

  it('exec passes through non-zero exit code AND still cleans up on failure', async () => {
    const daemon = await startMockDaemon(({ body }) => {
      if (body.action === 'list_tabs') {
        return { payload: { ok: true, data: { success: true, tabs: [] } } };
      }
      if (body.action === 'close_session') {
        return { payload: { ok: true, data: { success: true, closed: 1 } } };
      }
      return { payload: { ok: true, data: {} } };
    });

    try {
      const res = await runCli(
        ['exec', 'exec-fail', '--', process.execPath, '-e', 'process.exit(42)'],
        { KWB_URL: daemon.baseUrl },
      );

      assert.equal(res.code, 42);
      assert.deepEqual(
        daemon.requests.map((r) => [r.body.session, r.body.action]),
        [
          ['exec-fail', 'list_tabs'],
          ['exec-fail', 'close_session'],
        ],
      );
    } finally {
      await daemon.close();
    }
  });

  it('exec skips cleanup when --keep is set', async () => {
    const daemon = await startMockDaemon(() => ({ payload: { ok: true, data: {} } }));

    try {
      const res = await runCli(
        ['exec', 'exec-keep', '--keep', '--', process.execPath, '-e', 'process.exit(7)'],
        { KWB_URL: daemon.baseUrl },
      );

      assert.equal(res.code, 7);
      assert.equal(daemon.requests.length, 0);
    } finally {
      await daemon.close();
    }
  });

  it('exec cleans up and returns 143 when interrupted by SIGTERM', async () => {
    const daemon = await startMockDaemon(({ body }) => {
      if (body.action === 'list_tabs') {
        return { payload: { ok: true, data: { success: true, workId: 'w-sig' } } };
      }
      if (body.action === 'finish_browser_work') {
        return { payload: { ok: true, data: { success: true, closed: 1 } } };
      }
      return { payload: { ok: true, data: {} } };
    });

    try {
      const child = spawn(
        process.execPath,
        [
          CLI_PATH,
          'exec',
          'exec-sig',
          '--',
          process.execPath,
          '-e',
          'console.log("READY"); setInterval(() => {}, 1000);',
        ],
        {
          env: { ...process.env, KWB_URL: daemon.baseUrl },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      await new Promise((resolve, reject) => {
        let buf = '';
        child.stdout.on('data', (d) => {
          buf += d.toString('utf8');
          if (buf.includes('READY')) {
            resolve();
          }
        });
        child.on('exit', (code) => reject(new Error(`Exited early with ${code}`)));
      });

      child.kill('SIGTERM');
      const exitCode = await new Promise((resolve) => {
        child.on('close', (code) => resolve(code));
      });

      assert.equal(exitCode, 143);
      assert.deepEqual(
        daemon.requests.map((r) => [r.body.session, r.body.action]),
        [
          ['exec-sig', 'list_tabs'],
          ['exec-sig', 'finish_browser_work'],
        ],
      );
    } finally {
      await daemon.close();
    }
  });
});
