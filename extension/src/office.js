// Office network detection.
//
// Extensions can't read the Wi-Fi name, so we ask HRMS. It sits behind
// Cloudflare, which redirects office visitors to the login page and answers
// everyone else with 403. Since HRMS answers everywhere, the status code is
// what counts. The extension has permission for the HRMS host, so it can
// read that status.
//
//   office:  2xx, or 3xx (which fetch reports as "opaqueredirect")
//   outside: 403 or any other 4xx/5xx, a network error, or a timeout

export const DEFAULT_PROBE_URL = 'https://pathaohr.live/';
const PROBE_TIMEOUT_MS = 4000;

/** True when the HRMS response means we're on the office network. */
function letsUsIn(res) {
  return res.type === 'opaqueredirect' || (res.status >= 200 && res.status < 400);
}

/**
 * Ask `url` whether we're in the office. Resolves {reachable, ms, status?,
 * error?} and never rejects. Tests pass their own `fetchImpl`.
 */
export async function probe(url, { fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetchImpl(url, {
      method: 'HEAD',
      cache: 'no-store',
      credentials: 'omit', // don't send HRMS cookies just to check the network
      redirect: 'manual',   // the redirect is the answer; don't follow it
      signal: ctrl.signal,
    });
    const ms = Date.now() - started;
    if (letsUsIn(res)) return { reachable: true, ms, status: res.status };
    return { reachable: false, ms, status: res.status, error: `HRMS refused (HTTP ${res.status})` };
  } catch (e) {
    const error = ctrl.signal.aborted ? 'timeout' : String((e && e.message) || e);
    return { reachable: false, ms: Date.now() - started, error };
  } finally {
    clearTimeout(timer);
  }
}

/** Check a probe URL from settings: https only, no user name or password. */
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
