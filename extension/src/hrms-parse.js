// Turn the text HRMS shows next to "Checked In" into "h:mm:ss AM/PM".
// Kept separate from the content script so node can test it.
//
// HRMS has rendered e.g. "9:31:02 AM", "09:31:02 am", and sometimes
// surrounding text. Times without seconds get ":00". Anything that is
// not a time ("--", "Not checked in") yields null.

export function normalizeCheckedIn(raw) {
  const m = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])/.exec(String(raw || ''));
  if (!m) return null;
  const h = +m[1];
  const min = +m[2];
  const sec = m[3] ? +m[3] : 0;
  if (h < 1 || h > 12 || min > 59 || sec > 59) return null;
  return `${h}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')} ${m[4].toUpperCase()}`;
}
