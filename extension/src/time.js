// Date and time helpers. They use the browser's timezone, which is assumed
// to be the office timezone.

const pad2 = (n) => String(n).padStart(2, '0');

/** Local calendar day as YYYY-MM-DD. */
export function ymd(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Parse YYYY-MM-DD as local midnight, or null. */
export function parseYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  // Reject roll-overs such as 2026-02-31.
  return ymd(d) === s ? d : null;
}

/** "h:mm:ss AM/PM" like HRMS. Built by hand because toLocaleTimeString varies by browser. */
export function formatClock(d) {
  let h = d.getHours();
  const ampm = h >= 12 ? 'PM' : 'AM';
  h %= 12;
  if (h === 0) h = 12;
  return `${h}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())} ${ampm}`;
}

/**
 * Parse "h:mm:ss AM/PM" as a time on `day`, or return null. Exactly as
 * strict as the server's parser, so both accept the same strings.
 */
export function parseClockAt(s, day) {
  const m = /^(\d{1,2}):(\d{2}):(\d{2}) (AM|PM)$/.exec(String(s || '').trim().toUpperCase());
  if (!m) return null;
  let h = +m[1];
  const min = +m[2];
  const sec = +m[3];
  if (h < 1 || h > 12 || min > 59 || sec > 59) return null;
  if (m[4] === 'PM' && h < 12) h += 12;
  if (m[4] === 'AM' && h === 12) h = 0;
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, min, sec, 0);
}

/** "HH:MM:SS", for countdowns. */
export function fmtHMS(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  return `${pad2(Math.floor(t / 3600))}:${pad2(Math.floor((t % 3600) / 60))}:${pad2(t % 60)}`;
}

/** "Xh YYm". */
export function fmtHM(ms) {
  const t = Math.max(0, Math.floor(ms / 60000));
  return `${Math.floor(t / 60)}h ${pad2(t % 60)}m`;
}

/** "X hours, Y mins". Same output as the server's FormatWorkedHM. */
export function fmtWorked(ms) {
  const t = Math.max(0, Math.floor(ms / 60000));
  const h = Math.floor(t / 60);
  const m = t % 60;
  return h === 1 ? `1 hour, ${m} mins` : `${h} hours, ${m} mins`;
}

/** Compact badge text: "2h05" above an hour, "45m" below. */
export function fmtBadge(ms) {
  const t = Math.max(0, Math.ceil(ms / 60000));
  if (t >= 60) return `${Math.floor(t / 60)}h${pad2(t % 60)}`;
  return `${t}m`;
}

/** The latest Sunday on or before `now`, as YYYY-MM-DD. */
export function workweekStart(now) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay());
  return ymd(d);
}
