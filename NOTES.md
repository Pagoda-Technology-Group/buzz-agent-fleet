# Agent Stats: notes

What went through Buzz's API and what did not, what the telemetry carries, and what was and was not checked. Written while building the plugin; read it before you change one.

**Tested against** block/buzz-app `51d63954c074e94497dc030b54a204d34b7471be` (v1.0.2, 13 November 2026). The frame formats come from block/buzz `d839d3731a11ab363a69e7f5b851c3031b7680dd`, `docs/nips/NIP-AO.md` (the live telemetry) and `docs/nips/NIP-AM.md` (the stored metrics). The workflow `.github/workflows/ci.yml` runs the browser tests at the first commit; `test/app-ref.test.mjs` keeps the two in step. `ctx.agents.registerTab` was added to block/buzz-app on 29 October 2026 (`a65463acb`), so the pin must not move back before that.

## Through the plugin API

| Need | Route | Where it is written down |
| --- | --- | --- |
| Read the agents' telemetry | `ctx.relay.snapshot().session.agentActivity`: `activate()` takes the lease that makes Buzz listen, `snapshot()` holds the decrypted frames and the turn states, `subscribe()` says when they change | **Not documented for plugins.** `docs/plugin-architecture.md` describes it only for the bundled Agent Activity plugin ("Plugin activation owns its telemetry lease"); the type is internal (`src/features/agents/activity.ts`) and is not in the public contract (`src/plugins/api.ts`). The `relay` service itself is public, and the vim and support plugins in this repository already read the session through it. |
| A tab on an agent's profile | `ctx.agents.registerTab({ id, title, component, when, subscribe })` | `docs/plugin-architecture.md`, "A plugin, bundled or installed, can add a tab to the settings of agents running here or hosted". It follows Activity, in the profile panel and the Agents page. |
| A page | `ctx.pages.register({ id, title, primary, layout, component })` | `docs/plugin-architecture.md`. |
| The agents' names | `ctx.agents.snapshot()` and `subscribe()` | `src/features/agents/service.ts`. |

Because the first row is not a promise, the plugin checks that `agentActivity` has `activate`, `snapshot` and `subscribe` before it uses them. If it does not, the page and the tab say "This version of Buzz does not share agent telemetry with plugins" and nothing else happens. If Block closes that surface, this is where it will show.

`registerTab` is only called when it exists, so an older Buzz gets the page and no tab.

Why there is a page as well as a tab: `agentSections` returns nothing for an agent whose place is `elsewhere` (an agent of the owner on another device, which this copy of Buzz does not run), so no plugin tab can appear in its profile. Its telemetry still arrives, because the relay sends it to the owner. The page is the only place such an agent can be seen. Taking over the profile panel with a higher-priority `panels.register` would have covered it too, but it replaces Block's own Profiles panel, so it was not done.

### The DOM

One route, tagged `[DOM]` in `plugin.js`: a single `<style>` element in `document.head`, because API v1 has no style service. It is created and removed inside `ctx.effect`. Nothing reads or changes the page's own elements.

## What the telemetry carries

**Observer frames (kind 24200)** are ephemeral: the relay must not store them (NIP-AO), and Buzz does not either. The host decrypts each one and holds at most 200 envelopes or 2 MiB, and 512 turns, in memory (`src/features/agents/activity.ts`). The route starts at the moment the lease is taken (`src/features/relay/live.ts`, `route.since = now`), so there is no history to read. A frame is `{ seq, timestamp, kind, payload }` with `agentIndex`, `channelId`, `sessionId`, `turnId` and, on `turn_started`, `startedAt`; `kind: "batch"` carries several in `payload.events`.

What the plugin reads:

