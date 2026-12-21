/**
 * Zero-dependency Node.js client for Kimi WebBridge (KWB) with guaranteed
 * session cleanup and tab-group prefixing.
 *
 * Unofficial client; not affiliated with Kimi / Moonshot AI.
 */

export const DEFAULT_URL = 'http://127.0.0.1:10086';
export const DEFAULT_PREFIX = '🤖 ';
export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Structured error thrown when a KWB daemon request fails.
 */
export class KwbError extends Error {
  constructor(message, { code, status, action, session, details } = {}) {
    super(message);
    this.name = 'KwbError';
    this.code = code ?? null;
    this.status = status ?? null;
    this.action = action ?? null;
    this.session = session ?? null;
    this.details = details ?? null;
  }
}

/**
 * Resolve the daemon base URL from an explicit value, KWB_URL env var, or default.
 */
export function resolveBaseUrl(url) {
  const raw = url || process.env.KWB_URL || DEFAULT_URL;
  return String(raw).replace(/\/+$/, '');
}

/**
 * Resolve the tab-group title prefix from an explicit value, KWB_TIDY_PREFIX, or default.
 */
export function resolvePrefix(prefix) {
  if (prefix !== undefined && prefix !== null) {
    return String(prefix);
  }
  if (process.env.KWB_TIDY_PREFIX !== undefined) {
    return process.env.KWB_TIDY_PREFIX;
  }
  return DEFAULT_PREFIX;
}

/**
 * Prepend the configured prefix to a tab-group title if not already present.
 */
export function applyGroupPrefix(title, prefix) {
  if (title === undefined || title === null || title === '') {
    return title;
  }
  const str = String(title);
  const resolved = resolvePrefix(prefix);
  if (!resolved || str.startsWith(resolved)) {
    return str;
  }
  return `${resolved}${str}`;
}

/**
 * Extract closed tab count from a KWB cleanup response payload.
 */
function countClosed(data) {
  if (!data || typeof data !== 'object') {
    return 0;
  }
  if (typeof data.closed === 'number' && Number.isFinite(data.closed)) {
    return data.closed;
  }
  if (Array.isArray(data.closedTabIds)) {
    return data.closedTabIds.length;
  }
  return 0;
}

/**
 * Extract a workId from a KWB response (top-level or per-tab metadata).
 */
function extractWorkId(data) {
  if (!data || typeof data !== 'object') {
    return null;
  }
  if (typeof data.workId === 'string' && data.workId.length > 0) {
    return data.workId;
  }
  if (Array.isArray(data.tabs)) {
    for (const tab of data.tabs) {
      if (tab && typeof tab.workId === 'string' && tab.workId.length > 0) {
        return tab.workId;
      }
    }
  }
  return null;
}

/**
 * Query GET /status on the KWB daemon.
 */
export async function getStatus({ url, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const baseUrl = resolveBaseUrl(url);
  const endpoint = `${baseUrl}/status`;
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new KwbError(`Failed to reach KWB daemon at ${endpoint}: ${err.message}`, {
      code: 'network_error',
      details: err,
    });
  }

  const text = await res.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch (err) {
    throw new KwbError(`Invalid JSON from ${endpoint} (HTTP ${res.status})`, {
      code: 'invalid_json',
      status: res.status,
      details: text.slice(0, 200),
    });
  }

  if (!res.ok) {
    throw new KwbError(
      payload?.error?.message || `GET /status failed with HTTP ${res.status}`,
      {
        code: payload?.error?.code || 'http_error',
        status: res.status,
        details: payload,
      },
    );
  }

  return payload;
}

/**
 * Session-scoped client for Kimi WebBridge.
 */
export class KwbClient {
  constructor(session, { url, prefix, groupTitle, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    if (typeof session !== 'string' || session.trim() === '') {
      throw new TypeError('session must be a non-empty string');
    }
    this.session = session;
    this.url = resolveBaseUrl(url);
    this._prefix = prefix;
    this.groupTitle = groupTitle ?? null;
    this.timeoutMs = timeoutMs;
    this.workId = null;
    this._navigated = false;
  }

  /**
   * Fetch daemon status (GET /status).
   */
  async status() {
    return getStatus({ url: this.url, timeoutMs: this.timeoutMs });
  }

  /**
   * Send a command to POST /command with session as a top-level field.
   */
  async command(action, args = {}) {
    if (typeof action !== 'string' || action.trim() === '') {
      throw new TypeError('action must be a non-empty string');
    }

    const endpoint = `${this.url}/command`;
    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          args: args ?? {},
          session: this.session,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new KwbError(
        `KWB command "${action}" failed to reach ${endpoint}: ${err.message}`,
        {
          code: 'network_error',
          action,
          session: this.session,
          details: err,
        },
      );
    }

    const text = await res.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      throw new KwbError(
        `KWB command "${action}" returned invalid JSON (HTTP ${res.status})`,
        {
          code: 'invalid_json',
          status: res.status,
          action,
          session: this.session,
          details: text.slice(0, 200),
        },
      );
    }

    if (!res.ok || !payload || payload.ok !== true) {
      const errObj = payload?.error;
      const message =
        (typeof errObj === 'string' ? errObj : errObj?.message) ||
        `KWB command "${action}" failed (HTTP ${res.status})`;
      throw new KwbError(message, {
        code: (typeof errObj === 'object' ? errObj?.code : null) || 'command_error',
        status: res.status,
        action,
        session: this.session,
        details: payload,
      });
    }

