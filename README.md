# Lunch Tracker

Know exactly when you're eligible for lunch: **6 hours 45 minutes after you clock in** at Pathao. Fridays and Saturdays are off days.

Lunch Tracker is a **Chrome extension** that reads your *Checked In* time from HRMS and counts down in the toolbar, with a notification at the exact moment. It works on its own. An **optional self-hosted server** adds a phone page and keeps your laptop and phone in sync.

- **New here? → [Install the extension](docs/INSTALL.md)** (2 minutes)
- Want it on your phone? → [Self-hosting guide](docs/SELF_HOSTING.md)
- How your data is handled → [Privacy](docs/PRIVACY.md)
- How the automated checks work → [CI](docs/CI.md)

---

## How it works

1. **After you punch in, open HRMS once.** A read-only content script picks up the *Checked In* time. It never clicks or changes anything on HRMS, and HRMS remains the record that decides the allowance.
2. The **badge** counts down (`2h05` … `45m` … `✓`) and a **notification** fires at 6h 45m, with an optional heads-up before.
3. Can't reach HRMS? **Clock in now** from the popup, or turn on **auto clock-in**. That one detects the office network (HRMS only lets you in there; elsewhere it refuses) and clocks you in at that moment, which is never earlier than your real punch.

Every day keeps one clock-in tagged with its source, ranked **HRMS > manual > auto**. A lower-ranked time never overwrites a higher one, on any device. So an auto or manual time is always corrected by the real HRMS time once HRMS is read.

```
 HRMS page ──(content script, read-only)──▶ Chrome extension ──(optional sync)──▶ your server ◀── phone page
                                             badge · popup · notifications        two JSON files    /widget
```

## Repository layout

| Path | What |
|---|---|
| `extension/` | The Chrome extension (Manifest V3, plain ES modules, no build step, no dependencies). `src/` holds the pure logic; `background.js`, the content script and the pages hold the Chrome glue. |
| `server/` | The optional Go server (standard library only): state engine, JSON store, device pairing, API, phone page and guide page. |
| `deploy/` | Kit for running the server on a small VPS: `deploy.sh` (build + ship from your laptop), `setup-vps.sh` (one-time), a hardened systemd unit, and nginx + Let's Encrypt for a subdomain or a path on an existing site. |
| `contract/` | Rules shared by both: `policy.json` (threshold, off days, timezone) and `states.json` (status and source names), plus `fixtures/compute.json`. The Go server and the extension are tested against the same cases, so they agree. |
| `scripts/e2e/` | End-to-end test: the extension in Chromium against a fake HRMS page, synced with the real server, plus the phone page. |
| `docs/` | Install, self-hosting, privacy and CI guides. |

## Development

Requirements: **Go 1.25+**, **Node 22+**. For the end-to-end test, also Playwright's Chromium (`npx playwright install chromium`), Python 3 and OpenSSL.

```bash
make test        # gofmt check, go vet, Go tests (race detector), extension tests
make e2e         # extension + server + phone page in a real Chromium
make run         # server on 127.0.0.1:5000 (ADDR=127.0.0.1:5050 to change)
make pair        # pairing code for the local server
make dist        # release artifacts in dist/
```

Load `extension/` with **Load unpacked** to try changes, and press ↻ on its card after editing.

Rules of the road:

- **Policy and status names live in `contract/`.** Change the JSON first, then `extension/src/policy.js` (a test enforces the mirror), then add a case to `contract/fixtures/compute.json` if behaviour changes.
- **No dependencies** (Go standard library; no npm packages, no bundler), and **no `time.Now()` inside logic**: pass the clock in, so tests are deterministic.
- The extension's background worker is the only writer of its storage. Web pages may only report an HRMS clock-in.
- User-visible changes also update the guide page (`server/internal/httpapi/guide/`).

## Releasing

1. Bump `version` in `extension/manifest.json`.
2. Commit, then tag with the same version: `git tag v2.3.0 && git push --tags`.
3. The **Release** workflow tests everything and publishes server binaries (Linux amd64/arm64, macOS arm64), the extension zip and checksums.

Self-hosted servers bundle the extension too: after updating a server, its guide page offers the new version.

## License

[MIT](LICENSE)
