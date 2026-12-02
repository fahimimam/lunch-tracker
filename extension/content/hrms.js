// Lunch Tracker: HRMS content script (read-only).
//
// Finds the time shown next to the "Checked In" label on Pathao HRMS and
// hands the raw text to the background worker, which parses, validates
// and stores it as an HRMS-sourced clock-in. Nothing on the page is
// clicked, changed or submitted.
//
// HRMS is a single-page app that renders late and re-renders often, so
// we watch the DOM (debounced) and also poll briefly after load and
// whenever the tab becomes visible again.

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
    if (key === lastKey) return; // already sent today
    lastKey = key;
    let sent;
    try {
      sent = chrome.runtime.sendMessage({ type: 'hrms-clockin', text });
    } catch {
      stop(); // extension was reloaded or removed: this script is orphaned
      return;
    }
    Promise.resolve(sent).catch(() => { lastKey = ''; }); // worker asleep or restarting: retry on next check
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
