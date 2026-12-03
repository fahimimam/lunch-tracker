# Privacy

Lunch Tracker is built so that your attendance data stays with you.

## What the extension stores

In Chrome's local extension storage (`chrome.storage.local`) on your computer:

- one record per day: clock-in time, where it came from (HRMS / manual / auto), clock-out time, and leave flag, for **two weeks**, older days deleted automatically;
- your settings;
- if you connected your own server: its URL and this browser's access token.

Nothing is synced through your Google account, and nothing leaves the computer unless you turn on one of the features below.

## What it reads

- **On HRMS pages** (`pathaohr.live`, `*.pathao.com`): only the time shown next to *Checked In*. It never clicks, types, submits or changes anything there, and it cannot affect your attendance record.
- **Nowhere else.** It doesn't run on other websites.

## Network requests

The extension makes no network requests unless you turn on:

| Feature | Request | What is sent |
|---|---|---|
| **Auto clock-in** (off by default) | A `HEAD` request to HRMS every few minutes on workdays, inside your chosen hours, until you're clocked in | Nothing. No cookies, no data. Only the response status is used: let in (office) or refused (elsewhere). |
| **Phone access** (off unless you connect a server) | Sync with **your own** server's URL | Your day records, authenticated with this browser's token |

No analytics, no tracking, no third parties.

## The optional server

If you self-host one, it stores the current workweek of days and the SHA-256 hashes of your devices' tokens, in two JSON files on **your** machine. It never contacts HRMS or anyone else. See [SELF_HOSTING.md](SELF_HOSTING.md).

## Permissions the extension asks for

| Permission | Why |
|---|---|
| Read HRMS pages | Read the *Checked In* time; auto clock-in's reachability check |
| `storage` | Keep your days and settings |
| `alarms` | Update the badge and fire the eligibility notification on time |
| `notifications` | Tell you when you're eligible |
| `idle` | Notice when you come back to the computer (auto clock-in) |
| Your server's site, only if you connect one | Sync. Requested at the moment you connect, for that one site only. |
