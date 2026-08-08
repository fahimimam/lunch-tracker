# Lunch Eligibility Tracker — Chrome Extension (MV3)

A tiny, dependency-free toolbar-badge Chrome extension that shows the live
countdown to your **clock-in + 6h 45m** lunch eligibility threshold. It
reads from your existing backend at `https://<your-domain>/api/lunch/state`.

The extension **does not** inject into any webpage. It only:

1. Polls `/api/lunch/state` once a minute via `chrome.alarms` (the
   only scheduler that survives an MV3 service-worker being killed).
2. Projects the result onto the toolbar via
   `chrome.action.setBadgeText` / `setBadgeBackgroundColor`.
3. Caches the latest state in `chrome.storage.session` so the popup
   opens instantly, then ticks its own countdown locally at 1 Hz.
4. Exposes a popup with the same glassmorphism look as the
   Pathao userscript inline card.
5. Exposes an Options page so the backend URL, lunch threshold, and
   weekend-days are configurable without editing source.

This complements — does **not** replace — the existing Pathao HRMS
userscript (`launch-tracker-violent.user.js`). Keep that for the
on-dashboard detail view; the badge extension is for at-a-glance
visibility on every other tab.

---

## Install (load unpacked)

1. Open `chrome://extensions`.
2. Toggle **Developer mode** on (top-right).
3. Click **Load unpacked**.
4. Select this directory (`extension/`).
5. The lunch-bowl icon will appear in your toolbar.
   - Pin it: click the extensions puzzle-piece → pin.
6. Click the icon to open the popup. Click the ⚙ in the popup header
   to open the options page.

The extension makes exactly one outbound HTTPS call (to
`<your-domain>`) per minute by default. No analytics, no other
hosts.

---

## Files

```
extension/
├── manifest.json     # MV3 manifest (icon paths, popup, options, alarms, storage)
├── background.js     # Service worker: alarms, polling, badge rendering, message router
├── popup.html        # 320px-wide popup shell
├── popup.css         # Glassmorphism popup styles
├── popup.js          # Local 1Hz countdown + chrome.runtime.sendMessage
├── options.html      # Options page shell
├── options.css       # Options page styles
├── options.js        # Read/write config via SW message router
├── gen_icons.py      # Regenerates icons/icon-{16,32,48,128}.png (stdlib-only)
└── icons/
    ├── icon-16.png
    ├── icon-32.png
    ├── icon-48.png
    └── icon-128.png
```

---

## Regenerating icons

The icons are procedurally generated from `gen_icons.py` (pure Python
stdlib, no Pillow). To tweak the look:

```bash
python3 gen_icons.py
```

The script writes RGBA PNGs at 16/32/48/128 px using the same
dark-purple palette as the rest of the project so the toolbar icon
visually rhymes with the inline card and the Bonjourr widget.

---

## Configuration

Default values:

| Field           | Default                          |
|-----------------|----------------------------------|
| API base URL    | `https://<your-domain>`    |
| Lunch threshold | `405` minutes (6h 45m)           |
| Weekend days    | `[5, 6]` (Fri, Sat)              |

Override via the Options page (⚙ in the popup header, or right-click
the toolbar icon → **Options**).

> **Note on host_permissions:** `host_permissions` in `manifest.json`
> is a static list. The default permits `https://<your-domain>/*`.
> If you point the Options page at a different host, you'll also need
> to add it to `host_permissions` in `manifest.json` and reload the
> extension.

---

## Status mapping

The badge color/text reflects the resolved status:

| Status         | Background | Badge text              |
|----------------|------------|-------------------------|
| NotClockedIn   | dim grey   | `··`                    |
| ClockedIn      | amber      | live `MM:SS` / `HhMM`   |
| Eligible       | green      | elapsed since threshold |
| OnLeave        | purple     | `L`                     |
| Weekend        | green      | `☕`                     |
| Backend error  | red        | `!`                     |
| Loading        | dim grey   | `…`                     |

The popup renders the same five logical statuses with friendlier copy
and a tabular-numeric countdown that ticks once a second locally.

---

## What this extension does NOT do

- It does **not** render content inside any other extension's page
  (Bonjourr, etc.). That's blocked by Chrome's content-script
  injection rules and we deliberately don't try to bypass it.
- It does **not** read your Pathao HRMS DOM. The Pathao userscript
  is responsible for pushing clock-in events to the backend; this
  extension is read-only.
- It does **not** track you. No telemetry, no analytics, no third-
  party hosts.

---

## Known follow-ups (not in scope of v1.0.0)

- **Once-a-day sync from the userscript.** The userscript already
  dedupes per `(date, clockIn)` via `GM_setValue` so it won't spam the
  backend, but it does *not* currently force a once-a-day POST on
  browser restart. Add a startup hook to `launch-tracker-violent.user.js`
  if you want guaranteed daily sync.
- **Re-rendering the icon as SVG.** Right now the icons are PNG. If
  you want them to adapt to Chrome's light/dark toolbar theme, generate
  two SVG variants and reference them via `theme_color`.
- **Badge color contrast on Chrome's light toolbar.** The current
  green-on-purple is fine in dark toolbars but may be unreadable in
  Chrome's white-default theme. Add a `@media (prefers-color-scheme)`
  CSS rule to the popup/options pages first if you switch themes.
