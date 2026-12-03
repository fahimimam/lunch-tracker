// Runs on HRMS pages and only reads them. It finds the time next to the
// "Checked In" label and sends the raw text to the background worker,
// which checks it and saves it as the HRMS clock-in. Nothing on the page
// is clicked, changed or submitted.
//
// HRMS renders late and re-renders often, so the script watches for page
// changes and also checks every 2 seconds for a while after the page loads
// or the tab comes back into view.

(() => {
  'use strict';
  if (window.__lunchTrackerHrms) return;
  window.__lunchTrackerHrms = true;

  const DEBOUNCE_MS = 400;
  const POLL_MS = 2000;
  const POLL_FOR_MS = 2 * 60 * 1000;

  let lastKey = '';
  let debounce = null;
  let poll = null;
  let pollUntil = 0;
  let observer = null;

  const dayKey = () => new Date().toDateString();

  function readCheckedIn() {
    for (const h of document.querySelectorAll('h6')) {
      if ((h.textContent || '').trim().toLowerCase() !== 'checked in') continue;
      const span = (h.parentElement && h.parentElement.querySelector('span')) || h.nextElementSibling;
      const text = span && (span.textContent || '').trim();
      if (text) return text;
    }
    return null;
  }

  function check() {
    const text = readCheckedIn();
    if (!text) return;
    const key = `${dayKey()}|${text}`;
    if (key === lastKey) return; // already sent this time today
    lastKey = key;
    let sent;
    try {
      sent = chrome.runtime.sendMessage({ type: 'hrms-clockin', text });
    } catch {
      stop(); // the extension was reloaded or removed, so this copy is dead
      return;
    }
    Promise.resolve(sent).catch(() => { lastKey = ''; }); // the worker didn't answer; try again next check
  }

  function schedule() {
    clearTimeout(debounce);
    debounce = setTimeout(check, DEBOUNCE_MS);
  }

  function startPolling() {
    pollUntil = Date.now() + POLL_FOR_MS;
    if (poll) return;
    poll = setInterval(() => {
      check();
      if (Date.now() > pollUntil) {
        clearInterval(poll);
        poll = null;
      }
    }, POLL_MS);
  }

  function stop() {
    clearTimeout(debounce);
    clearInterval(poll);
    if (observer) observer.disconnect();
  }

  observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      check();
      startPolling();
    }
  });
  check();
  startPolling();
})();