| Frame | Used for |
| --- | --- |
| `turn_started` | The turn, its start (`startedAt`) |
| any frame with a `turnId` | The turn's last report, the agent's last activity |
| `turn_completed`, `turn_error`, `agent_panic` | The turn's end (the first one wins) |
| `acp_read` or `acp_write` with `session/update` and `tool_call` or `tool_call_update` | Commands run (once per `toolCallId`: ACP kind `execute`, or Buzz's shell tool by its exact wire name `buzz-dev-mcp__shell`, which Buzz publishes with kind `other`), and the current task (the tool's title, and for a command only its program, or for a file tool the file's name) |
| `session_config_captured`, `session/update` with `config_option_update` | The model, from the option whose category, id or name is `model` |
| `session/update` with `usage_update` | The context window, `{ used, size }` |

Everything else is ignored, as are frames from channels the viewer cannot read (Buzz drops those before the plugin sees them) and Buzz's management requests.

What they do not carry: **tokens or cost.** `usage_update` is the size of the context window, not what was spent. The model is whatever label the agent's adapter gives its `model` config option; an adapter that reports none shows none.

**Metrics frames (kind 44200)** are stored by the relay, one per finished turn, encrypted to the owner (NIP-AM). The decrypted JSON has `harness`, `model`, `channelId`, `sessionId`, `turnId`, `turnSeq`, `timestamp`, `turn` and `cumulative` (`inputTokens`, `outputTokens`, `totalTokens`, `costUsd`, cache tokens), `deltaReliable`, `pricingIdentity` and `stopReason`. **A plugin cannot read them.** Buzz's live route asks only for kind 24200 (`live.ts`); the host's decoder for the renderer accepts only that kind (`src-tauri/src/relay/agent.rs`, `decode_observer_with_key`); the plugin API has no signer and no decrypt call; and `docs/agents.md` says the Usage plugin "does not read or publish kind-44200 metrics". The one host code that decrypts 44200 is the `relay_archive` command (`src-tauri/src/archive`), which nothing in the renderer has called since #1347 ("Stop saving agent activity and metrics locally"). A plugin could call it over the app's IPC; that is a private, unversioned command that writes encrypted envelopes to a SQLite file in the app's data folder, so it was not used and not tried. Tokens and cost are left out for that reason, not for lack of effort.

## Decisions

- **A turn belongs to the day it began.** Its commands and its time count there.
- **Idempotent folding.** Everything is keyed by agent and turn id (and tool call id), so the same frame twice, or Buzz handing over its buffer again after the plugin is updated in place, changes nothing. The store also remembers the frame ids it has folded.
- **The tally is saved a second after it changes**, and when the plugin goes. A full or blocked `localStorage` only means a restart forgets the day.
- **Turn ids are agent-chosen**, so the maps are made without a prototype (a turn called `__proto__` is only a key), ids are bounded to 256 characters, a turn keeps at most 500 command ids, an agent at most 1,000 turns, and the store at most 200 agents.
- **The current task is not saved**, and is shown only for a turn Buzz says is running now, so a leftover of the turn before is never shown as current. For a command it shows the program only (`npm`, never `npm test --token=…`): arguments can carry a secret, and a shared screen is a screen. The program is read by an allowlist, not by splitting on spaces: a quoted or substituted `NAME=value` before it, a program in quotes or substituted, or a first word that starts with `-` or holds an `=` gives nothing, and the line reads just `Command`, because a guess can be a piece of a secret. The tools Buzz itself provides get plain labels (`Command`, `Read file`, `Edit file`, `View image`); any other tool is shown under the name its agent gave it.
- **Overlapping turns are merged** before their time is added, so an agent working in two channels at once is not counted twice and the total cannot pass wall-clock time.
- **Two kinds of "unavailable".** The plugin says "This version of Buzz does not share agent telemetry with plugins" when the surface is missing, and a different line when Buzz itself reports the telemetry as unavailable for the community.
- **The Stats tab is shown for every agent Buzz gives a tab to** (no `when`). For an agent that has not reported it says so.

## What was and was not checked

Checked:

- **Unit tests** (`test/*.test.mjs`, `node --test`, no install): folding of every frame kind above, the day's boundaries (in several time zones), malformed and hostile frames (wrong types, oversize ids, clocks in the future, `__proto__` as an id), the store's saving, restart and community separation, and the wiring against a made-up Buzz (lease taken once and given back, a new session, no session, a Buzz without the telemetry, a Buzz without tabs, blocked storage).
- **Browser tests** (`test/web/stats.spec.mjs`) in Buzz's own production web build at the commit above, in headless Chromium, with the harness encrypting frames to the viewer and Buzz's host decrypting them: a turn added up live and then idle; two agents, busy first; the plugin's own lease (with Agent Activity turned off it still counts, and turning Agent Stats off lets the route go); the tally across a page reload; ignored frames; no request of the plugin's own; the host reporting the registered tab; text contrast of at least 4.5 to 1 for every kind of text in both themes, measured from what the browser paints; no sideways overflow at 420 px.

Not checked:

- **The desktop app.** Nothing was installed in it; the install review, macOS WebKit and Windows are untried.
- **The Stats tab in a real profile panel.** The harness has no agent that Buzz runs or hosts, so a profile with plugin tabs cannot be opened there. The browser test confirms the host registered the tab; the tab's body is exercised only with a stand-in for React, in the unit tests.
- **Real agents.** The frames in the tests have the shape of Buzz's own parser and NIP-AO, made up. What a real agent bridge sends for a shell tool (its ACP `kind`, its title) was not seen, so the command count rests on `execute` and on the exact tool name `buzz-dev-mcp__shell`, as Buzz's own source publishes it (`current-activity.ts`, `activity-presentation.ts`). A harness that names its shell tool otherwise and does not mark it `execute` is not counted.
- **A burst of frames.** Buzz notifies the plugin as each frame arrives, so none should be lost to the 200-envelope buffer; this was reasoned from `activity.ts`, not tried with a flood.
- **Midnight, in the browser tests.** The spec sends turns that began seconds ago and expects them to be today's, so a run that starts within two minutes of local midnight waits it out. The unit tests use a fixed clock and were run under six time zones.
- **The look, by eye.** The contrast and the overflow are measured; the screenshots were produced by the test run and the page's design was not reviewed by a person when this was written.
- **Several communities at once.** The tally is kept per community scope; only one community was exercised.

## A possible follow-up

For agents that run on this computer, the agent type's own `usage()` (the route Block's Usage plugin uses, through `ctx.agents.types()`) reads the harness's session files and returns the model, the tokens and the cost of each request. That would give tokens and cost for local agents without the metrics events. It is a different source from Buzz's telemetry and covers only agents running here, so it is not part of this plugin.

