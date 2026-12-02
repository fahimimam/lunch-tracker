// Office-network detection.
//
// Chrome extensions cannot read the Wi-Fi name, but HRMS only answers
// on the office network. So: if the HRMS host responds at all, we are
// at the office. We never read the response (no-cors, opaque), we only
// care whether the request reached a server.

export const DEFAULT_PROBE_URL = 'https://pathaohr.live/';
export const PROBE_TIMEOUT_MS = 4000;

/**
 * Probe `url`. Resolves {reachable, ms, error?}; never rejects.
 * `fetchImpl` is injectable for tests.
 */
export async function probe(url, { fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    await fetchImpl(url, {
      method: 'HEAD',
      mode: 'no-cors',      // opaque response is fine: any response = reachable
      cache: 'no-store',
      credentials: 'omit',  // never send HRMS cookies just to check reachability
      signal: ctrl.signal,
    });
    return { reachable: true, ms: Date.now() - started };
  } catch (e) {
    const error = ctrl.signal.aborted ? 'timeout' : String((e && e.message) || e);
    return { reachable: false, ms: Date.now() - started, error };
  } finally {
    clearTimeout(timer);
  }
}

/** Validate a user-supplied probe URL: https only, no credentials. */
export function cleanProbeUrl(input) {
  let u;
  try {
    u = new URL(String(input || '').trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  return u.href;
}
