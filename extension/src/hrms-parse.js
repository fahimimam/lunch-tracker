// Turns the text HRMS shows next to "Checked In" into "h:mm:ss AM/PM".
// It lives outside the content script so the tests can import it.
//
// HRMS has shown "9:31:02 AM", "09:31:02 am", and times with other text
// around them. A time without seconds gets ":00". Anything that isn't a
// time, such as "--" or "Not checked in", returns null.

export function normalizeCheckedIn(raw) {
  const m = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])/.exec(String(raw || ''));
  if (!m) return null;
  const h = +m[1];
  const min = +m[2];
  const sec = m[3] ? +m[3] : 0;
  if (h < 1 || h > 12 || min > 59 || sec > 59) return null;
  return `${h}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')} ${m[4].toUpperCase()}`;
}