## The fleet page

The consolidated primary page, **Agent fleet**, replaces the earlier separate "Agent stats" page while preserving the profile **Stats** tab. It combines the fleet overview (KPI strip, 24-hour stacked turns-per-hour histogram with time axis, host/medium/failed filters, and one row per agent with authenticated avatar via `session.media(url, "small")` plus initials fallback on load error, underlying model badge resolved from ACP → bridge `payload.dash.model` → `ctx.agents.types().models(agent)` → `agent.config.model`, state, live task, context window, medium, last result, summary, today's turns/time/commands, and 24-hour 15-minute strip) with tabbed per-agent breakouts (**Turns**, **Failures**, **Tool calls**, and **Metrics**). "Details" opens one agent: identity card with 24-hour strip, live turn card when working, persisted last-error banner (falling back to IndexedDB `row.err` across restarts), compact KPI grid, and tabbed history/search/scorecard views. "Open conversation" asks Buzz to open the turn's thread beside its channel (`ctx.navigation.open`, OpenTarget kind `conversation` with `channelId`, `messageId` and `threadRootId`, `src/features/navigation/targets.ts`, the same in v1.0.6): a plugin page never navigates the window, and a bare `buzz://` link would replace the app with an error page.

It reads the same telemetry as the stats page, plus `payload.dash` on `turn_completed`, `turn_error` and `agent_panic`, which a telemetry bridge can add to the turns it publishes for its agents:

| Field | Value |
| --- | --- |
| `v` | `1`; anything else is ignored |
| `medium` | `dm`, `channel`, `job` (a watch, timer or Interest wake) or `solo` |
| `channelName` | the channel's name, for `channel` and `solo` only |
| `result` | `ok` or `fail` |
| `errorClass` | a label such as `gateway_429`, `loop_guard`, `harness_exit`, never the error text |
| `summary` | at most seven words, written once per turn on the bridge's computer; may be blank |
| `tools`, `workMs`, `host` | tool calls in the turn, its duration, the device its agent runs on |
| `model`, `tokIn`, `tokOut`, `tokCacheRead`, `tokCacheWrite` | the model the turn ran on and its tokens summed over its model calls (prompt tokens include the cached ones); Claude and Codex only |
| `posts`, `retries`, `rateLimited` | messages posted to Buzz in the turn, model calls retried after an API error, and how many of those were rate limits (retries: Claude only) |

An idle agent's bridge sends a `seat_heartbeat` now and then: an event with no `turnId`, whose `payload.dash` is `{ v: 1, heartbeat: true }`. It keeps the agent from reading as down. Neither this page's turn rows nor the stats page's tally count it (both skip an event without a `turnId`), and Buzz's own Activity view opens no turn for it.

The bridge sends a turn's end a second time, with the same `turnId`, once its summary is written; only the summary is new. The first end sets the row's end and result, a later one only fills a blank summary. Buzz's own Activity view keeps the first end too (`turn.endedAt ??= at`). A turn end without `dash` (any other agent) still gets a row, with its result from the frame's kind and outcome.

Turn rows are kept for 14 days, at most 20,000, in IndexedDB (`megatech.agent-stats.fleet`), per community. A row also holds its turn's tool calls, at most 200: the tool's name, a one-line detail as on the stats page (a command's program, a file's name), status, start and end, and for a failed call the first 300 characters of what it said. Never the arguments. A turn keeps its calls while it is under 48 hours old or among its agent's last 50 turns, whichever keeps more; after that the calls are dropped and the turn stays. Calls that ran before Buzz was listening are not seen, so a turn's count from the bridge can be higher than the calls listed. A failed turn also keeps its error text (as the bridge scrubbed it, at most 2,000 characters), shown when its line is opened.
