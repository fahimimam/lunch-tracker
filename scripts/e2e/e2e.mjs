// End-to-end check of the extension in a real Chromium, driven over CDP
// with Node's built-in WebSocket (no dependencies).
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [, , CHROME, EXT, OUT] = process.argv;
const PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };

const profile = mkdtempSync(join(tmpdir(), 'lt-e2e-'));
const chrome = spawn(CHROME, [
  `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`,
  `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
  '--headless=new', '--no-first-run', '--no-default-browser-check',
  '--host-resolver-rules=MAP pathaohr.live 127.0.0.1:8443', '--ignore-certificate-errors',
  // CI runners (Ubuntu 24.04) block Chrome's user-namespace sandbox.
  ...(process.env.CI ? ['--no-sandbox'] : []),
  'about:blank',
  // Browser and server must agree on "today": run both in the policy timezone.
], { stdio: 'ignore', env: { ...process.env, TZ: 'Asia/Dhaka' } });

let ws, id = 0;
const pending = new Map();
function cdp(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, { resolve, reject });
    ws.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
}
async function evalIn(sessionId, expression) {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}
async function openPage(url, width = 1100, height = 800) {
  const { targetId } = await cdp('Target.createTarget', { url });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  await cdp('Page.enable', {}, sessionId);
  await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false }, sessionId);
  await sleep(1200);
  const href = await evalIn(sessionId, 'location.href');
  if (!href.startsWith(url.split('#')[0])) throw new Error(`navigation to ${url} ended at ${href}`);
  return { targetId, sessionId };
}
async function shot(sessionId, file) {
  const { data } = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
  writeFileSync(join(OUT, file), Buffer.from(data, 'base64'));
}

try {
  let ver;
  for (let i = 0; i < 50 && !ver; i++) {
    try { ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch { await sleep(200); }
  }
  ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    }
  });

  // Find the extension's service worker → extension id.
  let extId;
  for (let i = 0; i < 30 && !extId; i++) {
    const { targetInfos } = await cdp('Target.getTargets');
    for (const t of targetInfos.filter((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'))) {
      const { sessionId } = await cdp('Target.attachToTarget', { targetId: t.targetId, flatten: true });
      const name = await evalIn(sessionId, 'chrome.runtime.getManifest().name').catch(() => '');
      await cdp('Target.detachFromTarget', { sessionId });
      if (name === 'Lunch Tracker') { extId = new URL(t.url).host; break; }
    }
    if (!extId) await sleep(300);
  }
  check('extension service worker started', !!extId, extId);

  // The install flow should have opened the welcome page.
  await sleep(1500);
  const { targetInfos } = await cdp('Target.getTargets');
  check('welcome page opened on install', targetInfos.some((t) => t.url.includes(`${extId}/options.html#welcome`)));

  // Popup context (an extension page, so chrome.* APIs work).
  const popup = await openPage(`chrome-extension://${extId}/popup.html`, 330, 520);
  const msg = (m) => evalIn(popup.sessionId, `chrome.runtime.sendMessage(${JSON.stringify(m)})`);

  let st = await msg({ type: 'get-state' });
  check('initial state is NotClockedIn (or Weekend)', st.ok && ['NotClockedIn', 'Weekend'].includes(st.state.status), st.state.status);
  const weekend = st.state.status === 'Weekend';

  // Manual clock-in from the popup.
  const manual = await msg({ type: 'clock-in' });
  st = await msg({ type: 'get-state' });
  check('manual clock-in stored with source=manual', manual.ok && st.days[st.state.date]?.source === 'manual', st.days[st.state.date]?.clockIn);
  if (!weekend) check('status ClockedIn after manual clock-in', st.state.status === 'ClockedIn', st.state.message);

  // HRMS page: content script should read "Checked In" and replace the manual time.
  const hrms = await openPage('https://pathaohr.live/people');
  await sleep(3500); // SPA renders after 1.5s; debounce 0.4s
  const expected = await evalIn(hrms.sessionId, 'window.__expected');
  st = await msg({ type: 'get-state' });
  const rec = st.days[st.state.date];
  const norm = expected && expected.replace(/^0/, '').toUpperCase();
  check('HRMS clock-in read by content script', rec?.source === 'hrms', `${rec?.clockIn} (page showed "${expected}")`);
  check('HRMS time normalised to h:mm:ss AM/PM', rec?.clockIn === norm, `${rec?.clockIn} vs ${norm}`);

  // A later manual press must NOT override HRMS.
  const again = await msg({ type: 'clock-in' });
  st = await msg({ type: 'get-state' });
  check('manual cannot override HRMS (applied=false)', again.applied === false && st.days[st.state.date].source === 'hrms');

  if (!weekend) {
    const badge = await evalIn(popup.sessionId, 'chrome.action.getBadgeText({})');
    check('badge shows time remaining', /^\d+h\d\d$|^\d+m$/.test(badge), JSON.stringify(badge));
    const alarm = await evalIn(popup.sessionId, "chrome.alarms.get('eligible')");
    check('eligible alarm armed at target', alarm && Math.abs(alarm.scheduledTime - st.state.targetMs) < 1000,
      alarm ? new Date(alarm.scheduledTime).toLocaleTimeString() : 'none');
  }

  // Forbidden: content scripts may only send hrms-clockin. Simulate by
  // checking the router rejects an unknown type from an extension page too.
  const unknown = await msg({ type: 'bogus' });
  check('unknown message rejected', unknown.ok === false);

  // Screenshots: popup (re-render) and options.
  await cdp('Page.reload', {}, popup.sessionId); await sleep(1200);
  await shot(popup.sessionId, 'popup.png');
  const opts = await openPage(`chrome-extension://${extId}/options.html#welcome`, 900, 1300);
  await sleep(500);
  await shot(opts.sessionId, 'options.png');
  const rows = await evalIn(opts.sessionId, "document.querySelectorAll('#history tr').length");
  const saved = await evalIn(opts.sessionId, "chrome.runtime.sendMessage({type:'set-settings', settings:{headsUpMinutes:15}})");
  check('options page (opened in a tab) can save settings', saved.ok === true && saved.settings.headsUpMinutes === 15, JSON.stringify(saved).slice(0, 80));
  check('options history lists today', rows === 1, `${rows} row(s)`);

  // Leave then clear; clock-out then undo.
  await msg({ type: 'set-leave', leave: true });
  st = await msg({ type: 'get-state' });
  if (!weekend) check('leave → OnLeave', st.state.status === 'OnLeave');
  await msg({ type: 'set-leave', leave: false });
  st = await msg({ type: 'get-state' });
  if (!weekend) check('clear leave → back to ClockedIn with HRMS time', st.state.status === 'ClockedIn' && st.state.source === 'hrms');
  await msg({ type: 'clock-out' });
  st = await msg({ type: 'get-state' });
  if (!weekend) check('clock-out → ClockedOut (not eligible)', st.state.status === 'ClockedOut' && st.state.eligible === false, st.state.message);
  await cdp('Page.reload', {}, popup.sessionId); await sleep(1200);
  await shot(popup.sessionId, 'popup-clockedout.png');
  await msg({ type: 'clear-clock-out' });
  st = await msg({ type: 'get-state' });
  if (!weekend) check('undo clock-out → ClockedIn', st.state.status === 'ClockedIn');

  // ---- Auto clock-in (office network = fake HRMS answers) ----------------
  if (!weekend) {
    await msg({ type: 'clear-all' });
    const on = await msg({ type: 'set-settings', settings: { autoCheckIn: true, autoWindowStart: '00:00', autoWindowEnd: '23:59' } });
    check('auto clock-in can be enabled', on.ok && on.settings.autoCheckIn === true, on.error || '');
    await sleep(2000); // enabling triggers an immediate check
    st = await msg({ type: 'get-state' });
    check('enabling auto clocks in when the office network answers', st.state.status === 'ClockedIn' && st.state.source === 'auto', st.state.clockIn);
    const officeAlarm = await evalIn(popup.sessionId, "chrome.alarms.get('office')");
    check('office alarm armed every 5 min', officeAlarm && officeAlarm.periodInMinutes === 5);

    await cdp('Page.reload', {}, popup.sessionId); await sleep(1200);
    await shot(popup.sessionId, 'popup-auto.png');
    const undoLabel = await evalIn(popup.sessionId, "[...document.querySelectorAll('#actions button')].map(b => b.textContent).join('|')");
    check('popup offers "Not at office? Undo" for auto', undoLabel.includes('Not at office? Undo'), undoLabel);

    await msg({ type: 'not-at-office' });
    st = await msg({ type: 'get-state' });
    check('"Not at office" removes the auto clock-in', st.state.status === 'NotClockedIn');
    let chk = await msg({ type: 'check-office' });
    st = await msg({ type: 'get-state' });
    check('no auto again the same day after "Not at office"', chk.net.reachable && chk.decision.reason === 'suppressed-today' && st.state.status === 'NotClockedIn',
      `${chk.decision.reason}`);

    await msg({ type: 'clear-all' });
    await msg({ type: 'set-settings', settings: { probeUrl: 'https://office-check.invalid/' } });
    chk = await msg({ type: 'check-office' });
    st = await msg({ type: 'get-state' });
    check('unreachable office host: no clock-in', chk.net.reachable === false && st.state.status === 'NotClockedIn', chk.net.error);

    // The real-world case: off-site, HRMS still answers, but with 403.
    await msg({ type: 'set-settings', settings: { probeUrl: 'https://pathaohr.live/outside' } });
    chk = await msg({ type: 'check-office' });
    st = await msg({ type: 'get-state' });
    check('HRMS answering 403 (outside the office): no clock-in', chk.net.reachable === false && chk.net.status === 403 && st.state.status === 'NotClockedIn', chk.net.error);

    await msg({ type: 'set-settings', settings: { probeUrl: 'https://pathaohr.live/' } });
    chk = await msg({ type: 'check-office' });
    check('"Check now" clocks in via auto', !!chk.clockedIn, chk.clockedIn);
    const hrms2 = await openPage('https://pathaohr.live/people');
    await sleep(3500);
    st = await msg({ type: 'get-state' });
    check('opening HRMS replaces the auto time', st.state.source === 'hrms', st.state.clockIn);
    await cdp('Target.closeTarget', { targetId: hrms2.targetId });

    await msg({ type: 'set-settings', settings: { autoCheckIn: false } });
    const gone = await evalIn(popup.sessionId, "chrome.alarms.get('office')");
    check('disabling auto clears the office alarm', !gone);

    const opts2 = await openPage(`chrome-extension://${extId}/options.html`, 900, 1500);
    await sleep(500);
    await shot(opts2.sessionId, 'options-auto.png');
  }

  // ---- Sync with a real self-hosted server + the phone page --------------
  if (process.env.LT_BIN && !weekend) {
    const SERVER = 'http://127.0.0.1:5058/api/lunch';
    const env = { ...process.env, LUNCH_ADDR: '127.0.0.1:5058', LUNCH_DATA_DIR: process.env.LT_DATA, LUNCH_TZ: 'Asia/Dhaka' };
    mkdirSync(process.env.LT_DATA, { recursive: true });
    const server = spawn(process.env.LT_BIN, ['serve'], { env, stdio: 'ignore' });
    const pairCode = () => /Pairing code: (\w{6})/.exec(execFileSync(process.env.LT_BIN, ['pair'], { env }).toString())[1];
    try {
      for (let i = 0; i < 40; i++) { try { await fetch('http://127.0.0.1:5058/healthz'); break; } catch { await sleep(100); } }

      // Extension: pair and upload today's HRMS clock-in.
      const paired = await msg({ type: 'pair-server', serverUrl: SERVER + '/', code: pairCode().toLowerCase() });
      check('extension pairs with the self-hosted server', paired.ok && paired.sync.paired, paired.error || paired.sync.serverUrl);
      const bad = await msg({ type: 'pair-server', serverUrl: 'https://not-granted.example/api/lunch', code: 'ABC234' });
      check('pairing refuses a server Chrome has no permission for', !bad.ok && /permission/.test(bad.error), bad.error);

      // Phone page in a mobile viewport: pair with its own code.
      const phone = await openPage(`${SERVER}/widget`, 390, 844);
      const fits = () => evalIn(phone.sessionId, 'document.documentElement.scrollWidth <= window.innerWidth');
      await shot(phone.sessionId, 'phone-pair.png');
      check('phone pairing screen fits a 390px-wide phone (no sideways scroll)', await fits());
      await evalIn(phone.sessionId, `document.getElementById('pair-code').value = ${JSON.stringify(pairCode())};
        document.getElementById('pair-form').requestSubmit(); true`);
      await sleep(1500);
      const phoneView = await evalIn(phone.sessionId, `({
        paired: !!localStorage.getItem('lunchTracker.token'),
        head: document.getElementById('headline').textContent,
        rows: document.getElementById('rows').textContent })`);
      st = await msg({ type: 'get-state' });
      check('phone pairs and shows the laptop\'s HRMS clock-in', phoneView.paired && phoneView.rows.includes(st.state.clockIn),
        `${phoneView.head} | ${phoneView.rows}`);
      await shot(phone.sessionId, 'phone.png');
      check('phone day view fits a 390px-wide phone', await fits());

      // Clock out on the phone (two taps: not eligible yet) → laptop picks it up.
      const tapClockOut = `[...document.querySelectorAll('#actions button')].find(b => /Clock out|confirm/.test(b.textContent)).click(); true`;
      await evalIn(phone.sessionId, tapClockOut); await sleep(300);
      await evalIn(phone.sessionId, tapClockOut); await sleep(1500);
      const sn = await msg({ type: 'sync-now' });
      st = await msg({ type: 'get-state' });
      check('clock-out made on the phone reaches the extension', st.state.status === 'ClockedOut', `${st.state.status} ${sn.sync.lastError || ''}`);
      await shot(phone.sessionId, 'phone-clockedout.png');

      // Undo on the laptop → phone sees it.
      await msg({ type: 'clear-clock-out' });
      await sleep(1200);
      await cdp('Page.reload', {}, phone.sessionId); await sleep(1500);
      const head2 = await evalIn(phone.sessionId, "document.getElementById('headline').textContent");
      check('undo on the laptop reaches the phone', head2 === 'Counting down', head2);

      // Guide page for new users + the extension download it links to.
      const guide = await openPage(`${SERVER}/`, 1100, 4200);
      const g = await evalIn(guide.sessionId, `({ h1: document.querySelector('h1').textContent,
        imgs: [...document.images].map(i => i.complete && i.naturalWidth > 0),
        dl: document.querySelector('a[download]').href })`);
      const zip = await fetch(g.dl);
      const zipBytes = new Uint8Array(await zip.arrayBuffer());
      check('guide page renders with working screenshots', g.imgs.length >= 3 && g.imgs.every(Boolean), `${g.imgs.length} images`);
      check('guide download link returns the extension zip', zip.ok && zipBytes[0] === 0x50 && zipBytes[1] === 0x4b, `${zipBytes.length} bytes`);
      const { data } = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, guide.sessionId);
      writeFileSync(join(OUT, 'guide.png'), Buffer.from(data, 'base64'));

      // Phone page security headers.
      const res = await fetch(`${SERVER}/widget`);
      check('phone page sends a strict CSP', /script-src 'self'/.test(res.headers.get('content-security-policy') || ''));

      // Disconnect the extension: its token is revoked server-side.
      const before = execFileSync(process.env.LT_BIN, ['devices'], { env }).toString().trim().split('\n').length;
      const un = await msg({ type: 'unpair-server' });
      const after = execFileSync(process.env.LT_BIN, ['devices'], { env }).toString().trim().split('\n').length;
      check('disconnect revokes the extension\'s token on the server', !un.sync.paired && after === before - 1, `${before - 1} → ${after - 1} devices`);
    } finally {
      server.kill();
    }
  }
} catch (e) {
  check('harness', false, e.stack || String(e));
} finally {
  try { ws?.close(); } catch {}
  chrome.kill();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