    const data = payload.data ?? {};
    const foundWorkId = extractWorkId(data);
    if (!this.workId && foundWorkId) {
      this.workId = foundWorkId;
    }
    return data;
  }

  /**
   * Navigate to a URL, auto-prefixing group_title and recording the initial workId.
   */
  async navigate(url, { newTab, groupTitle, group_title, ...rest } = {}) {
    const args = { ...rest, url };
    if (newTab !== undefined) {
      args.newTab = Boolean(newTab);
    }

    const rawTitle =
      groupTitle ??
      group_title ??
      (!this._navigated ? this.groupTitle : null);

    if (rawTitle !== undefined && rawTitle !== null && rawTitle !== '') {
      args.group_title = applyGroupPrefix(rawTitle, this._prefix);
    }

    const data = await this.command('navigate', args);
    this._navigated = true;

    const foundWorkId = extractWorkId(data);
    if (!this.workId && foundWorkId) {
      this.workId = foundWorkId;
    }
    return data;
  }

  /**
   * Clean up task-created tabs using a 3-tier fallback chain:
   *   1. finish_browser_work({ workId }) with the recorded workId
   *   2. list_tabs({}) to discover a workId, then finish_browser_work({ workId })
   *   3. close_session({ mode: "explicit" })
   *
   * Never throws; logs a warning to stderr if all tiers fail.
   * Borrowed and pre-existing user tabs are preserved by KWB.
   */
  async cleanup() {
    let lastError = null;
    let triedWorkId = null;

    // Tier 1: finish_browser_work with already-recorded workId
    if (this.workId) {
      triedWorkId = this.workId;
      try {
        const data = await this.command('finish_browser_work', { workId: triedWorkId });
        if (data?.success !== false) {
          this.workId = null;
          return {
            ok: true,
            method: 'finish_browser_work',
            workId: triedWorkId,
            closed: countClosed(data),
            data,
          };
        }
        lastError = new KwbError('finish_browser_work reported success=false', {
          code: 'finish_unsuccessful',
          action: 'finish_browser_work',
          session: this.session,
          details: data,
        });
      } catch (err) {
        lastError = err;
      }
    }

    // Tier 2: discover workId via list_tabs, then call finish_browser_work
    try {
      const listData = await this.command('list_tabs', {});
      const discoveredWorkId = extractWorkId(listData);
      if (discoveredWorkId && discoveredWorkId !== triedWorkId) {
        const data = await this.command('finish_browser_work', {
          workId: discoveredWorkId,
        });
        if (data?.success !== false) {
          this.workId = null;
          return {
            ok: true,
            method: 'finish_browser_work',
            viaListTabs: true,
            workId: discoveredWorkId,
            closed: countClosed(data),
            data,
          };
        }
        lastError = new KwbError('finish_browser_work reported success=false', {
          code: 'finish_unsuccessful',
          action: 'finish_browser_work',
          session: this.session,
          details: data,
        });
      }
    } catch (err) {
      lastError = err;
    }

    // Tier 3: explicit close_session fallback
    try {
      const data = await this.command('close_session', { mode: 'explicit' });
      if (data?.success !== false) {
        this.workId = null;
        return {
          ok: true,
          method: 'close_session',
          closed: countClosed(data),
          data,
        };
      }
      lastError = new KwbError('close_session reported success=false', {
        code: 'close_session_unsuccessful',
        action: 'close_session',
        session: this.session,
        details: data,
      });
    } catch (err) {
      lastError = err;
    }

    const reason = lastError ? lastError.message : 'unknown error';
    process.stderr.write(
      `[kwb-tidy] Warning: cleanup failed for session "${this.session}": ${reason}\n`,
    );
    return {
      ok: false,
      method: 'failed',
      closed: 0,
      error: lastError,
    };
  }
}

/**
 * Run an async callback with a managed KwbClient, guaranteeing cleanup on
 * normal return, thrown errors, and SIGINT / SIGTERM signals (unless keep=true).
 */
export async function withSession(
  session,
  fn,
  { keep = false, groupTitle, url, prefix, timeoutMs, exit } = {},
) {
  if (typeof fn !== 'function') {
    throw new TypeError('fn must be a function');
  }

  const client = new KwbClient(session, { url, prefix, groupTitle, timeoutMs });
  const exitFn = typeof exit === 'function' ? exit : (code) => process.exit(code);

  let cleanupPromise = null;
  const runCleanupOnce = () => {
    if (keep) {
      return Promise.resolve({ ok: true, skipped: true, closed: 0 });
    }
    if (!cleanupPromise) {
      cleanupPromise = client.cleanup();
    }
    return cleanupPromise;
  };

  let signalHandled = false;
  const handleSignal = (exitCode) => () => {
    if (signalHandled) {
      return;
    }
    signalHandled = true;
    removeListeners();
    Promise.resolve()
      .then(() => runCleanupOnce())
      .finally(() => {
        exitFn(exitCode);
      });
  };

  const onSigInt = handleSignal(130);
  const onSigTerm = handleSignal(143);

  const removeListeners = () => {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  };

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    return await fn(client);
  } finally {
    removeListeners();
    if (!keep) {
      await runCleanupOnce();
    }
  }
}
