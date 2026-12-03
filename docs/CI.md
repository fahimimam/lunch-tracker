# How CI works in this repo

CI ("continuous integration") means a machine checks every change automatically, so a broken build or a failing test is caught before anyone installs it. This repo uses **GitHub Actions** for that.

## GitHub Actions in five terms

| Term | What it is | Here |
|---|---|---|
| **Workflow** | A YAML file in `.github/workflows/`. GitHub reads it from the repo itself; there's nothing to set up on the website. | `ci.yml`, `release.yml` |
| **Trigger** (`on:`) | The events that start the workflow: a push, a pull request, a tag, or a button click. | see below |
| **Runner** | A fresh Ubuntu virtual machine that GitHub starts for each job and deletes afterwards. Nothing carries over between runs. | `runs-on: ubuntu-latest` |
| **Job** | A group of steps that runs on one runner. Jobs run in parallel unless one `needs:` another. | `test`, `e2e`, `secrets`, `deploy-kit`, `release` |
| **Step** | One command (`run:`) or one ready-made action (`uses:`). If any step exits with an error, the job fails and later steps are skipped. | `make test` |

`uses:` steps are small published building blocks. The ones here are `actions/checkout` (clone the repo onto the runner), `actions/setup-go` (install the Go version from `go.mod`) and `actions/setup-node` (install Node 22).

The repo is public, so runner time is free.

## `ci.yml`: the checks

**Runs when:** something is pushed to `main`, a pull request is opened or updated, or someone presses **Run workflow** on the Actions tab. `develop` always points at the same commit as `main`, so pushing both checks the code once.

```
push to main / pull request
        │
        ├── test ──────────────► e2e            (e2e waits for test to pass)
        │
        ├── secrets                             (runs alongside)
        │
        └── deploy-kit                          (runs alongside)
```

### 1. `test`: Go and extension tests
Runs `make test`, which is the same command you run locally:
- `gofmt -l .` fails if any Go file isn't formatted.
- `go vet ./...` catches suspicious Go code.
- `go test -race ./...` runs every Go test with the race detector on. That covers the state engine, store, pairing/auth, the HTTP API, and the shared `contract/` (policy and status names).
- `node --test extension/test/*.test.js` runs the extension's unit tests, including the parity test. It runs the same `contract/fixtures/compute.json` cases as the Go tests, so the extension and the server can't disagree about eligibility.

### 2. `e2e`: the real thing in a real browser
Installs Chromium (through Playwright) and runs `make e2e` (`scripts/e2e/`):
- loads `extension/` into Chromium;
- points `pathaohr.live` at a local fake HRMS page over HTTPS;
- builds and starts the real Go server from this commit;
- clicks through about 40 checks: reading the clock-in from HRMS, source priority, badge and alarms, leave and clock-out, auto clock-in on and off the office network, pairing and two-way sync, the phone page in a mobile-sized window, the guide page and the extension download.

### 3. `secrets`: no leaked keys or passwords
Runs [gitleaks](https://github.com/gitleaks/gitleaks) over every commit in the history and fails if anything looks like a token, key or password. The output hides the matched value, so the log doesn't leak it again.

### 4. `deploy-kit`: the self-hosting files
- `shellcheck` lints every script in `deploy/` and the e2e runner.
- `deploy/test-nginx-location.sh` installs nginx and checks that the `/api/lunch/` snippet still works when a site also has a static-file regex rule.
- `systemd-analyze verify` checks `deploy/lunch-tracker.service` for mistakes.

## `release.yml`: publishing a version

**Runs when:** a tag like `v2.3.0` is pushed (`git tag v2.3.0 && git push origin v2.3.0`).

1. Fails unless the tag equals `"version"` in `extension/manifest.json`.
2. Runs `make test`.
3. Runs `make dist`: server binaries for Linux (amd64, arm64) and macOS (arm64), the extension zip, and `SHA256SUMS`.
4. Creates a GitHub Release with those files attached and notes generated from the commits.

## Where to see the results

- **On GitHub:** the **Actions** tab lists every run. Click one to see its jobs and the full log of each step.
- **Next to each commit:** a green ✓, a red ✗ or a yellow dot (still running). Pull requests show the same checks at the bottom.
- **From the terminal:**
  ```bash
  gh run list -L 5            # recent runs
  gh run watch <id>           # follow one live
  gh run view <id> --log-failed   # only the log of what failed
  ```

## When a check fails

Open the failed step's log, then run the same command locally (`make test`, `make e2e`, or the `deploy-kit` command), fix it, and push again. The new push starts a fresh run. Nothing from the failed run needs to be cleaned up.

## What CI doesn't do

- **It doesn't deploy.** The server on the VPS only changes when `deploy/deploy.sh` is run by hand.
- **It doesn't block merges yet.** `main` has no branch protection, so a red ✗ is a warning, not a lock. To make passing checks required, go to **Settings → Branches → Add rule** for `main`, tick **Require status checks to pass**, and pick the four jobs.
