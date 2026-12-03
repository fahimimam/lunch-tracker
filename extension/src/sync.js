// Optional two-way sync with the user's own server, which is what the
// phone page reads and writes. The extension never needs it.
//
// Requests, all under <serverUrl>/v1:
//   POST pair {code, name} -> {token}    POST unpair
//   PUT days/{date} {patch}              DELETE days/{date}
//   GET days -> {days}
//
// Push: each local change adds its date to a queue saved in storage, so it
// survives going offline and worker restarts. flush() sends each queued
// day as it is now, or a DELETE if the day is gone.
// Pull: GET days and merge each one with mergeRemote(). Dates still in the
// queue are skipped, so an unsent local edit is never overwritten.
//
// Storage keys: sync {serverUrl, token, deviceId, name, pairedAt},
// syncQueue [dates], syncStatus {lastPushAt, lastPullAt, lastError, unpairedByServer}.

import { recordToPatch } from './merge.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);
const REQUEST_TIMEOUT_MS = 10_000;

/** Clean up a server URL, keeping its base path. https only, except localhost for testing. */
export function cleanServerUrl(input) {
  let u;
  try {
    u = new URL(String(input || '').trim());
  } catch {
    return null;
  }
  const okScheme = u.protocol === 'https:' || (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname));
  if (!okScheme || u.username || u.password || u.search || u.hash) return null;
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

/** The host-permission pattern Chrome must grant for this server. */
export function originPattern(serverUrl) {
  return `${new URL(serverUrl).origin}/*`;
}

class SyncError extends Error {
  constructor(message, { status = 0, unpaired = false } = {}) {
    super(message);
    this.status = status;
    this.unpaired = unpaired;
  }
}

export function createSync({ area, store, fetchImpl = (...a) => fetch(...a), now = () => new Date() }) {
  let chain = Promise.resolve(); // sync operations run one at a time
  const serialized = (fn) => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };

  const getConfig = async () => (await area.get('sync')).sync || null;
  const getQueue = async () => (await area.get('syncQueue')).syncQueue || [];
  const getStatus = async () => (await area.get('syncStatus')).syncStatus || {};
  const setStatus = async (patch) => area.set({ syncStatus: { ...(await getStatus()), ...patch } });

  async function request(cfg, method, path, body) {
    let res;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    try {
      res = await fetchImpl(`${cfg.serverUrl}${path}`, {
        signal: ctrl.signal,
        method,
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store',
        credentials: 'omit',
      });
    } catch (e) {
      throw new SyncError(ctrl.signal.aborted ? "The server didn't answer in time" : `Can't reach the server (${(e && e.message) || e})`);
    } finally {
      clearTimeout(timer);
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && cfg.token) throw new SyncError('The server no longer recognises this browser. Pair again.', { status: 401, unpaired: true });
    if (!res.ok) throw new SyncError(data.error || `HTTP ${res.status}`, { status: res.status });
    return data;
  }

  // Queued behind any running flush or pull, so a flush that rewrites the
  // queue can't erase a date added while it ran.
  function markDirty(dates) {
    return serialized(async () => {
      if (!(await getConfig())) return;
      const q = new Set(await getQueue());
      for (const d of dates) q.add(d);
      await area.set({ syncQueue: [...q].sort() });
    });
  }

  async function handleError(e) {
    if (e instanceof SyncError && e.unpaired) {
      await setStatus({ lastError: e.message, unpairedByServer: true });
    } else {
      await setStatus({ lastError: e.message || String(e) });
    }
    return { ok: false, error: e.message };
  }

  /** Push every queued day. Stops at the first network error; the rest wait for the next try. */
  function flush() {
    return serialized(async () => {
      const cfg = await getConfig();
      if (!cfg) return { ok: true, pushed: 0 };
      const status = await getStatus();
      if (status.unpairedByServer) return { ok: false, error: status.lastError };
      const queue = await getQueue();
      if (!queue.length) return { ok: true, pushed: 0 };
      const days = await store.getDays();
      let pushed = 0;
      let dropped = '';
      const remaining = new Set(queue);
      try {
        for (const date of queue) {
          const rec = days[date];
          try {
            if (rec) {
              const r = await request(cfg, 'PUT', `/v1/days/${date}`, recordToPatch(rec));
              // The server kept a higher-priority clock-in (say, HRMS seen in
              // another browser). Take it rather than fight over it.
              if (r.applied === false && r.record) await store.applyRemote({ [date]: r.record }, [], now());
            } else {
              await request(cfg, 'DELETE', `/v1/days/${date}`);
            }
          } catch (e) {
            // Any 4xx except 401 means the server will never accept this day
            // as it is, so drop it instead of retrying forever.
            if (!(e instanceof SyncError) || e.unpaired || e.status === 0 || e.status >= 500) throw e;
            dropped = `${date} was rejected by the server: ${e.message}`;
          }
          remaining.delete(date);
          pushed++;
        }
        await setStatus({ lastPushAt: now().getTime(), lastError: dropped });
        return { ok: true, pushed };
      } catch (e) {
        return handleError(e);
      } finally {
        await area.set({ syncQueue: [...remaining].sort() });
      }
    });
  }

  /** Fetch the server's days and merge them in. Resolves {ok, changed, needPush}. */
  function pull() {
    return serialized(async () => {
      const cfg = await getConfig();
      if (!cfg) return { ok: true, changed: [] };
      if ((await getStatus()).unpairedByServer) return { ok: false, changed: [] };
      try {
        const { days = {} } = await request(cfg, 'GET', '/v1/days');
        const { changed, needPush } = await store.applyRemote(days, await getQueue(), now());
        await setStatus({ lastPullAt: now().getTime(), lastError: '' });
        if (needPush.length) {
          const q = new Set(await getQueue());
          for (const d of needPush) q.add(d);
          await area.set({ syncQueue: [...q].sort() });
        }
        return { ok: true, changed, needPush };
      } catch (e) {
        return { ...(await handleError(e)), changed: [] };
      }
    });
  }

  /** Trade a pairing code for a token, then upload every local day. */
  async function pair(serverUrlInput, code, name = 'Chrome') {
    const serverUrl = cleanServerUrl(serverUrlInput);
    if (!serverUrl) throw new SyncError('Server URL must look like https://example.com/api/lunch');
    const res = await request({ serverUrl }, 'POST', '/v1/pair', { code: String(code || '').trim().toUpperCase(), name });
    await area.set({
      sync: { serverUrl, token: res.token, deviceId: res.deviceId, name: res.name, pairedAt: now().getTime() },
      syncStatus: {},
      syncQueue: Object.keys(await store.getDays()).sort(),
    });
    await flush();
    await pull();
    return { serverUrl, deviceId: res.deviceId };
  }

  /** Forget the server, and ask it to revoke our token if it can be reached. */
  async function unpair() {
    const cfg = await getConfig();
    if (cfg) {
      try { await request(cfg, 'POST', '/v1/unpair'); } catch { /* offline or already revoked */ }
    }
    await area.set({ sync: null, syncQueue: [], syncStatus: {} });
  }

  async function status() {
    const cfg = await getConfig();
    return {
      paired: !!cfg,
      serverUrl: cfg ? cfg.serverUrl : '',
      name: cfg ? cfg.name : '',
      pairedAt: cfg ? cfg.pairedAt : 0,
      queued: (await getQueue()).length,
      ...(await getStatus()),
    };
  }

  return { pair, unpair, markDirty, flush, pull, status };
}
