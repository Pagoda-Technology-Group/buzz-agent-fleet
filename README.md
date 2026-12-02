# Agent Fleet (Buzz plugin)

Monitor every Buzz agent you own from one workspace page and per-agent breakouts: live state, underlying model, 24-hour activity strips, turns-per-hour histogram, live tool calls, searchable call history, persisted failures, context window usage, and Today / 7-day operational metrics.

## How the two repositories fit together

Agent Fleet is split into two repositories with separate trust boundaries, runtimes, and licenses:

| Repository | Role | Where it runs | License | Required? |
| --- | --- | --- | --- | --- |
| [`Pagoda-Technology-Group/buzz-agent-fleet`](https://github.com/Pagoda-Technology-Group/buzz-agent-fleet) (this repo) | Zero-permission Buzz Desktop UI plugin (`megatech.agent-stats`) | Every Buzz Desktop client you view from (macOS, Linux, Windows) | Apache-2.0 | Yes |
| [`Pagoda-Technology-Group/buzz-seat-telemetry`](https://github.com/Pagoda-Technology-Group/buzz-seat-telemetry) | Rust telemetry bridge publishing enriched kind-24200 observer frames | Only the host running your local Claude Code, Codex, or Goose seats | MIT | Optional |

- **Standalone (plugin only):** Works out of the box using Buzz's built-in live observer telemetry. You get live working/idle state, commands run, context window usage, ACP model updates, local agent config models, and today's turn counts.
- **With `buzz-seat-telemetry` (recommended for multi-seat hosts):** Adds host labels, turn medium (`DM`, `#channel`, `Job`, `Solo chat`), optional 7-word turn summaries, 10-minute idle heartbeats (for accurate `Idle` vs. `Down` state), bridge-reported model IDs, token counts, retry/rate-limit metrics, and persisted failure traces.

## What is included

- **Agent fleet** page (one consolidated primary workspace view):
  - Top KPI strip: online agents, working count, turns today, total working time, and commands run
  - 24-hour turns-per-hour stacked histogram by medium (`DM`, `Channel`, `Job`, `Solo chat`) with time axis labels
  - Host, medium, and failed-only filter chips with active count and reset control
  - Fleet table showing every agent with authenticated avatar (or initials fallback), underlying model badge, host and harness label, state (`Working`, `Failed`, `Idle`, `Down` after 25 minutes without frames or heartbeats), live task (`Doing now`), context window usage, last result, 7-word summary, today's turns/time/commands, and 24-hour 15-minute activity strip
- **Agent breakout** view (click an agent name or **Details**):
  - Identity header with model, harness, host, medium, and full-width 24-hour activity strip
  - Live turn banner while working, showing tool calls as they run
  - Persisted last-error banner (survives Buzz restarts via IndexedDB) with error class and **Open conversation** action
  - Segmented tabs for **Turns**, **Failures**, **Tool calls** (recent calls plus live search that jumps directly to the matching turn), and **Metrics** (Today vs. 7-day scorecard)
- **Stats tab** on each agent's profile panel (after Activity)

## Screenshots

### Fleet overview (dark and light themes)

![Agent fleet overview in dark theme](screenshots/fleet-overview-dark.png)

![Agent fleet overview in light theme](screenshots/fleet-overview-light.png)

### Agent breakout: live turn and expanded turn details

![Agent detail view showing live turn and expanded turn facts](screenshots/agent-detail-dark.png)

### Failure diagnostics and persisted error trace

![Agent failure view showing last error banner and failed turn detail](screenshots/agent-failure-dark.png)

### Tool call history and search

![Agent tool call log and search view](screenshots/agent-tools-dark.png)

*Agents, keys, hostnames, and metrics in all screenshots are synthetic.*

## Setup guide

### Part 1: Install the Buzz plugin (every client)

1. Open Buzz Desktop on the computer where you want to view the fleet dashboard.
2. Go to **Settings → Plugins → Manage plugins → Add**.
3. Under **Git or GitHub repository**, enter:

```text
https://github.com/Pagoda-Technology-Group/buzz-agent-fleet
```

4. Click **Find**, select **Agent Fleet**, and install. The plugin requests no external process, no network origin, and no filesystem permission.
5. Open **Agent fleet** from the Buzz sidebar and confirm the status pill reads **Listening to your agents.**

Alternatively, build a reproducible archive from a clean checkout and import the extracted `agent-stats` folder via **Add from folder → Browse**:

```sh
python3 package.py /path/outside/checkout/agent-stats.zip
```

`package.py` refuses dirty checkouts and existing output files, outputs the archive SHA-256, and includes `manifest.json`, `plugin.js`, `README.md`, `NOTES.md`, `icon.png`, `LICENSE`, `NOTICE`, synthetic `screenshots/`, and `SOURCE.txt`.

> [!NOTE]
> This plugin retains the upstream plugin ID (`megatech.agent-stats`) so existing installations upgrade in place without losing local history. Buzz's plugin importer rejects installing an existing ID from a different source URL: back up or export device-local history before removing an older source and adding this repository.

### Part 2 (optional): Add enriched telemetry from a seat host

Run these steps on the machine hosting your local Claude Code, Codex, or Goose seats (skip this part on client-only laptops):

1. Clone and build [`Pagoda-Technology-Group/buzz-seat-telemetry`](https://github.com/Pagoda-Technology-Group/buzz-seat-telemetry):

```sh
git clone https://github.com/Pagoda-Technology-Group/buzz-seat-telemetry.git
cd buzz-seat-telemetry
cargo test --all-targets
cargo build --release
```

2. Verify transcript parsing without publishing anything:

```sh
target/release/buzz-seat-telemetry dry-run 60
```

3. Verify relay authentication for one seat:

```sh
target/release/buzz-seat-telemetry probe-connect <SEAT_NAME> 30
```

4. Install and start the systemd user service (Linux):

```sh
install -Dm755 target/release/buzz-seat-telemetry ~/.local/lib/buzz-seat-telemetry/buzz-seat-telemetry
install -Dm644 systemd/buzz-seat-telemetry.service ~/.config/systemd/user/buzz-seat-telemetry.service
systemctl --user daemon-reload
systemctl --user enable --now buzz-seat-telemetry
```

5. Check logs (`journalctl --user -u buzz-seat-telemetry -f`) for `frame accepted` lines, then confirm host labels, mediums, heartbeats, and token counts appear in Buzz's **Agent fleet** view. See [`buzz-seat-telemetry` README](https://github.com/Pagoda-Technology-Group/buzz-seat-telemetry#configuration) for optional turn-summary and credential-helper environment variables, and [NOTES.md](NOTES.md#the-fleet-page) for the `payload.dash` v1 contract.

## Storage and privacy

- **No outbound requests:** The plugin publishes nothing and makes zero network requests.
- **Stats tally (`localStorage`):** Scoped per community (`megatech.agent-stats:<scope>`), keeping today and yesterday's turn IDs, command IDs, timestamps, and model labels. Never saves commands, arguments, or messages.
- **Fleet history (`IndexedDB`):** Scoped per community (`megatech.agent-stats.fleet`), retaining up to 20,000 turns for 14 days and tool-call metadata (program or filename only, never arguments) for 48 hours or 50 turns per agent (up to 200 calls per turn). Error snippets and summaries pass through client-side secret redaction before persistence; see [SECURITY.md](SECURITY.md).

## Requirements

- Buzz Desktop with `ctx.agents.registerTab` (present in `block/buzz-app` since `a65463acb`) and `session.agentActivity`. On older builds without `registerTab`, the fleet page still loads without the profile tab.

## Tests

Run all unit, wiring, packaging, and E2E tests (Node.js 24+, zero npm dependencies):

```sh
node --test test/*.test.mjs
```

Run browser E2E tests against a `block/buzz-app` checkout pinned at the commit in `.github/workflows/ci.yml`:

```sh
test/run.sh /path/to/block/buzz-app
```

## Attribution and license

Licensed under the **Apache License, Version 2.0**. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

Originally derived from [`0xnfrith/buzz-plugins`](https://github.com/0xnfrith/buzz-plugins) (`plugins/agent-stats`), licensed under Apache-2.0, with Agent Fleet consolidation, model resolution, breakout views, and security/architecture hardening by Pagoda Technology Group.

Documentation standard: googledev-style.
