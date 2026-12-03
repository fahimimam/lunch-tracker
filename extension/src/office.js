// Office-network detection.
//
// Chrome extensions cannot read the Wi-Fi name. HRMS sits behind
// Cloudflare: on the office network it lets you in (redirect to its
// login page), from anywhere else it refuses with 403 Forbidden. It does
// NOT go silent off-site, so "it answered" is not enough; we look at
// the status. The extension has host permission for the HRMS sites, so
// the status is readable (no opaque no-cors response).
//
//   office  -> 3xx (seen here as an opaque redirect) or 2xx  => reachable
//   outside -> 403, other 4xx/5xx, network error, timeout     => not

export const DEFAULT_PROBE_URL = 'https://pathaohr.live/';
export const PROBE_TIMEOUT_MS = 4000;

/** True when the HRMS response means "you're on the office network". */
export function letsUsIn(res) {
  return res.type === 'opaqueredirect' || (res.status >= 200 && res.status < 400);
}

/**
 * Probe `url`. Resolves {reachable, ms, status?, error?}; never rejects.
 * `fetchImpl` is injectable for tests.
 */
export async function probe(url, { fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetchImpl(url, {
      method: 'HEAD',
      cache: 'no-store',
      credentials: 'omit',  // never send HRMS cookies just to check where we are
      redirect: 'manual',   // the redirect itself is the "office" signal; don't load the login page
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
