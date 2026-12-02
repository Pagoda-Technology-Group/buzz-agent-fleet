# Agent Stats & Agent Fleet (Buzz plugin)

Click one of your agents in Buzz and see what it did today: **turns**, **time working**, **commands run**, **last active**, **what it is doing now**, **model**, and **context window** — plus an **Agent fleet** dashboard showing every agent across your hosts, 24-hour activity strips, turns-per-hour histogram, live tool calls, searchable call history, failures, and Today / 7-day operational metrics.

## What is included

- **Stats tab** on each agent's profile panel (after Activity)
- **Agent stats** page listing every agent that has reported, busy agents first
- **Agent fleet** page with:
  - Agent state (`Working`, `Failed`, `Idle`, `Down` after 25 minutes without frames or heartbeats)
  - Host, medium (`DM`, `#channel`, `Job`, `Solo chat`), and failed-only filters
  - 24-hour 15-minute activity strips and fleet turns-per-hour stacked histogram
  - Agent **Details** view with live tool calls, searchable retained tool calls, expanded turn facts, Today / 7-day metrics, failures, and "Open conversation" navigation

![Agent stats page in dark theme](screenshots/page-dark.png)

![Agent stats page in light theme](screenshots/page-light.png)

*Agents, keys, and metrics in the screenshots are synthetic.*

## Enriched fleet telemetry

Standard Buzz observer telemetry powers basic stats and live activity. Enriched host labels, turn mediums, summaries, heartbeats, token counts, and retry metrics use additive `payload.dash` (v1) fields produced by a compatible telemetry bridge such as [`Pagoda-Technology-Group/buzz-seat-telemetry`](https://github.com/Pagoda-Technology-Group/buzz-seat-telemetry). The telemetry bridge is installed separately; see [the field contract](NOTES.md#the-fleet-page).

## Install in Buzz

1. Open **Settings → Plugins → Manage plugins → Add**.
2. Enter this repository URL under **Git or GitHub repository** and click **Find**:

```text
https://github.com/Pagoda-Technology-Group/buzz-agent-stats
```

3. Select **Agent Stats** and install. The plugin requests no external process, no network origin, and no filesystem permission.

Alternatively, build a reproducible archive from a clean checkout and import the extracted `agent-stats` folder:

```sh
python3 package.py /path/outside/checkout/agent-stats.zip
```

`package.py` refuses dirty checkouts and existing output files, outputs the archive SHA-256, and includes `manifest.json`, `plugin.js`, `README.md`, `NOTES.md`, `icon.png`, `LICENSE`, `NOTICE`, synthetic `screenshots/`, and `SOURCE.txt`.

> [!NOTE]
> This plugin retains the upstream plugin ID (`megatech.agent-stats`) for seamless upgrades. Buzz's plugin importer rejects installing an existing ID from a different source URL: back up or export device-local history before removing an older source and adding this repository.

## Storage and privacy

- **No outbound requests:** The plugin publishes nothing and makes zero network requests.
- **Stats tally (`localStorage`):** Scoped per community (`megatech.agent-stats:<scope>`), keeping today and yesterday's turn IDs, command IDs, timestamps, and model labels. Never saves commands, arguments, or messages.
- **Fleet history (`IndexedDB`):** Scoped per community (`megatech.agent-stats.fleet`), retaining up to 20,000 turns for 14 days and tool-call metadata (program or filename only, never arguments) for 48 hours or 50 turns per agent (up to 200 calls per turn). Error snippets and summaries pass through client-side secret redaction before persistence; see [SECURITY.md](SECURITY.md).

## Requirements

- Buzz Desktop with `ctx.agents.registerTab` (present in `block/buzz-app` since `a65463acb`) and `session.agentActivity`. On older builds without `registerTab`, the pages still load without the profile tab.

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

Originally derived from [`0xnfrith/buzz-plugins`](https://github.com/0xnfrith/buzz-plugins) (`plugins/agent-stats`), licensed under Apache-2.0, with Agent Fleet additions and security/architecture hardening by Pagoda Technology Group.

Documentation standard: googledev-style.
