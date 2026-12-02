// Agent Fleet plugin for Buzz (Apache License 2.0).
// Original Agent Stats plugin: Copyright 0xnfrith/buzz-plugins contributors (https://github.com/0xnfrith/buzz-plugins).
// Modified 2026 by Pagoda Technology Group: consolidated into a single Agent Fleet workspace page + profile Stats tab,
// underlying model resolution, authenticated avatar loading with monogram fallback, unslopped agent breakouts,
// defense-in-depth client-side secret redaction, per-agent indexing, and lifecycle/durability fixes.
//
// Fleet dashboard and per-agent breakouts from live Buzz observer telemetry and optional bridge fields (`payload.dash`).
// Adds a single "Agent fleet" primary page plus a "Stats" tab on each agent's profile panel. No build step: this file is
// the plugin. Nothing is published and nothing leaves the computer.
//
// Where the numbers come from. A plugin that injects `relay` gets the session, and the session's `agentActivity` holds the owner's agent
// telemetry, already decrypted by the host (the plugin never sees a key). Taking its lease (`activate`) is what makes the host listen.
// Block documents this only for its own Agent Activity plugin, so it is detected, not assumed: without it the plugin says so and shows
// nothing. The telemetry is live only (nothing is stored by the relay or the app), so "today" means "seen while Buzz was open today".

export const inject = ["react", "relay", "agents", "pages", "navigation"];

export const PLUGIN_ID = "megatech.agent-stats";
export const STORAGE_KEY = PLUGIN_ID;

const MAX_ID = 256; // Buzz's own limit for a turn or session id in a frame
const MAX_TURNS_PER_AGENT = 1000;
const MAX_COMMANDS_PER_TURN = 500;
const MAX_AGENTS = 200;
const KEEP_DAYS = 2; // today and the day before, so a turn that crosses midnight is still counted on the day it began
const FORGET_AGENT_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const FUTURE_SLACK_MS = 5000; // a frame stamped further ahead than this is a clock error, as in Buzz
const SAVE_DELAY_MS = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ENDS = new Set(["turn_completed", "turn_error", "agent_panic"]);
const HEX64 = /^[0-9a-f]{64}$/;

const object = (value) => (value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined);
const text = (value, max = MAX_ID) => (typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined);
const finite = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const pad = (n) => String(n).padStart(2, "0");
/** A map keyed by names an agent chooses (turn ids), so one called "__proto__" is just a key. */
const dict = () => Object.create(null);

/** The local calendar day of a time, as the key that says which day a turn belongs to. */
export function dayKey(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Reading frames. A frame is `{ id, agent, createdAt, plaintext }`; the plaintext is JSON: one event, or a "batch" of them.

/** The events inside one frame's plaintext. Anything that does not parse, and Buzz's management requests, give none. */
export function frameItems(plaintext) {
  let raw;
  try {
    raw = JSON.parse(plaintext);
  } catch {
    return [];
  }
  const envelope = object(raw);
  if (!envelope || envelope.kind === "agent_management_request") return [];
  if (envelope.kind === "batch") {
    const events = object(envelope.payload)?.events;
    return Array.isArray(events) ? events.map(object).filter(Boolean) : [];
  }
  return [envelope];
}

/** The model an agent reports in its ACP config options, as its own label for it, or undefined when it reports none. */
export function modelLabel(options) {
  if (!Array.isArray(options)) return undefined;
  for (const raw of options) {
    const option = object(raw);
    if (!option) continue;
    const named = [option.category, option.id, option.name].some((value) => typeof value === "string" && value.toLowerCase() === "model");
    const current = option.currentValue;
    if (!named || typeof current !== "string" || !current) continue;
    // Choices are a flat list, or groups of them.
    const choices = (Array.isArray(option.options) ? option.options : []).flatMap((choice) => {
      const entry = object(choice);
      return Array.isArray(entry?.options) ? entry.options : [entry];
    });
    const chosen = choices.map(object).find((choice) => choice?.value === current);
    const label = text(chosen?.name, 200) ?? current;
    return label.slice(0, 80);
  }
  return undefined;
}

/** Buzz's own shell tool, as it is named on the wire: it is published with ACP kind `other`, so the kind alone does not say it runs a command. */
export const SHELL_TOOL = "buzz-dev-mcp__shell";

/** Whether a tool call is a command: ACP's own kind for running one, or Buzz's shell tool by its exact name. */
export function isCommand(kind, title) {
  return kind === "execute" || title === SHELL_TOOL;
}

/** Plain labels for the tools Buzz itself provides; any other tool is shown under the name its agent gave it. */
const TOOL_LABELS = new Map([
  [SHELL_TOOL, "Command"],
  ["buzz-dev-mcp__read_file", "Read file"],
  ["buzz-dev-mcp__str_replace", "Edit file"],
  ["buzz-dev-mcp__view_image", "View image"],
]);

function basename(value) {
  if (typeof value !== "string" || !value.trim() || /[\r\n]/.test(value)) return undefined;
  const name = value.split(/[/\\]/).filter(Boolean).at(-1);
  return name && name !== "." && name !== ".." ? name.slice(0, 80) : undefined;
}

/**
 * The program a command line runs, and nothing after it: arguments can carry a token. Plain `NAME=value` settings before the program are
 * skipped. Anything the plugin cannot read with certainty (a quoted or substituted value, a program in quotes, a first word that starts
 * with `-` or holds an `=`) gives nothing rather than a guess, because a guess can be a piece of a secret.
 */
export function programName(command) {
  const line = command
    .split(/\r?\n/)
    .find((part) => part.trim())
    ?.replace(/\p{Cc}/gu, " ");
  const words = line?.trim().split(/\s+/) ?? [];
  let word;
  for (const candidate of words) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(candidate)) {
      word = candidate;
      break;
    }
    // A setting whose value could run past this word, or hide something, makes everything after it unreliable.
    if (/["'`$()\\;&|<>{}]/.test(candidate)) return undefined;
  }
  word = word?.replace(/^\(+/, "").replace(/;+$/, "");
  if (!word || word.startsWith("-") || word.includes("=") || !/^[\w.+@%~:/\\-]+$/.test(word)) return undefined;
  const name = word.split(/[/\\]/).filter(Boolean).at(-1);
  return name ? name.slice(0, 40) : undefined;
}

/** A short line that says what a tool call is working on: the program of a command (never its arguments), or the name of a file. */
export function toolDetail(rawInput) {
  let input = rawInput;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      return undefined;
    }
  }
  input = object(input);
  if (!input) return undefined;
  if (typeof input.command === "string") {
    const program = programName(input.command);
    if (program) return program;
  }
  return basename(input.path) ?? basename(input.file_path) ?? basename(input.filePath);
}

/**
 * Adds one event of one agent to `state` (what is kept between restarts) and `live` (what is only worth showing now: the current tool
 * call and the context window). It is idempotent: the same event, seen twice, changes nothing the second time. Returns whether `state`
 * changed.
 */
export function foldItem(state, live, agent, item, now = Date.now()) {
  const kind = text(item.kind, 64);
  const turnId = text(item.turnId);
  if (!kind || !turnId || !HEX64.test(agent)) return false;
  const at = Date.parse(item.timestamp);
  if (!Number.isFinite(at) || at > now + FUTURE_SLACK_MS) return false;
  const payload = object(item.payload) ?? {};
  const entry = (state.agents[agent] ??= { turns: dict(), last: 0 });
  let changed = false;
  let turn = entry.turns[turnId];
  if (!turn) {
    const started = kind === "turn_started" ? Date.parse(item.startedAt) : NaN;
    const s = Number.isFinite(started) && started <= at ? started : at;
    turn = entry.turns[turnId] = { s, l: at, d: dayKey(s), c: [] };
    changed = true;
  } else if (kind === "turn_started") {
    const started = Date.parse(item.startedAt);
    if (Number.isFinite(started) && started < turn.s) {
      turn.s = started;
      turn.d = dayKey(started);
      changed = true;
    }
  }
  if (at > turn.l) {
    turn.l = at;
    changed = true;
  }
  if (at > entry.last) {
    entry.last = at;
    changed = true;
  }
  // The first end wins: a heartbeat that arrives late does not reopen a finished turn.
  if (ENDS.has(kind) && turn.e === undefined) {
    turn.e = at;
    changed = true;
  }
  if (kind === "session_config_captured") {
    const model = modelLabel(payload.configOptions);
    if (model && entry.model !== model) {
      entry.model = model;
      changed = true;
    }
  }
  const update = (kind === "acp_read" || kind === "acp_write") && payload.method === "session/update" ? object(object(payload.params)?.update) : undefined;
  if (update) {
    const type = text(update.sessionUpdate, 64);
    if (type === "config_option_update") {
      const model = modelLabel(update.configOptions);
      if (model && entry.model !== model) {
        entry.model = model;
        changed = true;
      }
    } else if (type === "usage_update") {
      const used = finite(update.used);
      const size = finite(update.size);
      if (used !== undefined && size !== undefined && size > 0) {
        const slot = (live[agent] ??= {});
        if (!slot.context || at >= slot.context.at) slot.context = { used, size, at };
      }
    } else if (type === "tool_call" || type === "tool_call_update") {
      const id = text(update.toolCallId);
      if (id) {
        const title = typeof update.title === "string" && update.title ? update.title.slice(0, 120) : undefined;
        if (isCommand(update.kind, title) && !turn.c.includes(id) && turn.c.length < MAX_COMMANDS_PER_TURN) {
          turn.c.push(id);
          changed = true;
        }
        const slot = (live[agent] ??= {});
        const before = slot.task?.id === id ? slot.task : undefined;
        if (!slot.task || at >= slot.task.at) {
          slot.task = {
            id,
            at,
            turnId,
            title: title ?? before?.title,
            detail: toolDetail(update.rawInput) ?? before?.detail,
            status: typeof update.status === "string" ? update.status : before?.status,
          };
        }
      }
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// What is kept, and the numbers made from it.

export function emptyState() {
  return { v: 1, agents: dict() };
}

/** Reads the saved tally. A value that is missing, hand-edited or from another version gives an empty one, never an error. */
export function parseState(raw) {
  const state = emptyState();
  let saved;
  try {
    saved = object(JSON.parse(raw));
  } catch {
    return state;
  }
  const agents = object(saved?.agents);
  if (saved?.v !== 1 || !agents) return state;
  for (const [agent, value] of Object.entries(agents)) {
    const source = object(value);
    if (!HEX64.test(agent) || !source) continue;
    const entry = { turns: dict(), last: finite(source.last) ?? 0 };
    if (text(source.model, 80)) entry.model = source.model;
    for (const [id, row] of Object.entries(object(source.turns) ?? {})) {
      const turn = object(row);
      if (!text(id) || !turn || finite(turn.s) === undefined || finite(turn.l) === undefined || !text(turn.d, 10)) continue;
      const kept = { s: turn.s, l: turn.l, d: turn.d, c: (Array.isArray(turn.c) ? turn.c : []).filter((c) => text(c)).slice(0, MAX_COMMANDS_PER_TURN) };
      if (finite(turn.e) !== undefined) kept.e = turn.e;
      entry.turns[id] = kept;
    }
    state.agents[agent] = entry;
  }
  return state;
}

/** Drops what no longer counts: turns older than yesterday, agents long quiet, and the oldest turns beyond the cap. Returns whether it dropped any. */
export function pruneState(state, now = Date.now()) {
  let dropped = false;
  const oldest = dayKey(now - (KEEP_DAYS - 1) * DAY_MS);
  for (const [agent, entry] of Object.entries(state.agents)) {
    for (const [id, turn] of Object.entries(entry.turns)) {
      if (turn.d < oldest) {
        delete entry.turns[id];
        dropped = true;
      }
    }
    const ids = Object.keys(entry.turns);
    if (ids.length > MAX_TURNS_PER_AGENT) {
      ids.sort((a, b) => entry.turns[a].s - entry.turns[b].s);
      for (const id of ids.slice(0, ids.length - MAX_TURNS_PER_AGENT)) delete entry.turns[id];
      dropped = true;
    }
    if (!ids.length && now - entry.last > FORGET_AGENT_AFTER_MS) {
      delete state.agents[agent];
      dropped = true;
    }
  }
  const agents = Object.entries(state.agents);
  if (agents.length > MAX_AGENTS) {
    agents.sort((a, b) => b[1].last - a[1].last);
    for (const [agent] of agents.slice(MAX_AGENTS)) delete state.agents[agent];
    dropped = true;
  }
  return dropped;
}

/** One agent's numbers for today. `working` is the set of `agent:turnId` keys Buzz says are in progress right now. */
export function agentStats(state, agent, { now = Date.now(), working = new Set(), live = {} } = {}) {
  const entry = state.agents[agent];
  if (!entry) return undefined;
  const today = dayKey(now);
  let turns = 0;
  const spans = [];
  let commands = 0;
  const running = new Set();
  for (const [id, turn] of Object.entries(entry.turns)) {
    if (turn.d !== today) continue;
    turns++;
    commands += turn.c.length;
    const open = turn.e === undefined && working.has(`${agent}:${id}`);
    if (open) running.add(id);
    // A finished turn lasts until its end; a running one until now; one that stopped reporting without an end, until its last frame.
    spans.push([turn.s, Math.max(turn.s, turn.e ?? (open ? now : turn.l))]);
  }
  // Turns of one agent can overlap (two channels at once): the time they share counts once, so the total never passes the clock.
  let workingMs = 0;
  let current;
  for (const span of spans.sort((a, b) => a[0] - b[0])) {
    if (current && span[0] <= current[1]) current[1] = Math.max(current[1], span[1]);
    else {
      if (current) workingMs += current[1] - current[0];
      current = [...span];
    }
  }
  if (current) workingMs += current[1] - current[0];
  const busy = running.size > 0;
  const slot = live[agent] ?? {};
  return {
    agent,
    turns,
    workingMs,
    commands,
    lastActive: entry.last || undefined,
    working: busy,
    model: entry.model,
    // The tool call shown is one of a turn that is running now, never a leftover of the turn before.
    task: busy && running.has(slot.task?.turnId) ? slot.task : undefined,
    context: slot.context,
  };
}

/** Time as "42s", "7m 05s" or "1h 12m". */
export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${pad(total % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
}

/** "just now", "12 min ago", "3 h ago", or the date for anything older than a day. */
export function formatAgo(ms, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - ms) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds} s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** The context window as "42% of 200,000". */
export function formatContext(context) {
  if (!context) return undefined;
  const percent = Math.min(100, Math.max(0, Math.round((context.used / context.size) * 100)));
  return `${percent}% of ${Math.round(context.size).toLocaleString("en-US")}`;
}

/** What an agent is doing right now, from its current tool call. */
export function formatTask(task) {
  if (!task?.title) return undefined;
  const title = TOOL_LABELS.get(task.title) ?? task.title;
  return task.detail ? `${title} · ${task.detail}` : title;
}

/**
 * The store: the tally, the live details, and the link to Buzz's telemetry. `storage` is localStorage (or anything with getItem and
 * setItem), `schedule` and `cancel` are the timer used to save once in a while, not on every frame.
 */
export function createStatsStore({ storage, key = STORAGE_KEY, now = () => Date.now(), schedule = (fn, ms) => setTimeout(fn, ms), cancel = (id) => clearTimeout(id) } = {}) {
  let scope = "";
  let state = emptyState();
  let live = dict();
  let working = new Set();
  let status = "connecting";
  let seen = new Set();
  let timer;
  let dirty = false;
  let version = 0;
  let snapshot = Object.freeze({ version, status });
  const listeners = new Set();
  const slot = () => `${key}:${scope}`;

  function publish() {
    version++;
    snapshot = Object.freeze({ version, status });
    for (const listener of [...listeners]) listener();
  }
  function save() {
    timer = undefined;
    if (!dirty) return;
    dirty = false;
    try {
      pruneState(state, now());
      storage?.setItem(slot(), JSON.stringify(state));
    } catch {
      // A full or blocked store only means the tally is not kept across a restart.
    }
  }
  function touch() {
    dirty = true;
    timer ??= schedule(save, SAVE_DELAY_MS);
  }
  function load() {
    try {
      state = parseState(storage?.getItem(slot()) ?? "");
    } catch {
      state = emptyState();
    }
    pruneState(state, now());
  }
  return {
    /** Moves to another community: saves this one's tally and reads that one's. */
    useScope(next) {
      if (next === scope) return;
      this.flush();
      scope = next;
      live = dict();
      seen = new Set();
      working = new Set();
      load();
      publish();
    },
    /** Folds in the frames not seen before. `inProgress` lists the `agent:turnId` keys Buzz says are working now. */
    ingest(frames, inProgress = []) {
      let changed = false;
      const current = new Set();
      for (const frame of frames) {
        if (!frame || typeof frame.id !== "string") continue;
        current.add(frame.id);
        if (seen.has(frame.id)) continue;
        for (const item of frameItems(frame.plaintext)) changed = foldItem(state, live, frame.agent, item, now()) || changed;
      }
      seen = current; // what Buzz no longer holds cannot arrive again
      const next = new Set(inProgress);
      const moved = next.size !== working.size || [...next].some((value) => !working.has(value));
      working = next;
      if (changed) touch();
      if (changed || moved) publish();
      return changed;
    },
    setStatus(next) {
      if (next === status) return;
      status = next;
      publish();
    },
    /** One agent's numbers now, or undefined when it has not reported. */
    statsFor: (agent, at = now()) => agentStats(state, agent, { now: at, working, live }),
    /** The agents that have reported, the busy ones first, then the most recently active. */
    agents: (at = now()) =>
      Object.keys(state.agents)
        .map((agent) => agentStats(state, agent, { now: at, working, live }))
        .sort((a, b) => Number(b.working) - Number(a.working) || (b.lastActive ?? 0) - (a.lastActive ?? 0)),
    snapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    flush() {
      if (timer !== undefined) cancel(timer);
      timer = undefined;
      if (dirty) save();
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The fleet: one row per turn, from the dashboard fields a telemetry bridge adds to a turn's end (`payload.dash`, see NOTES.md), kept
// for two weeks in IndexedDB on this computer, each with its tool calls for two days; and, in memory only, each agent's last error and
// last heartbeat.

export const FLEET_KEEP_MS = 14 * DAY_MS;
export const FLEET_MAX_ROWS = 20_000;
/** No frame and no heartbeat for this long, and an agent reads as down. */
export const DOWN_AFTER_MS = 25 * 60 * 1000;
const MAX_CALLS_PER_TURN = 200;
/** A turn keeps its tool calls while it is this recent, or among its agent's last CALLS_KEEP_TURNS turns. */
export const CALLS_KEEP_MS = 48 * 3600_000;
export const CALLS_KEEP_TURNS = 50;
const MAX_CALL_ERROR = 300;
const MAX_SUMMARY = 80;
const MAX_ERROR = 2000;
const PRUNE_INTERVAL_MS = 60_000;
export const MEDIA = ["dm", "channel", "job", "solo"];
const MEDIUM_LABELS = { dm: "DM", channel: "Channel", job: "Job", solo: "Solo chat" };
const RESULTS = new Set(["ok", "fail"]);

const SECRET_RULES = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[redacted]"],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g, "[redacted]"],
  [/\b((?:https?|wss?|postgres(?:ql)?|mysql|redis|rediss|amqp|amqps|mongodb(?:\+srv)?):\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[redacted]@"],
  [/\b[0-9a-fA-F]{64}\b/g, "[redacted]"],
  [/nsec1[02-9ac-hj-np-z]{20,}/g, "[redacted]"],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/\b[srp]k_(?:live|test)_[A-Za-z0-9]{16,}/g, "[redacted]"],
  [/\bwhsec_[A-Za-z0-9]{16,}/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[redacted]"],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, "[redacted]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[redacted]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[redacted]"],
  [/\bcfut_[A-Za-z0-9_-]{20,}/g, "[redacted]"],
  [/\bxai-[A-Za-z0-9_-]{20,}/g, "[redacted]"],
  [/\bhf_[A-Za-z0-9]{20,}/g, "[redacted]"],
  [/\bnpm_[A-Za-z0-9]{20,}/g, "[redacted]"],
  [/\bpypi-[A-Za-z0-9_-]{20,}/g, "[redacted]"],
  [/\blin_api_[A-Za-z0-9]{20,}/g, "[redacted]"],
  [/\bdp\.(?:st|pt|sa|ct)\.[A-Za-z0-9._-]{20,}/g, "[redacted]"],
  [/\b0\.[0-9a-fA-F-]{36}\.[A-Za-z0-9+/=]{20,}/g, "[redacted]"],
  [/\b[A-Za-z0-9+/]{86}==/g, "[redacted]"],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[redacted]"],
  [/\b(?:bearer|basic)\s+[A-Za-z0-9._\-+/=]{8,}/gi, "[redacted]"],
  [/(["']?\b(?:bw_session|session_?token|access_?token|refresh_?token|auth_?token|id_?token|token|secret|client_?secret|password|passwd|pwd|api[_-]?key|private[_-]?key|authorization)\b["']?\s*[=:]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]]+)/gi, "$1[redacted]"],
];

/** Defense-in-depth client-side secret redaction before persisting error or summary text locally. */
export function scrubText(value) {
  if (typeof value !== "string" || !value) return "";
  let out = value;
  for (const [pattern, replacement] of SECRET_RULES) out = out.replace(pattern, replacement);
  return out;
}

/** The dashboard fields of a turn's end, when its frame carries them: only known values, each bounded. */
export function readDash(payload) {
  const dash = object(object(payload)?.dash);
  if (!dash || dash.v !== 1) return undefined;
  const out = {};
  if (MEDIA.includes(dash.medium)) out.m = dash.medium;
  const channel = text(dash.channelName, 100);
  if (channel && out.m !== "dm" && out.m !== "job") out.ch = channel;
  if (RESULTS.has(dash.result)) out.r = dash.result;
  const cls = text(dash.errorClass, 32);
  if (cls && /^[a-z0-9_]+$/.test(cls)) out.x = cls;
  const summary = typeof dash.summary === "string" ? scrubText(dash.summary).replace(/\p{Cc}/gu, " ").trim().slice(0, MAX_SUMMARY) : "";
  if (summary) out.sum = summary;
  const tools = finite(dash.tools);
  if (tools !== undefined && tools >= 0) out.n = Math.floor(tools);
  const host = text(dash.host, 40);
  if (host) out.h = host;
  const work = finite(dash.workMs);
  if (work !== undefined && work >= 0) out.w = work;
  const model = text(dash.model, 60);
  if (model) out.mo = model;
  // Counts the bridge adds from the transcript: tokens (prompt tokens include the cached ones), posts to Buzz, retried model calls.
  for (const [key, field] of [["tokIn", "ti"], ["tokOut", "to"], ["tokCacheRead", "tcr"], ["tokCacheWrite", "tcw"], ["posts", "po"], ["retries", "rt"], ["rateLimited", "rl"]]) {
    const n = finite(dash[key]);
    if (n !== undefined && n >= 0) out[field] = Math.floor(n);
  }
  return out;
}

const OUTCOME_FAILS = new Set(["failed", "terminated"]);

/**
 * Adds one event of one agent to the fleet's turn rows (`rows`, a Map kept on disk) and its memory-only details (`live`). Idempotent:
 * the first end of a turn sets its end and result; a later end of the same turn adds only a summary the first one lacked. Returns
 * whether a row changed.
 */
export function foldFleet(rows, live, agent, item, now = Date.now()) {
  const kind = text(item.kind, 64);
  // A heartbeat names no turn: it only says the agent is up.
  if (kind === "seat_heartbeat" && HEX64.test(agent) && object(object(item.payload)?.dash)?.heartbeat === true) {
    const at = Date.parse(item.timestamp);
    if (!Number.isFinite(at) || at > now + FUTURE_SLACK_MS) return false;
    const slot = (live[agent] ??= { last: 0 });
    if (!(at > (slot.beat ?? 0))) return false;
    slot.beat = at;
    const host = text(item.payload.dash.host, 40);
    if (host) slot.host = { host, at };
    return true;
  }
  const turnId = text(item.turnId);
  if (!kind || !turnId || !HEX64.test(agent)) return false;
  const at = Date.parse(item.timestamp);
  if (!Number.isFinite(at) || at > now + FUTURE_SLACK_MS) return false;
  const payload = object(item.payload) ?? {};
  const slot = (live[agent] ??= { last: 0 });
  if (at > slot.last) slot.last = at;
  const key = `${agent}:${turnId}`;
  let row = rows.get(key);
  let changed = false;
  if (!row) {
    row = { k: key, a: agent, t: turnId, s: at, l: at };
    rows.set(key, row);
    changed = true;
  }
  if (!(row.l >= at)) {
    row.l = at;
    changed = true;
  }
  if (kind === "turn_started") {
    const started = Date.parse(item.startedAt);
    if (Number.isFinite(started) && started <= at && started < row.s) {
      row.s = started;
      changed = true;
    }
  } else if (at < row.s) {
    row.s = at;
    changed = true;
  }
  const root = text(payload.threadRootEventId, 64);
  if (root && HEX64.test(root) && !row.root) {
    row.root = root;
    changed = true;
  }
  const channel = text(item.channelId, 64);
  if (channel && !row.cid) {
    row.cid = channel;
    changed = true;
  }
  if (ENDS.has(kind)) {
    const dash = readDash(payload);
    if (row.e === undefined) {
      row.e = at;
      const outcome = text(payload.outcome, 32);
      const failed = kind !== "turn_completed" || OUTCOME_FAILS.has(outcome);
      row.r = dash?.r ?? (failed ? "fail" : "ok");
      const cls = dash?.x ?? (kind === "agent_panic" ? "harness_exit" : kind === "turn_error" ? "other" : failed ? outcome : undefined);
      if (cls) row.x = cls;
      for (const field of ["m", "ch", "n", "h", "w", "mo", "ti", "to", "tcr", "tcw", "po", "rt", "rl"]) if (dash?.[field] !== undefined) row[field] = dash[field];
      if (dash?.sum) row.sum = dash.sum;
      changed = true;
      if (failed) {
        const scrubbed = typeof payload.error === "string" && payload.error ? scrubText(payload.error).slice(0, MAX_ERROR) : undefined;
        const error = scrubbed || (kind !== "turn_completed" ? kind : outcome || "failed");
        if (!slot.error || at >= slot.error.at) slot.error = { text: error, at, turnId };
        if (scrubbed) row.err = scrubbed;
      }
    } else if (dash?.sum && !row.sum) {
      // The bridge sends a turn's end again once its summary is written; only the summary is new.
      row.sum = dash.sum;
      changed = true;
    }
  }
  const update = (kind === "acp_read" || kind === "acp_write") && payload.method === "session/update" ? object(object(payload.params)?.update) : undefined;
  const type = update && text(update.sessionUpdate, 64);
  if (type === "tool_call" || type === "tool_call_update") {
    const id = text(update.toolCallId);
    if (id) {
      const calls = row.c ?? [];
      let call = calls.find((c) => c.id === id);
      const before = call ? JSON.stringify(call) : "";
      if (!call && calls.length < MAX_CALLS_PER_TURN) {
        call = { id, s: at };
        row.c = [...calls, call];
      }
      if (call) {
        const title = typeof update.title === "string" && update.title ? update.title.slice(0, 120) : undefined;
        if (title) call.title = title;
        // Only the one-line detail is kept (a command's program, a file's name), never the arguments.
        const detail = toolDetail(update.rawInput);
        if (detail) call.detail = detail;
        const status = text(update.status, 32);
        if (status) call.status = status;
        if ((status === "completed" || status === "failed") && call.e === undefined) call.e = at;
        const error = status === "failed" ? callError(update.content) : undefined;
        if (error && !call.err) call.err = error;
        if (JSON.stringify(call) !== before) changed = true;
      }
    }
  }
  return changed;
}

/** What a failed call said, from the text of its content: one line, scrubbed and bounded. */
function callError(content) {
  if (!Array.isArray(content)) return undefined;
  for (const part of content) {
    const body = object(object(part)?.content) ?? object(part);
    if (body?.type === "text" && typeof body.text === "string") {
      const line = scrubText(body.text).replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim().slice(0, MAX_CALL_ERROR);
      if (line) return line;
    }
  }
  return undefined;
}

/** Drops rows older than two weeks and the oldest beyond the cap. Returns the keys dropped. */
export function pruneFleet(rows, now = Date.now()) {
  const dropped = [];
  for (const [key, row] of rows) {
    if ((row.e ?? row.s) < now - FLEET_KEEP_MS) {
      rows.delete(key);
      dropped.push(key);
    }
  }
  if (rows.size > FLEET_MAX_ROWS) {
    const oldest = [...rows.values()].sort((a, b) => a.s - b.s).slice(0, rows.size - FLEET_MAX_ROWS);
    for (const row of oldest) {
      rows.delete(row.k);
      dropped.push(row.k);
    }
  }
  return dropped;
}

/** A row read back from disk: only the fields the plugin writes, each checked. */
export function parseRow(raw) {
  const row = object(raw);
  if (!row || !text(row.k, 600) || !HEX64.test(row.a) || !text(row.t) || finite(row.s) === undefined || row.k !== `${row.a}:${row.t}`) return undefined;
  const out = { k: row.k, a: row.a, t: row.t, s: row.s };
  if (finite(row.e) !== undefined) out.e = row.e;
  if (finite(row.l) !== undefined) out.l = row.l;
  if (MEDIA.includes(row.m)) out.m = row.m;
  if (text(row.ch, 100)) out.ch = row.ch;
  if (text(row.cid, 64)) out.cid = row.cid;
  if (text(row.root, 64) && HEX64.test(row.root)) out.root = row.root;
  if (RESULTS.has(row.r)) out.r = row.r;
  if (text(row.x, 32)) out.x = row.x;
  if (text(row.sum, MAX_SUMMARY)) out.sum = row.sum;
  if (finite(row.n) !== undefined) out.n = row.n;
  if (text(row.h, 40)) out.h = row.h;
  if (finite(row.w) !== undefined) out.w = row.w;
  if (text(row.mo, 60)) out.mo = row.mo;
  for (const field of ["ti", "to", "tcr", "tcw", "po", "rt", "rl"]) if (finite(row[field]) !== undefined && row[field] >= 0) out[field] = row[field];
  if (text(row.err, MAX_ERROR)) out.err = row.err;
  const calls = Array.isArray(row.c) ? row.c.slice(0, MAX_CALLS_PER_TURN).map(parseCall).filter(Boolean) : [];
  if (calls.length) out.c = calls;
  return out;
}

function parseCall(raw) {
  const call = object(raw);
  if (!call || !text(call.id) || finite(call.s) === undefined) return undefined;
  const out = { id: call.id, s: call.s };
  if (finite(call.e) !== undefined) out.e = call.e;
  if (text(call.title, 120)) out.title = call.title;
  if (text(call.detail, 200)) out.detail = call.detail;
  if (text(call.status, 32)) out.status = call.status;
  if (text(call.err, MAX_CALL_ERROR)) out.err = call.err;
  return out;
}

/**
 * Drops the tool calls of turns that are both older than two days and not among their agent's last 50 turns; the turn row stays.
 * Returns the keys of the rows changed.
 */
export function pruneCalls(rows, now = Date.now()) {
  // Ranked among all the agent's turns, with calls or not: a run of turns without calls does not keep older calls alive.
  const byAgent = new Map();
  for (const row of rows.values()) (byAgent.get(row.a) ?? byAgent.set(row.a, []).get(row.a)).push(row);
  const changed = [];
  for (const mine of byAgent.values()) {
    if (!mine.some((row) => row.c)) continue;
    mine.sort((a, b) => b.s - a.s);
    mine.forEach((row, index) => {
      if (row.c && index >= CALLS_KEEP_TURNS && (row.e ?? row.l ?? row.s) < now - CALLS_KEEP_MS) {
        delete row.c;
        changed.push(row.k);
      }
    });
  }
  return changed;
}

/**
 * One agent's tool calls across its kept turns that match `query` (in the tool's name, its one-line detail or its error), newest
 * first, each with its turn.
 */
export function searchCalls(rows, agent, query, labels = new Map(), agentRows) {
  const needle = String(query ?? "").trim().toLowerCase();
  // An empty box lists nothing, and reads nothing: the detail page draws every second.
  if (!needle) return [];
  const found = [];
  const source = agentRows ?? rows.values();
  for (const row of source) {
    if (row.a !== agent || !row.c) continue;
    for (const call of row.c) {
      const haystack = [labels.get(call.title) ?? "", call.title ?? "", call.detail ?? "", call.err ?? ""].join("\n").toLowerCase();
      if (haystack.includes(needle)) found.push({ call, turn: row });
    }
  }
  return found.sort((a, b) => b.call.s - a.call.s);
}

/** Newest `limit` retained tool calls for one agent, newest first, each paired with its turn. */
export function recentCalls(rows, agent, limit = 25, agentRows) {
  const cap = Math.max(0, Math.floor(limit));
  if (!cap) return [];
  const source = agentRows ?? rows.values();
  const found = [];
  for (const row of source) {
    if (row.a !== agent || !row.c) continue;
    for (const call of row.c) found.push({ call, turn: row });
  }
  return found.sort((a, b) => b.call.s - a.call.s).slice(0, cap);
}

/**
 * Resolves the underlying model label for an agent from all available sources:
 * 1. Live ACP session config (`stats.model`)
 * 2. Latest observed turn telemetry (`row.model` from `payload.dash.model`)
 * 3. Async resolved agent-type model (`resolved`, e.g. from `type.models(agent).current`)
 * 4. Configured model on the agent record (`info.config.model`)
 */
export function resolveAgentModel({ info, row, stats, resolved } = {}) {
  const pick = (v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 80) : undefined);
  return pick(stats?.model) ?? pick(row?.model) ?? pick(resolved) ?? pick(object(info?.config)?.model);
}

const HARNESS_LABELS = {
  "kvncrw.claude-subscription/claude-subscription": "Claude",
  "buzz.claude-code/claude-code": "Claude Code",
  "buzz.codex/codex": "Codex",
  "buzz.goose/goose": "Goose",
  "buzz.pi/pi": "Pi",
};

/** Clean display name for an agent's harness type key (e.g. `buzz.goose/goose` -> `Goose`). */
export function formatHarness(type) {
  if (typeof type !== "string" || !type.trim()) return "—";
  const key = type.trim();
  if (HARNESS_LABELS[key]) return HARNESS_LABELS[key];
  const tail = key.includes("/") ? key.split("/").at(-1) : key;
  return tail ? tail.replace(/[-_]+/g, " ").replace(/^\w/, (c) => c.toUpperCase()) : key;
}

/** Compact number formatting for KPI badges (`12.4k`, `1.2M`, `840`). */
export function formatCompactNumber(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1)}M`;
  if (abs >= 10_000) return `${(n / 1_000).toFixed(0)}k`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

/** Turn timestamp: time-only if same local day as `now`, otherwise short month/day + time. */
export function formatTurnTime(ms, now = Date.now()) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  const date = new Date(ms);
  if (dayKey(ms) === dayKey(now)) return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return date.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/**
 * Duration of a tool call. Ended calls use `e - s`; live calls on a running turn count up to `now`;
 * uncompleted calls on an already-ended turn show `"—"` instead of ticking forever.
 */
export function formatCallDuration(call, turn, live, now = Date.now()) {
  if (!call || finite(call.s) === undefined) return "—";
  if (call.e !== undefined) return formatDuration(Math.max(0, call.e - call.s));
  if (live && turn?.e === undefined) return formatDuration(Math.max(0, now - call.s));
  return "—";
}

/** Validates an avatar URL (https only, no credentials) and resolves it through Buzz's authenticated session media helper when present. */
export function safeAvatarUrl(raw) {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

export function resolveAvatarUrl(raw, session) {
  const safe = safeAvatarUrl(raw);
  if (!safe) return undefined;
  if (typeof session?.media === "function") {
    try {
      const resolved = session.media(safe, "small");
      if (typeof resolved === "string" && resolved) return resolved;
    } catch {
      // Fall back to initials if host media resolution fails.
    }
    return undefined;
  }
  return safe;
}

/** Merged busy time of spans `[start, end]`, so overlapping turns count once. */
function mergedMs(spans) {
  let total = 0;
  let current;
  for (const span of [...spans].sort((a, b) => a[0] - b[0])) {
    if (current && span[0] <= current[1]) current[1] = Math.max(current[1], span[1]);
    else {
      if (current) total += current[1] - current[0];
      current = [...span];
    }
  }
  return current ? total + current[1] - current[0] : total;
}

/** A turn's span: to its end, to now while Buzz says it is working, else to that turn's own last frame. */
function span(row, open, now) {
  return [row.s, Math.max(row.s, row.e ?? (open ? now : Math.min(now, row.l ?? row.s)))];
}

/** A row from disk and the same turn folded from frames held before the disk was read: one row with what each knows. */
export function mergeRows(saved, fresh) {
  const out = { ...saved, ...fresh };
  out.s = Math.min(saved.s, fresh.s);
  out.l = Math.max(saved.l ?? saved.s, fresh.l ?? fresh.s);
  if (saved.e !== undefined) {
    // The first end wins, and the saved row saw it first.
    for (const field of ["e", "r", "x", "err", "m", "ch", "n", "h", "w", "mo", "ti", "to", "tcr", "tcw", "po", "rt", "rl"]) if (saved[field] !== undefined) out[field] = saved[field];
  }
  for (const field of ["cid", "root"]) if (saved[field] !== undefined) out[field] = saved[field];
  if (saved.c || fresh.c) {
    // Calls by id: what the frames held since adds to what the disk had.
    const calls = new Map((saved.c ?? []).map((call) => [call.id, { ...call }]));
    for (const call of fresh.c ?? []) calls.set(call.id, { ...calls.get(call.id), ...call, s: Math.min(call.s, calls.get(call.id)?.s ?? call.s) });
    out.c = [...calls.values()].slice(0, MAX_CALLS_PER_TURN);
  }
  if (!out.sum && saved.sum) out.sum = saved.sum;
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out;
}

/** One agent's fleet row. `working` holds the `agent:turnId` keys Buzz says are in progress. */
export function fleetRow(rows, live, agent, { now = Date.now(), working = new Set(), mine: prefiltered } = {}) {
  const mine = prefiltered ?? [...rows.values()].filter((row) => row.a === agent);
  let last = live[agent]?.last ?? 0;
  const open = [];
  const ended = [];
  const today = dayKey(now);
  const todays = [];
  let hostSeen = live[agent]?.host;
  let modelSeen;
  for (const row of mine) {
    const activityAt = row.e ?? row.l ?? row.s;
    if (activityAt > last) last = activityAt;
    if (row.e !== undefined) ended.push(row);
    else if (working.has(row.k)) open.push(row);
    if (dayKey(row.s) === today) todays.push(row);
    if (row.h) {
      const hostAt = row.e ?? row.l ?? row.s;
      if (!hostSeen || hostAt > hostSeen.at) hostSeen = { host: row.h, at: hostAt };
    }
    if (row.mo) {
      const modelAt = row.e ?? row.l ?? row.s;
      if (!modelSeen || modelAt > modelSeen.at) modelSeen = { model: row.mo, at: modelAt };
    }
  }
  open.sort((a, b) => b.s - a.s);
  ended.sort((a, b) => b.e - a.e);
  const latest = ended[0];
  const current = open[0];
  const latestFailed = ended.find((row) => row.r === "fail");
  const seen = Math.max(last, live[agent]?.beat ?? 0);
  // Working, then down (a dead agent is down however its last turn ended), then failed, then idle. A heartbeat after a down spell
  // brings back "failed" if the last turn failed: only a new turn end changes the last result.
  const state = current ? "working" : !seen || now - seen > DOWN_AFTER_MS ? "down" : latest?.r === "fail" ? "failed" : "idle";
  const persistedError = latestFailed
    ? {
        text: latestFailed.err || (latestFailed.x ? latestFailed.x.replace(/_/g, " ") : "failed"),
        at: latestFailed.e,
        turnId: latestFailed.t,
        errorClass: latestFailed.x,
        turn: latestFailed,
      }
    : undefined;
  return {
    agent,
    state,
    since: current ? current.s : undefined,
    medium: current?.m ?? latest?.m,
    channel: current?.m ? current.ch : latest?.ch,
    host: hostSeen?.host,
    model: modelSeen?.model,
    result: latest?.r,
    resultAt: latest?.e,
    errorClass: latest?.r === "fail" ? latest.x : undefined,
    lastError: live[agent]?.error
      ? {
          ...live[agent].error,
          errorClass: latestFailed?.t === live[agent].error.turnId ? latestFailed.x : latest?.r === "fail" ? latest.x : undefined,
          turn: latestFailed?.t === live[agent].error.turnId ? latestFailed : undefined,
        }
      : persistedError,
    summary: latest?.sum,
    last: last || undefined,
    turns: todays.length,
    fails: todays.filter((row) => row.r === "fail").length,
    workingMs: mergedMs(todays.map((row) => span(row, working.has(row.k), now))),
  };
}

const STATE_ORDER = { failed: 0, working: 1, idle: 2, down: 3 };

/** Failed first, then working, idle, down; most recent first within each. */
export function sortFleet(list) {
  return [...list].sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || (b.last ?? 0) - (a.last ?? 0));
}

/** Turns per hour over the last 24 hours, by medium: 24 buckets, the oldest first. */
export function turnsPerHour(rows, now = Date.now()) {
  const end = Math.floor(now / 3600_000) * 3600_000 + 3600_000;
  const start = end - 24 * 3600_000;
  const buckets = Array.from({ length: 24 }, (_, i) => ({ at: start + i * 3600_000, dm: 0, channel: 0, job: 0, solo: 0 }));
  for (const row of rows.values()) {
    if (row.s < start || row.s >= end) continue;
    buckets[Math.floor((row.s - start) / 3600_000)][row.m ?? "channel"]++;
  }
  return buckets;
}

/** One agent's last 24 hours in 15-minute cells: busy milliseconds and whether a turn failed in each. */
export function activityStrip(rows, live, agent, { now = Date.now(), working = new Set(), mine: prefiltered } = {}) {
  const cell = 15 * 60_000;
  const end = Math.floor(now / cell) * cell + cell;
  const start = end - 96 * cell;
  const cells = Array.from({ length: 96 }, (_, i) => ({ at: start + i * cell, busy: 0, failed: false }));
  const source = prefiltered ?? rows.values();
  for (const row of source) {
    if (row.a !== agent) continue;
    const [s, e] = span(row, working.has(row.k), now);
    for (let i = Math.max(0, Math.floor((s - start) / cell)); i < 96 && cells[i].at < e; i++) {
      cells[i].busy += Math.max(0, Math.min(e, cells[i].at + cell) - Math.max(s, cells[i].at));
    }
    if (row.r === "fail" && row.e >= start && row.e < end) cells[Math.floor((row.e - start) / cell)].failed = true;
  }
  return cells;
}

/** An agent's turns, newest first. */
export function turnHistory(rows, agent, prefiltered) {
  const mine = prefiltered ? [...prefiltered] : [...rows.values()].filter((row) => row.a === agent);
  return mine.sort((a, b) => b.s - a.s);
}

/** The value at fraction `q` of sorted numbers, nearest rank. */
function quantile(sorted, q) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] : undefined;
}

/**
 * One agent's numbers over its turns that started at or after `since`: turns, fail rate, p50/p95 turn duration, tool calls per turn,
 * tool-call fail rate (over the calls kept on this computer), tokens in and out, gateway errors, retried model calls, and the longest
 * gap between one turn's end and the next one's start. Only what the frames said: a number no turn carried is undefined.
 */
export function agentMetrics(rows, agent, since, now = Date.now(), prefiltered) {
  const source = prefiltered ?? rows.values();
  const mine = [];
  for (const row of source) if (row.a === agent && row.s >= since && row.s <= now) mine.push(row);
  mine.sort((a, b) => a.s - b.s);
  const ended = mine.filter((row) => row.e !== undefined);
  const durations = ended.map((row) => Math.max(0, row.e - row.s)).sort((a, b) => a - b);
  const sum = (field) => (mine.some((row) => row[field] !== undefined) ? mine.reduce((n, row) => n + (row[field] ?? 0), 0) : undefined);
  const counted = mine.filter((row) => row.n !== undefined);
  const calls = mine.flatMap((row) => row.c ?? []).filter((call) => call.status === "completed" || call.status === "failed");
  let gap;
  // Nested turns cannot end an enclosing turn's activity span. Unknown ends establish no boundary.
  let latestEnd;
  for (let i = 0; i < mine.length; i++) {
    if (i > 0 && mine[i - 1].e !== undefined && latestEnd !== undefined && mine[i].s > latestEnd) gap = Math.max(gap ?? 0, mine[i].s - latestEnd);
    if (mine[i].e !== undefined) latestEnd = Math.max(latestEnd ?? mine[i].e, mine[i].e);
  }
  return {
    turns: mine.length,
    failRate: ended.length ? ended.filter((row) => row.r === "fail").length / ended.length : undefined,
    p50: quantile(durations, 0.5),
    p95: quantile(durations, 0.95),
    toolsPerTurn: counted.length ? counted.reduce((n, row) => n + row.n, 0) / counted.length : undefined,
    toolFailRate: calls.length ? calls.filter((call) => call.status === "failed").length / calls.length : undefined,
    tokIn: sum("ti"),
    tokOut: sum("to"),
    gatewayErrors: mine.filter((row) => row.x?.startsWith("gateway")).length,
    retries: sum("rt"),
    rateLimited: sum("rl"),
    longestGap: gap,
  };
}

const PLACES = { here: "this device", hosted: "cloud", elsewhere: "another device" };

/**
 * Where an agent runs, by name. Buzz tells a plugin where each agent runs (`place`: here, hosted, elsewhere) but not this computer's
 * name, so the name comes from the frames: a host named by an agent that runs here is this device. Without a host in any frame, the
 * place is all there is.
 */
export function hostLabel(host, place, localHosts = new Set()) {
  if (host) return localHosts.has(host) ? `this device · ${host}` : host;
  return PLACES[place] ?? "—";
}

/** The hosts named by agents that Buzz runs on this computer. */
export function localHosts(rows) {
  return new Set(rows.filter((row) => row.place === "here" && row.host).map((row) => row.host));
}

export const FILTERS_KEY = `${STORAGE_KEY}:fleet-filters`;

/** The fleet page's filter chips as last chosen, or none. */
export function loadFilters(storage) {
  try {
    const saved = object(JSON.parse(storage?.getItem(FILTERS_KEY) ?? "null"));
    return {
      host: text(saved?.host, 80),
      medium: MEDIA.includes(saved?.medium) ? saved.medium : undefined,
      failedOnly: saved?.failedOnly === true,
    };
  } catch {
    return { host: undefined, medium: undefined, failedOnly: false };
  }
}

export function saveFilters(storage, filters) {
  try {
    storage?.setItem(FILTERS_KEY, JSON.stringify({ host: filters.host, medium: filters.medium, failedOnly: filters.failedOnly === true }));
  } catch {
    // A blocked store only means the filters reset when Buzz restarts.
  }
}

export const mediumLabel = (row) => (row?.m === "channel" && row.ch ? `#${row.ch}` : row?.m === "solo" && row.ch ? `Solo · ${row.ch}` : MEDIUM_LABELS[row?.m] ?? "—");

/**
 * Where a turn's conversation is, as a place Buzz opens (`ctx.navigation.open`, OpenTarget kind "conversation"): the thread the turn
 * answered, beside its channel. Needs the turn's channel and thread root, and a ready relay for the viewer and the community.
 */
export function conversationTarget(row, connection) {
  if (!row?.cid || !/^[0-9a-f-]{1,64}$/.test(row.cid) || !HEX64.test(row.root ?? "")) return undefined;
  const viewer = connection?.status === "ready" ? connection.viewer : undefined;
  const origin = connection?.origin;
  if (typeof viewer !== "string" || !/^[0-9a-f]{64}$/i.test(viewer) || typeof origin !== "string" || !origin) return undefined;
  return { version: 1, kind: "conversation", scope: { viewer, communityOrigin: origin }, channelId: row.cid, messageId: row.root, threadRootId: row.root };
}

/**
 * The rows on disk. `idb` is window.indexedDB, or undefined (tests, a blocked store), in which case rows last until Buzz closes.
 * Writes are batched: `put` and `remove` queue, and one transaction a second writes them.
 */
export function createFleetDisk(idb, { name = `${PLUGIN_ID}.fleet`, schedule = (fn, ms) => setTimeout(fn, ms), cancel = (id) => clearTimeout(id) } = {}) {
  let opened;
  let closed = false;
  const diskKey = (scope, key) => `${encodeURIComponent(scope)}|${key}`;
  const open = () =>
    (opened ??= new Promise((resolve) => {
      if (!idb || closed) return resolve(undefined);
      try {
        const request = idb.open(name, 1);
        request.onupgradeneeded = () => {
          const store = request.result.createObjectStore("turns", { keyPath: "key" });
          store.createIndex("scope", "scope");
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(undefined);
      } catch {
        resolve(undefined);
      }
    }));
  let pending = new Map();
  let timer;
  const flush = async () => {
    if (timer !== undefined) {
      cancel(timer);
      timer = undefined;
    }
    const batch = pending;
    pending = new Map();
    const db = await open();
    if (!db || !batch.size) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction("turns", "readwrite");
        const supportsEvents = "oncomplete" in tx;
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        if (supportsEvents) {
          tx.oncomplete = done;
          tx.onerror = done;
          tx.onabort = done;
        }
        const store = tx.objectStore("turns");
        for (const [key, value] of batch) (value ? store.put(value) : store.delete(key));
        if (!supportsEvents) done();
      } catch {
        // A full or closed store only means these rows are not kept across a restart.
        resolve();
      }
    });
  };
  return {
    async load(scope) {
      const db = await open();
      if (!db) return [];
      return new Promise((resolve) => {
        try {
          const request = db.transaction("turns").objectStore("turns").index("scope").getAll(scope);
          request.onsuccess = () => resolve((request.result ?? []).map((value) => parseRow(value?.row)).filter(Boolean));
          request.onerror = () => resolve([]);
        } catch {
          resolve([]);
        }
      });
    },
    put(scope, row) {
      const key = diskKey(scope, row.k);
      pending.set(key, { key, scope, row: { ...row } });
      timer ??= schedule(flush, SAVE_DELAY_MS);
    },
    remove(scope, key) {
      pending.set(diskKey(scope, key), undefined);
      timer ??= schedule(flush, SAVE_DELAY_MS);
    },
    flush,
    async close() {
      await flush();
      closed = true;
      if (!opened) return;
      const db = await opened;
      try {
        db?.close?.();
      } catch {
        // Ignore already-closed handles.
      }
    },
  };
}

/** The fleet's store: turn rows (on disk), live details (memory), and what Buzz says is working. */
export function createFleetStore({ disk, now = () => Date.now() } = {}) {
  let scope = "";
  let rows = new Map();
  let byAgent = new Map();
  let live = dict();
  let working = new Set();
  let seen = new Set();
  let version = 0;
  let snapshot = Object.freeze({ version });
  let loading = 0;
  let loaded = false;
  let lastPrune = 0;
  const listeners = new Set();
  const publish = () => {
    version++;
    snapshot = Object.freeze({ version });
    for (const listener of [...listeners]) listener();
  };
  const indexRow = (row) => {
    let bucket = byAgent.get(row.a);
    if (!bucket) byAgent.set(row.a, (bucket = new Map()));
    bucket.set(row.k, row);
  };
  const unindexKey = (key) => {
    const sep = key.indexOf(":");
    if (sep <= 0) return;
    const agent = key.slice(0, sep);
    const bucket = byAgent.get(agent);
    if (!bucket) return;
    bucket.delete(key);
    if (!bucket.size) byAgent.delete(agent);
  };
  const agentList = (agent) => [...(byAgent.get(agent)?.values() ?? [])];
  const save = (row) => disk?.put(scope, row);
  const runPrune = (at) => {
    lastPrune = at;
    for (const key of pruneFleet(rows, at)) {
      unindexKey(key);
      disk?.remove(scope, key);
    }
    for (const key of pruneCalls(rows, at)) {
      const row = rows.get(key);
      if (row) {
        indexRow(row);
        save(row);
      }
    }
  };
  return {
    useScope(next) {
      if (next === scope) return;
      if (scope) void Promise.resolve(disk?.flush?.()).catch(() => {});
      scope = next;
      rows = new Map();
      byAgent = new Map();
      live = dict();
      seen = new Set();
      working = new Set();
      loaded = false;
      lastPrune = 0;
      const ticket = ++loading;
      publish();
      Promise.resolve(disk?.load(next) ?? []).then((saved) => {
        if (ticket !== loading) return;
        // A turn folded from frames held before the disk was read is merged with its saved row, and the merge written back.
        for (const row of saved) {
          const fresh = rows.get(row.k);
          if (!fresh) {
            rows.set(row.k, row);
            indexRow(row);
          } else {
            const merged = mergeRows(row, fresh);
            rows.set(row.k, merged);
            indexRow(merged);
            disk?.put(scope, merged);
          }
        }
        runPrune(now());
        loaded = true;
        publish();
      });
    },
    ingest(frames, inProgress = []) {
      let changed = false;
      const current = new Set();
      const touched = new Set();
      const at = now();
      for (const frame of frames) {
        if (!frame || typeof frame.id !== "string") continue;
        current.add(frame.id);
        if (seen.has(frame.id)) continue;
        for (const item of frameItems(frame.plaintext)) {
          // foldFleet says whether the turn's row changed; a heartbeat changes only the memory-only details, and has no row.
          if (!foldFleet(rows, live, frame.agent, item, at)) continue;
          changed = true;
          const after = rows.get(`${frame.agent}:${item.turnId}`);
          if (after) {
            indexRow(after);
            touched.add(after.k);
          }
        }
      }
      seen = current;
      const next = new Set(inProgress);
      const moved = next.size !== working.size || [...next].some((value) => !working.has(value));
      working = next;
      for (const key of touched) save(rows.get(key));
      if (touched.size && (rows.size > FLEET_MAX_ROWS || at - lastPrune >= PRUNE_INTERVAL_MS)) {
        runPrune(at);
      }
      if (changed || moved) publish();
      return touched.size > 0;
    },
    agents: () => [...byAgent.keys()],
    row: (agent, at = now()) => fleetRow(rows, live, agent, { now: at, working, mine: agentList(agent) }),
    histogram: (at = now()) => turnsPerHour(rows, at),
    strip: (agent, at = now()) => activityStrip(rows, live, agent, { now: at, working, mine: agentList(agent) }),
    history: (agent) => turnHistory(rows, agent, agentList(agent)),
    metrics: (agent, since, at = now()) => agentMetrics(rows, agent, since, at, agentList(agent)),
    rowsMap: () => rows,
    calls: (agent, turnId) => rows.get(`${agent}:${turnId}`)?.c ?? [],
    recentCalls: (agent, limit = 25) => recentCalls(rows, agent, limit, agentList(agent)),
    searchCalls: (agent, query) => searchCalls(rows, agent, query, TOOL_LABELS, agentList(agent)),
    lastError: (agent) => live[agent]?.error,
    isWorking: (key) => working.has(key),
    hasWorking: () => working.size > 0,
    size: () => rows.size,
    isLoaded: () => loaded,
    snapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    flush: () => disk?.flush(),
    close: () => disk?.close?.(),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The look. Colours and type come from the host's tokens, each with a fallback; every class is the plugin's own.

export const CSS = `
.megatech-agent-stats,.megatech-agent-stats *{box-sizing:border-box}
.megatech-agent-stats{display:flex;flex-direction:column;gap:16px;min-width:0;padding:16px;color:var(--text-standard,inherit)}
.megatech-agent-stats--page{height:100%;min-height:0;overflow:auto;padding:24px 28px 36px;max-width:1360px}
.megatech-agent-stats__head{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:8px 16px}
.megatech-agent-stats__headmain{display:flex;flex-direction:column;gap:4px;min-width:0}
.megatech-agent-stats__title{margin:0;font-size:1.25rem;font-weight:600;letter-spacing:-.01em}
.megatech-agent-stats__note,.megatech-agent-stats__status,.megatech-agent-stats__empty{margin:0;font-size:.8125rem;line-height:1.45;color:var(--text-subtle,var(--text-metadata,inherit))}
.megatech-agent-stats__status{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;border:1px solid var(--border-standard,color-mix(in srgb,currentColor 18%,transparent));font-size:.75rem;font-weight:500;width:fit-content}
.megatech-agent-stats__status[data-state="listening"]::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--green-9,#16a34a)}
.megatech-agent-stats__status[data-state="connecting"]::before,.megatech-agent-stats__status[data-state="disabled"]::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--amber-9,#d97706)}
.megatech-agent-stats__status[data-state="interrupted"],.megatech-agent-stats__status[data-state="unavailable"],.megatech-agent-stats__status[data-state="missing"]{color:var(--text-standard,inherit);border-radius:8px;border-left:3px solid var(--accent-9,currentColor);padding:8px 12px;width:auto}
.megatech-agent-stats__grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:0}
.megatech-agent-stats__item{display:flex;flex-direction:column;gap:3px;min-width:0;margin:0;padding:10px 12px;border:1px solid var(--border-subtle,color-mix(in srgb,currentColor 12%,transparent));border-radius:8px;background:var(--surface-panel,color-mix(in srgb,currentColor 3%,transparent))}
.megatech-agent-stats__task{margin:0}
.megatech-agent-stats__label{font-size:.75rem;color:var(--text-subtle,var(--text-metadata,inherit))}
.megatech-agent-stats__value{margin:0;font-size:1.0625rem;font-weight:600;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.megatech-agent-stats__value--text{font-size:.875rem;font-weight:500}
.megatech-agent-stats__sub{font-size:.75rem;color:var(--text-subtle,var(--text-metadata,inherit));font-variant-numeric:tabular-nums}
@media (prefers-reduced-motion:no-preference){.megatech-fleet__state[data-state="working"]::before{animation:megatech-agent-stats-pulse 1.6s ease-in-out infinite}}
@keyframes megatech-agent-stats-pulse{50%{opacity:.35}}
.megatech-fleet__card{display:flex;flex-direction:column;gap:12px;padding:14px 16px;border:1px solid var(--border-standard,color-mix(in srgb,currentColor 16%,transparent));border-radius:10px;background:var(--surface-panel,color-mix(in srgb,currentColor 2.5%,transparent));min-width:0}
.megatech-fleet__charthead{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 12px}
.megatech-fleet__charttitle{font-size:.8125rem;font-weight:600;display:inline-flex;align-items:center;gap:8px}
.megatech-fleet__chart{margin:0;display:flex;flex-direction:column;gap:6px}
.megatech-fleet__chartbody{display:flex;align-items:stretch;gap:6px}
.megatech-fleet__yaxis{display:flex;flex-direction:column;justify-content:space-between;font-size:.6875rem;color:var(--text-subtle,var(--text-metadata,inherit));font-variant-numeric:tabular-nums;text-align:right;min-width:2em;padding:2px 0}
.megatech-fleet__xaxis{display:flex;justify-content:space-between;font-size:.6875rem;color:var(--text-subtle,var(--text-metadata,inherit));padding-left:2.4em;font-variant-numeric:tabular-nums}
.megatech-fleet__legend{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:.75rem;color:var(--text-subtle,var(--text-metadata,inherit))}
.megatech-fleet__key{display:inline-flex;align-items:center;gap:5px}.megatech-fleet__key i{display:inline-block;width:9px;height:9px;border-radius:2px}
.megatech-fleet__toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px}
.megatech-fleet__chips{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.megatech-fleet__sep{width:1px;height:16px;background:var(--border-standard,color-mix(in srgb,currentColor 20%,transparent));margin:0 2px}
.megatech-fleet__chip{font:inherit;font-size:.75rem;padding:4px 10px;border-radius:999px;border:1px solid var(--border-standard,color-mix(in srgb,currentColor 22%,transparent));background:transparent;color:inherit;cursor:pointer;line-height:1.25}
.megatech-fleet__chip:hover{border-color:var(--accent-9,currentColor)}
.megatech-fleet__chip[aria-pressed="true"]{background:var(--accent-9,currentColor);color:var(--accent-contrast,#fff);border-color:transparent}
.megatech-fleet__tablewrap{width:100%;overflow-x:auto;border:1px solid var(--border-standard,color-mix(in srgb,currentColor 16%,transparent));border-radius:10px;background:var(--surface-panel,transparent)}
.megatech-fleet__table{width:100%;border-collapse:collapse;font-size:.8125rem}
.megatech-fleet__table th{text-align:left;font-weight:500;font-size:.75rem;color:var(--text-subtle,var(--text-metadata,inherit));padding:9px 10px;border-bottom:1px solid var(--border-standard,color-mix(in srgb,currentColor 16%,transparent));white-space:nowrap}
.megatech-fleet__table td{padding:10px;vertical-align:top;border-bottom:1px solid var(--border-subtle,color-mix(in srgb,currentColor 10%,transparent))}
.megatech-fleet__table tbody tr:last-child td{border-bottom:0}
.megatech-fleet__table tbody tr[data-agent]:hover{background:color-mix(in srgb,currentColor 4%,transparent)}
.megatech-fleet__who{display:flex;align-items:center;gap:10px;min-width:0}
.megatech-fleet__ident{display:flex;flex-direction:column;gap:2px;min-width:0}
.megatech-fleet__nameline{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.megatech-fleet__namebtn{font:inherit;font-weight:600;background:none;border:0;padding:0;color:inherit;cursor:pointer;text-align:left}
.megatech-fleet__namebtn:hover{text-decoration:underline}
.megatech-fleet__name{font-weight:600}
.megatech-fleet__model{display:inline-flex;align-items:center;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:.7rem;line-height:1.25;padding:2px 6px;border-radius:5px;border:1px solid var(--border-standard,color-mix(in srgb,currentColor 18%,transparent));background:color-mix(in srgb,currentColor 5%,transparent);color:var(--text-standard,inherit);max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.megatech-fleet__pill{display:inline-flex;align-items:center;font-size:.72rem;line-height:1.25;padding:2px 7px;border-radius:999px;border:1px solid var(--border-subtle,color-mix(in srgb,currentColor 16%,transparent));color:var(--text-subtle,var(--text-metadata,inherit));white-space:nowrap}
.megatech-fleet__avatar{width:28px;height:28px;border-radius:50%;flex:none;object-fit:cover}
.megatech-fleet__avatar--lg{width:38px;height:38px;font-size:.95rem}
.megatech-fleet__avatar--blank{display:inline-flex;align-items:center;justify-content:center;font-size:.75rem;font-weight:600;background:color-mix(in srgb,var(--accent-9,currentColor) 16%,transparent);color:var(--text-standard,inherit);border:1px solid color-mix(in srgb,var(--accent-9,currentColor) 28%,transparent)}
.megatech-fleet__muted{color:var(--text-subtle,var(--text-metadata,inherit));font-size:.75rem;line-height:1.35}
.megatech-fleet__statecol{display:flex;flex-direction:column;gap:3px;min-width:0}
.megatech-fleet__state{display:inline-flex;align-items:center;width:fit-content;font-size:.75rem;font-weight:600;padding:2px 8px;border-radius:999px;white-space:nowrap;border:1px solid transparent}
.megatech-fleet__state[data-state="working"]{color:var(--text-standard,inherit);background:color-mix(in srgb,var(--accent-9,currentColor) 14%,transparent);border-color:color-mix(in srgb,var(--accent-9,currentColor) 32%,transparent)}
.megatech-fleet__state[data-state="working"]::before{content:"";display:inline-block;width:7px;height:7px;margin-right:6px;border-radius:50%;background:var(--accent-9,currentColor)}
.megatech-fleet__state[data-state="failed"]{color:var(--danger-11,#dc2626);background:color-mix(in srgb,var(--danger-9,#dc2626) 12%,transparent);border-color:color-mix(in srgb,var(--danger-9,#dc2626) 30%,transparent)}
.megatech-fleet__state[data-state="idle"]{color:var(--text-subtle,var(--text-metadata,inherit));background:color-mix(in srgb,currentColor 6%,transparent)}
.megatech-fleet__state[data-state="down"]{color:var(--text-subtle,var(--text-metadata,inherit));border-color:var(--border-standard,color-mix(in srgb,currentColor 22%,transparent))}
.megatech-fleet__doing{font-size:.75rem;color:var(--text-standard,inherit);max-width:18em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.megatech-fleet__result[data-result="fail"],[data-result="fail"]>span[data-result="fail"],span[data-status="failed"]{color:var(--danger-11,#dc2626);font-weight:600}
.megatech-fleet__summary{max-width:22em;overflow-wrap:anywhere}
.megatech-fleet__today{white-space:nowrap;font-variant-numeric:tabular-nums}
.megatech-fleet__todaymain{font-weight:500}
.megatech-fleet__btn{font:inherit;font-size:.75rem;font-weight:500;padding:4px 10px;border-radius:6px;border:1px solid var(--border-standard,color-mix(in srgb,currentColor 22%,transparent));background:transparent;color:inherit;cursor:pointer;white-space:nowrap}
.megatech-fleet__btn:hover{border-color:var(--accent-9,currentColor)}
.megatech-fleet__link{font:inherit;font-size:.8125rem;background:none;border:0;padding:0;color:var(--accent-11,var(--accent-9,inherit));cursor:pointer;text-decoration:underline;text-underline-offset:2px}
.megatech-fleet__strip{display:grid;grid-template-columns:repeat(96,minmax(0,1fr));gap:1px;margin-top:6px;height:10px;min-width:160px}
.megatech-fleet__strip--lg{height:14px;margin-top:0;min-width:0}
.megatech-fleet__stripaxis{display:flex;justify-content:space-between;font-size:.6875rem;color:var(--text-subtle,var(--text-metadata,inherit));margin-top:4px}
.megatech-fleet__cell{background:color-mix(in srgb,currentColor 8%,transparent);border-radius:1px}
.megatech-fleet__cell[data-busy="true"]{background:var(--accent-9,currentColor)}
.megatech-fleet__cell[data-failed="true"]{box-shadow:inset 0 -3px 0 var(--danger-9,#dc2626)}
.megatech-fleet__strip[data-down="true"] .megatech-fleet__cell{background:color-mix(in srgb,currentColor 18%,transparent)}
.megatech-fleet__detail{display:flex;flex-direction:column;gap:14px;min-width:0}
.megatech-fleet__detailtop{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px}
.megatech-fleet__meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.megatech-fleet__banner{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:10px;border:1px solid var(--border-standard,color-mix(in srgb,currentColor 18%,transparent));background:var(--surface-panel,transparent)}
.megatech-fleet__banner--live{border-left:3px solid var(--accent-9,currentColor)}
.megatech-fleet__banner--error{border-left:3px solid var(--danger-9,#dc2626);background:color-mix(in srgb,var(--danger-9,#dc2626) 5%,transparent)}
.megatech-fleet__bannerhead{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 12px}
.megatech-fleet__h2{margin:0;font-size:.9375rem;font-weight:600}
.megatech-fleet__banner--error .megatech-fleet__h2{color:var(--danger-11,#dc2626)}
.megatech-fleet__banner pre{margin:0;padding:8px 10px;border-radius:6px;background:color-mix(in srgb,currentColor 6%,transparent);white-space:pre-wrap;overflow-wrap:anywhere;font-size:.75rem;line-height:1.45;max-height:14em;overflow:auto}
.megatech-fleet__tabs{display:flex;flex-wrap:wrap;gap:6px;border-bottom:1px solid var(--border-standard,color-mix(in srgb,currentColor 16%,transparent));padding-bottom:8px}
.megatech-fleet__tab{font:inherit;font-size:.8125rem;font-weight:500;padding:5px 11px;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--text-subtle,var(--text-metadata,inherit));cursor:pointer;display:inline-flex;align-items:center;gap:6px}
.megatech-fleet__tab:hover{color:var(--text-standard,inherit);background:color-mix(in srgb,currentColor 5%,transparent)}
.megatech-fleet__tab[aria-selected="true"]{color:var(--text-standard,inherit);background:color-mix(in srgb,currentColor 8%,transparent);border-color:var(--border-standard,color-mix(in srgb,currentColor 20%,transparent))}
.megatech-fleet__tabcount{font-size:.7rem;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,currentColor 10%,transparent);font-variant-numeric:tabular-nums}
.megatech-fleet__tabcount--fail{color:var(--danger-11,#dc2626);background:color-mix(in srgb,var(--danger-9,#dc2626) 14%,transparent)}
.megatech-fleet__turns,.megatech-fleet__calls{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:0}
.megatech-fleet__turn{border-bottom:1px solid var(--border-subtle,color-mix(in srgb,currentColor 10%,transparent))}
.megatech-fleet__turn:last-child{border-bottom:0}
.megatech-fleet__turnhead{font-size:.8125rem;width:100%;display:grid;grid-template-columns:minmax(9.5em,auto) minmax(6em,11em) minmax(6.5em,8.5em) minmax(7em,11em) minmax(0,1fr) auto;gap:10px;align-items:center;padding:8px 4px}
.megatech-fleet__turnhead>*{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.megatech-fleet__turntime{font:inherit;font-weight:500;text-align:left;background:none;border:0;padding:0;color:inherit;cursor:pointer;text-decoration:underline dotted;text-underline-offset:2px;font-variant-numeric:tabular-nums}
.megatech-fleet__search{display:flex;flex-direction:column;gap:10px}
.megatech-fleet__searchbox{font:inherit;font-size:.8125rem;width:100%;max-width:34em;padding:7px 10px;border-radius:7px;border:1px solid var(--border-standard,color-mix(in srgb,currentColor 24%,transparent));background:transparent;color:inherit;box-sizing:border-box}
.megatech-fleet__turnbody{margin:0 0 10px;padding:10px 12px;border-radius:8px;border:1px solid var(--border-subtle,color-mix(in srgb,currentColor 12%,transparent));background:color-mix(in srgb,currentColor 3%,transparent);display:flex;flex-direction:column;gap:10px}
.megatech-fleet__turnactions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.megatech-fleet__calls li{display:grid;grid-template-columns:minmax(8em,12em) minmax(0,1fr) minmax(3.5em,5.5em) minmax(2.5em,3.5em);gap:8px;align-items:baseline;font-size:.8125rem;padding:5px 2px;border-bottom:1px solid var(--border-subtle,color-mix(in srgb,currentColor 8%,transparent))}
.megatech-fleet__calls li:last-child{border-bottom:0}
.megatech-fleet__calls li>*{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.megatech-fleet__hits li{grid-template-columns:minmax(8.5em,auto) minmax(7em,11em) minmax(0,1fr) minmax(3.5em,5.5em) minmax(2.5em,3.5em)}
.megatech-fleet__callname{font-weight:500}
.megatech-fleet__facts{display:grid;grid-template-columns:repeat(auto-fill,minmax(10.5em,1fr));gap:8px 14px;margin:0;font-size:.8125rem}
.megatech-fleet__facts dt{font-size:.72rem;color:var(--text-subtle,var(--text-metadata,inherit))}
.megatech-fleet__facts dd{margin:2px 0 0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.megatech-fleet__turnerror{margin:0;padding:8px 10px;border-radius:6px;background:color-mix(in srgb,var(--danger-9,#dc2626) 8%,transparent);white-space:pre-wrap;overflow-wrap:anywhere;font-size:.75rem;line-height:1.45;max-height:12em;overflow:auto;color:var(--danger-11,#dc2626)}
.megatech-fleet__metrics{max-width:42em}.megatech-fleet__metrics th[scope="row"]{font-weight:400;color:var(--text-subtle,var(--text-metadata,inherit))}
@media (max-width:720px){
  .megatech-agent-stats--page{padding:16px}
  .megatech-fleet__turnhead{grid-template-columns:minmax(6em,auto) minmax(0,1fr) auto;gap:4px 8px}
  .megatech-fleet__turnhead .megatech-fleet__turnmed,.megatech-fleet__turnhead .megatech-fleet__turndur,.megatech-fleet__turnhead .megatech-fleet__summary{display:none}
  .megatech-fleet__calls li,.megatech-fleet__hits li{grid-template-columns:minmax(0,1fr) auto auto}
  .megatech-fleet__calls li .megatech-fleet__muted{display:none}
}
`;

const STATUS_TEXT = {
  listening: "Listening to your agents.",
  connecting: "Connecting to your agents' telemetry…",
  disabled: "Waiting to listen to your agents.",
  interrupted: "The connection to your agents' telemetry was interrupted. Counts may miss what happened meanwhile.",
  unavailable: "Buzz is not offering agent telemetry for this community right now, so there is nothing to show.",
  missing: "This version of Buzz does not share agent telemetry with plugins, so there is nothing to show.",
};
const NOTE = "Counted while Buzz is open, from today's activity of your own agents. Kept on this computer, never sent anywhere.";
const FLEET_NOTE = "Live state, underlying models, and 14-day turn history for your agents. Stored locally on this computer, never sent anywhere.";

export function apply(ctx) {
  const React = ctx.react;
  const h = React.createElement;
  const store = createStatsStore({ storage: safeStorage() });
  const fleet = createFleetStore({ disk: createFleetDisk(safeIndexedDB()) });
  const useStore = () => React.useSyncExternalStore(store.subscribe, store.snapshot);

  ctx.effect(() => {
    // [DOM] No style service in API v1: one <style> element, removed when the plugin's scope ends.
    const style = document.createElement("style");
    style.dataset.megatechAgentStats = "";
    style.textContent = CSS;
    document.head.append(style);
    return () => style.remove();
  });

  // The link to Buzz's telemetry: take the lease for each ready session, fold in what it holds, and let go when the session changes.
  ctx.effect(() => {
    let session;
    let release;
    let stopActivity;
    const unbind = () => {
      stopActivity?.();
      release?.();
      stopActivity = release = undefined;
    };
    const bind = () => {
      const connection = ctx.relay.snapshot();
      const next = connection.status === "ready" ? connection.session : undefined;
      if (next === session) return;
      unbind();
      session = next;
      if (!next) {
        store.setStatus("connecting");
        return;
      }
      store.useScope(String(connection.scope ?? connection.origin ?? ""));
      fleet.useScope(String(connection.scope ?? connection.origin ?? ""));
      const activity = next.agentActivity;
      if (!activity || typeof activity.activate !== "function" || typeof activity.snapshot !== "function" || typeof activity.subscribe !== "function") {
        store.setStatus("missing");
        return;
      }
      release = activity.activate();
      const pull = () => {
        const held = activity.snapshot();
        const inProgress = (held.turns ?? []).filter((turn) => turn.state === "working").map((turn) => `${turn.agent}:${turn.turnId}`);
        store.ingest(held.records ?? [], inProgress);
        fleet.ingest(held.records ?? [], inProgress);
        store.setStatus(typeof held.status === "string" ? held.status : "connecting");
      };
      stopActivity = activity.subscribe(pull);
      pull();
    };
    const stop = ctx.relay.subscribe(bind);
    bind();
    return () => {
      stop();
      unbind();
      store.flush();
      void Promise.resolve(fleet.close?.() ?? fleet.flush()).catch(() => {});
    };
  });

  const useNow = (fast) => {
    const [now, setNow] = React.useState(() => Date.now());
    React.useEffect(() => {
      const timer = setInterval(() => setNow(Date.now()), fast ? 1000 : 15000);
      return () => clearInterval(timer);
    }, [fast]);
    return now;
  };
  const useFleet = () => React.useSyncExternalStore(fleet.subscribe, fleet.snapshot);
  const useAgentInfo = () => {
    const snap = React.useSyncExternalStore(ctx.agents.subscribe, ctx.agents.snapshot);
    return React.useMemo(() => new Map([...(snap?.running ?? []), ...(snap?.agents ?? [])].map((agent) => [agent.pubkey, agent])), [snap]);
  };
  const useAgentModels = (info) => {
    const [resolved, setResolved] = React.useState(() => new Map());
    const lastSig = React.useRef("");
    const sig = [...info.values()]
      .filter((agent) => agent?.place === "here" && typeof agent.type === "string")
      .map((agent) => {
        const cfg = object(agent.config);
        return `${agent.pubkey}|${agent.type}|${cfg?.provider ?? ""}|${cfg?.model ?? ""}`;
      })
      .sort()
      .join("\n");
    React.useEffect(() => {
      if (!sig || sig === lastSig.current || typeof ctx.agents.types !== "function") return;
      lastSig.current = sig;
      let alive = true;
      const types = ctx.agents.types() ?? [];
      const byKey = new Map(types.map((t) => [t.key, t]));
      const tasks = [...info.values()]
        .filter((agent) => agent?.place === "here" && typeof agent.type === "string")
        .map(async (agent) => {
          const type = byKey.get(agent.type);
          if (typeof type?.models !== "function") return undefined;
          try {
            const found = await type.models(agent);
            const current = typeof found?.current === "string" && found.current.trim() ? found.current.trim() : undefined;
            if (!current) return undefined;
            const match = Array.isArray(found?.models) ? found.models.find((m) => m?.id === current) : undefined;
            const label = typeof match?.label === "string" && match.label.trim() ? match.label.trim() : current;
            return [agent.pubkey, label.slice(0, 80)];
          } catch {
            return undefined;
          }
        });
      void Promise.all(tasks).then((pairs) => {
        if (!alive) return;
        const next = new Map();
        for (const pair of pairs) if (pair) next.set(pair[0], pair[1]);
        if (next.size) setResolved(next);
      });
      return () => {
        alive = false;
      };
    }, [sig]);
    return resolved;
  };

  const item = (label, value, sub) =>
    h(
      "div",
      { className: "megatech-agent-stats__item", key: label },
      h("dt", { className: "megatech-agent-stats__label" }, label),
      h("dd", { className: `megatech-agent-stats__value${typeof value === "string" && value.length > 12 ? " megatech-agent-stats__value--text" : ""}` }, value),
      sub ? h("span", { className: "megatech-agent-stats__sub" }, sub) : null,
    );

  /** The numbers of one agent, as a list of terms (used in the profile Stats tab). */
  function Numbers({ stats, model, now }) {
    const task = formatTask(stats.task);
    const shownModel = model ?? stats.model;
    return h(
      React.Fragment,
      null,
      h(
        "dl",
        { className: "megatech-agent-stats__grid" },
        item("Turns today", String(stats.turns)),
        item("Time working", formatDuration(stats.workingMs)),
        item("Commands run", String(stats.commands)),
        item("Last active", stats.lastActive ? formatAgo(stats.lastActive, now) : "never"),
        shownModel ? item("Model", shownModel) : null,
        stats.context ? item("Context window used", formatContext(stats.context)) : null,
      ),
      stats.working ? h("dl", { className: "megatech-agent-stats__task" }, item("Doing now", task ?? "Working")) : null,
    );
  }

  const StatusLine = ({ status }) => h("p", { className: "megatech-agent-stats__status", "data-state": status }, STATUS_TEXT[status] ?? STATUS_TEXT.connecting);

  /** The tab in an agent's profile. */
  function AgentStatsTab({ agent }) {
    const { status } = useStore();
    useFleet();
    const info = useAgentInfo();
    const resolvedModels = useAgentModels(info);
    const stats = store.statsFor(agent.pubkey);
    const now = useNow(Boolean(stats?.working));
    const shown = store.statsFor(agent.pubkey, now);
    const fRow = fleet.row(agent.pubkey, now);
    const model = resolveAgentModel({ info: info.get(agent.pubkey) ?? agent, row: fRow, stats: shown, resolved: resolvedModels.get(agent.pubkey) });
    return h(
      "div",
      { className: "megatech-agent-stats", "data-agent-stats": "tab" },
      shown
        ? h(Numbers, { stats: shown, model, now })
        : h("p", { className: "megatech-agent-stats__empty" }, "Nothing seen from this agent yet. Its numbers appear here while Buzz is open and it works."),
      h(StatusLine, { status }),
      h("p", { className: "megatech-agent-stats__note" }, NOTE),
    );
  }

  // Profile tab for agents Buzz runs or hosts; an older Buzz has no `registerTab`.
  if (typeof ctx.agents.registerTab === "function") ctx.agents.registerTab({ id: "stats", title: "Stats", component: AgentStatsTab });

  // ---------------------------------------------------------------------------------------------------------------------------------
  // The consolidated Agent fleet page: fleet overview (with model, doing now, context, commands, 24h histogram) + agent breakouts.

  const STATE_LABEL = { working: "Working", failed: "Failed", idle: "Idle", down: "Down" };
  const MEDIUM_COLOR = { dm: "var(--accent-9,#3b82f6)", channel: "var(--green-9,#16a34a)", job: "var(--amber-9,#d97706)", solo: "var(--purple-9,#8b5cf6)" };
  const name = (info, agent) => info.get(agent)?.name ?? `Agent ${agent.slice(0, 8)}`;
  const hostOf = (info, row, local) => hostLabel(row.host, info.get(row.agent)?.place, local);

  function Avatar({ info, agent, large = false }) {
    const [failedSrc, setFailedSrc] = React.useState(undefined);
    const session = ctx.relay.snapshot()?.session;
    const src = resolveAvatarUrl(info.get(agent)?.picture, session);
    const cls = large ? "megatech-fleet__avatar megatech-fleet__avatar--lg" : "megatech-fleet__avatar";
    const size = large ? 38 : 28;
    if (src && failedSrc !== src) {
      return h("img", {
        className: cls,
        src,
        alt: "",
        width: size,
        height: size,
        referrerPolicy: "no-referrer",
        onError: () => setFailedSrc(src),
      });
    }
    return h("span", { className: `${cls} megatech-fleet__avatar--blank`, "aria-hidden": "true" }, name(info, agent).slice(0, 1).toUpperCase());
  }

  function StateBadge({ row, now }) {
    const label = row.state === "working" && row.since ? `Working · ${formatDuration(now - row.since)}` : STATE_LABEL[row.state];
    return h("span", { className: "megatech-fleet__state", "data-state": row.state, title: row.state === "down" ? "No telemetry or heartbeat for 25 minutes" : undefined }, label);
  }

  function Result({ row, now }) {
    if (!row.result) return h("span", { className: "megatech-fleet__muted" }, "—");
    const word = row.result === "fail" ? `Fail${row.errorClass ? ` · ${row.errorClass.replace(/_/g, " ")}` : ""}` : "Success";
    const age = finite(row.resultAt) !== undefined ? `, ${formatAgo(row.resultAt, now)}` : "";
    return h("span", { className: "megatech-fleet__result", "data-result": row.result }, `${word}${age}`);
  }

  function OpenConversationButton({ turn }) {
    const target = conversationTarget(turn, ctx.relay.snapshot());
    if (!target) return null;
    return h(
      "button",
      {
        type: "button",
        className: "megatech-fleet__btn",
        // The host opens the thread beside its channel; a plugin page never navigates the window itself.
        onClick: () => void Promise.resolve(ctx.navigation?.open?.(target, { focus: "preserve" })).catch(() => {}),
      },
      "Open conversation",
    );
  }

  /** Turns per hour, the last 24 hours, stacked by medium, with Y-max and X-axis time labels. */
  function Histogram({ buckets }) {
    const totals = buckets.map((b) => MEDIA.reduce((sum, m) => sum + b[m], 0));
    const total24h = totals.reduce((a, b) => a + b, 0);
    const max = Math.max(1, ...totals);
    const width = 24 * 14;
    const height = 68;
    const bars = buckets.flatMap((bucket, i) => {
      let y = height;
      return MEDIA.filter((m) => bucket[m]).map((m) => {
        const hgt = (bucket[m] / max) * (height - 6);
        y -= hgt;
        const hr = new Date(bucket.at).toLocaleTimeString([], { hour: "numeric" });
        return h("rect", { key: `${i}-${m}`, x: i * 14 + 2, y, width: 10, rx: 1.5, height: hgt, fill: MEDIUM_COLOR[m] }, h("title", null, `${hr} · ${MEDIUM_LABELS[m]}: ${bucket[m]}`));
      });
    });
    const tickAt = (idx) => (buckets[idx] ? new Date(buckets[idx].at).toLocaleTimeString([], { hour: "numeric" }) : "");
    return h(
      "section",
      { className: "megatech-fleet__card" },
      h(
        "div",
        { className: "megatech-fleet__charthead" },
        h(
          "div",
          { className: "megatech-fleet__charttitle" },
          "Turns per hour, last 24 h",
          h("span", { className: "megatech-fleet__pill" }, `${total24h} total`),
        ),
        h(
          "div",
          { className: "megatech-fleet__legend" },
          MEDIA.map((m) => h("span", { key: m, className: "megatech-fleet__key" }, h("i", { style: { background: MEDIUM_COLOR[m] } }), MEDIUM_LABELS[m])),
        ),
      ),
      h(
        "figure",
        { className: "megatech-fleet__chart" },
        h(
          "div",
          { className: "megatech-fleet__chartbody" },
          h("div", { className: "megatech-fleet__yaxis", "aria-hidden": "true" }, h("span", null, total24h ? String(max) : "0"), h("span", null, "0")),
          h(
            "svg",
            { viewBox: `0 0 ${width} ${height}`, width: "100%", height, preserveAspectRatio: "none", role: "img", "aria-label": "Turns per hour, last 24 hours" },
            h("line", { x1: 0, y1: height - 0.5, x2: width, y2: height - 0.5, stroke: "currentColor", strokeOpacity: 0.14, strokeWidth: 1 }),
            bars,
          ),
        ),
        h(
          "div",
          { className: "megatech-fleet__xaxis", "aria-hidden": "true" },
          h("span", null, tickAt(0)),
          h("span", null, tickAt(6)),
          h("span", null, tickAt(12)),
          h("span", null, tickAt(18)),
          h("span", null, "Now"),
        ),
      ),
    );
  }

  /** One agent's day in 15-minute cells: shade = time working, a red mark = a failed turn, grey = an agent that is down. */
  function Strip({ cells, down, large = false }) {
    const cell = 15 * 60_000;
    return h(
      "div",
      null,
      h(
        "div",
        { className: large ? "megatech-fleet__strip megatech-fleet__strip--lg" : "megatech-fleet__strip", "data-down": String(down), role: "img", "aria-label": "Activity, last 24 hours" },
        cells.map((c) =>
          h("span", {
            key: c.at,
            className: "megatech-fleet__cell",
            "data-failed": String(c.failed),
            style: { opacity: c.busy ? 0.25 + 0.75 * Math.min(1, c.busy / cell) : undefined },
            "data-busy": String(c.busy > 0),
            title: `${new Date(c.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}: ${Math.round(c.busy / 60_000)} min${c.failed ? ", failed turn" : ""}`,
          }),
        ),
      ),
      large
        ? h(
            "div",
            { className: "megatech-fleet__stripaxis", "aria-hidden": "true" },
            h("span", null, "24h ago"),
            h("span", null, "12h ago"),
            h("span", null, "Now"),
          )
        : null,
    );
  }

  function Chip({ on, label, onClick }) {
    return h("button", { type: "button", className: "megatech-fleet__chip", "aria-pressed": String(on), onClick }, label);
  }

  function FleetTable({ list, info, resolvedModels, local, now, open }) {
    return h(
      "div",
      { className: "megatech-fleet__tablewrap" },
      h(
        "table",
        { className: "megatech-fleet__table" },
        h("thead", null, h("tr", null, ["Agent", "State", "Medium", "Last result", "Summary", "Today", ""].map((label) => h("th", { key: label || "details", scope: "col" }, label)))),
        h(
          "tbody",
          null,
          list.map((row) => {
            const stats = store.statsFor(row.agent, now);
            const agentInfo = info.get(row.agent);
            const model = resolveAgentModel({ info: agentInfo, row, stats, resolved: resolvedModels.get(row.agent) });
            const harness = agentInfo?.type ? formatHarness(agentInfo.type) : undefined;
            const host = hostOf(info, row, local);
            const task = stats?.working ? formatTask(stats.task) : undefined;
            const ctxText = formatContext(stats?.context);
            const turnsToday = Math.max(row.turns, stats?.turns ?? 0);
            const workMsToday = Math.max(row.workingMs, stats?.workingMs ?? 0);
            const cmdsToday = stats?.commands ?? 0;
            return h(
              "tr",
              { key: row.agent, "data-agent": row.agent, "data-state": row.state },
              h(
                "td",
                null,
                h(
                  "div",
                  { className: "megatech-fleet__who" },
                  h(Avatar, { info, agent: row.agent }),
                  h(
                    "div",
                    { className: "megatech-fleet__ident" },
                    h(
                      "div",
                      { className: "megatech-fleet__nameline" },
                      h("button", { type: "button", className: "megatech-fleet__namebtn", onClick: () => open(row.agent) }, name(info, row.agent)),
                      model ? h("span", { className: "megatech-fleet__model", title: model }, model) : null,
                    ),
                    h("div", { className: "megatech-fleet__muted" }, [host, harness].filter((v) => v && v !== "—").join(" · ") || "—"),
                  ),
                ),
                h(Strip, { cells: fleet.strip(row.agent, now), down: row.state === "down" }),
              ),
              h(
                "td",
                null,
                h(
                  "div",
                  { className: "megatech-fleet__statecol" },
                  h(StateBadge, { row, now }),
                  task ? h("span", { className: "megatech-fleet__doing", title: task }, task) : null,
                  ctxText ? h("span", { className: "megatech-fleet__muted" }, `Ctx ${ctxText}`) : null,
                ),
              ),
              h("td", null, row.medium ? mediumLabel({ m: row.medium, ch: row.channel }) : "—"),
              h("td", null, h(Result, { row, now })),
              h("td", { className: "megatech-fleet__summary" }, row.summary ?? ""),
              h(
                "td",
                { className: "megatech-fleet__today" },
                h("div", { className: "megatech-fleet__todaymain" }, `${turnsToday} ${turnsToday === 1 ? "turn" : "turns"} · ${formatDuration(workMsToday)}`),
                h("div", { className: "megatech-fleet__muted" }, `${cmdsToday} cmds · ${row.fails} failed`),
              ),
              h("td", null, h("button", { type: "button", className: "megatech-fleet__btn", onClick: () => open(row.agent) }, "Details")),
            );
          }),
        ),
      ),
    );
  }

  function TurnLine({ turn, now, expanded, toggle, focusSeq, liveTurn }) {
    const calls = fleet.calls(turn.a, turn.t);
    const ref = React.useRef(null);
    React.useEffect(() => {
      if (focusSeq) ref.current?.scrollIntoView?.({ block: "nearest" });
    }, [focusSeq]);
    const live = turn.e === undefined && fleet.isWorking(turn.k);
    const duration = turn.e !== undefined ? formatDuration(Math.max(0, turn.e - turn.s)) : live ? `${formatDuration(now - turn.s)} · live` : "no end seen";
    const count = Math.max(turn.n ?? 0, calls.length);
    return h(
      "li",
      { className: "megatech-fleet__turn", "data-result": turn.r ?? "open", "data-turn": turn.k, ref },
      h(
        "div",
        { className: "megatech-fleet__turnhead" },
        h("button", { type: "button", className: "megatech-fleet__turntime", "aria-expanded": String(expanded), onClick: toggle }, formatTurnTime(turn.s, now)),
        h("span", { className: "megatech-fleet__turnmed", title: mediumLabel(turn) }, mediumLabel(turn)),
        h("span", { className: "megatech-fleet__turndur" }, duration),
        h("span", { "data-result": turn.r ?? "open" }, turn.r === "fail" ? `Fail${turn.x ? ` · ${turn.x.replace(/_/g, " ")}` : ""}` : turn.r === "ok" ? "Success" : live ? "Running" : "—"),
        h("span", { className: "megatech-fleet__summary", title: turn.sum ?? "" }, turn.sum ?? ""),
        h("button", { type: "button", className: "megatech-fleet__btn", "data-tools": turn.k, "aria-expanded": String(expanded), onClick: toggle }, `${count} ${count === 1 ? "tool" : "tools"}`),
      ),
      expanded
        ? h(
            "div",
            { className: "megatech-fleet__turnbody" },
            h(TurnFacts, { turn, now, live }),
            turn.err ? h("pre", { className: "megatech-fleet__turnerror" }, turn.err) : null,
            // The running turn's calls are listed once, under Live turn.
            turn.k === liveTurn
              ? h("p", { className: "megatech-fleet__muted" }, "In progress, see Live turn.")
              : calls.length
                ? h(Calls, { calls, turn, live, now })
                : h("p", { className: "megatech-fleet__muted" }, "No tool calls of this turn were seen on this computer, or they are older than two days."),
            !live && calls.length && turn.n > calls.length ? h("p", { className: "megatech-fleet__muted" }, `${turn.n - calls.length} more ran before Buzz was listening.`) : null,
            h("div", { className: "megatech-fleet__turnactions" }, h(OpenConversationButton, { turn })),
          )
        : null,
    );
  }

  /** What a turn's frames said about it: only the fields they carried. */
  function TurnFacts({ turn, now, live }) {
    const time = (at) => (dayKey(at) === dayKey(now) ? new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : new Date(at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }));
    const number = (n) => (n === undefined ? undefined : n.toLocaleString());
    const facts = [
      ["Summary", turn.sum],
      ["Medium", mediumLabel(turn)],
      ["Started", time(turn.s)],
      ["Ended", turn.e !== undefined ? time(turn.e) : live ? "running" : undefined],
      ["Duration", turn.e !== undefined ? formatDuration(Math.max(0, turn.e - turn.s)) : live ? formatDuration(now - turn.s) : undefined],
      ["Result", turn.r === "fail" ? `Fail${turn.x ? ` · ${turn.x.replace(/_/g, " ")}` : ""}` : turn.r === "ok" ? "Success" : undefined],
      ["Model", turn.mo],
      ["Tokens in", number(turn.ti)],
      ["Tokens out", number(turn.to)],
      ["Cache read / write", turn.tcr !== undefined || turn.tcw !== undefined ? `${number(turn.tcr ?? 0)} / ${number(turn.tcw ?? 0)}` : undefined],
      ["Messages posted", number(turn.po)],
      ["Retried model calls", turn.rt !== undefined ? `${turn.rt}${turn.rl ? ` (${turn.rl} rate limited)` : ""}` : undefined],
    ].filter(([, value]) => value !== undefined && value !== "");
    return h("dl", { className: "megatech-fleet__facts" }, facts.map(([label, value]) => h("div", { key: label }, h("dt", null, label), h("dd", null, value))));
  }

  /** The agent's numbers for today and the last seven days. */
  function Metrics({ agent, now }) {
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const spans = [
      ["Today", fleet.metrics(agent, today.getTime(), now)],
      ["7 days", fleet.metrics(agent, now - 7 * DAY_MS, now)],
    ];
    const percent = (r) => (r === undefined ? "—" : `${Math.round(r * 100)}%`);
    const duration = (ms) => (ms === undefined ? "—" : formatDuration(ms));
    const number = (n) => (n === undefined ? "—" : Math.round(n).toLocaleString());
    const lines = [
      ["Turns", (m) => number(m.turns)],
      ["Fail rate", (m) => percent(m.failRate)],
      ["Turn duration p50 / p95", (m) => `${duration(m.p50)} / ${duration(m.p95)}`],
      ["Tool calls per turn", (m) => (m.toolsPerTurn === undefined ? "—" : m.toolsPerTurn.toFixed(1))],
      ["Tool-call fail rate", (m) => percent(m.toolFailRate)],
      ["Tokens in / out", (m) => `${number(m.tokIn)} / ${number(m.tokOut)}`],
      ["Gateway errors", (m) => number(m.gatewayErrors)],
      ["Retried model calls", (m) => (m.retries === undefined ? "—" : `${m.retries}${m.rateLimited ? ` (${m.rateLimited} rate limited)` : ""}`)],
      ["Longest gap between turns", (m) => duration(m.longestGap)],
    ];
    return h(
      "div",
      { className: "megatech-fleet__tablewrap" },
      h(
        "table",
        { className: "megatech-fleet__table megatech-fleet__metrics" },
        h("thead", null, h("tr", null, h("th", { scope: "col" }, "Metric"), spans.map(([label]) => h("th", { key: label, scope: "col" }, label)))),
        h("tbody", null, lines.map(([label, show]) => h("tr", { key: label }, h("th", { scope: "row" }, label), spans.map(([span, m]) => h("td", { key: span }, show(m)))))),
      ),
    );
  }

  function callStatusLabel(call, turn, live) {
    if (call.status === "failed") return "fail";
    if (call.status === "completed") return "ok";
    return live && turn?.e === undefined ? "…" : "—";
  }

  function CallSearch({ agent, now, jump, initialQuery = "" }) {
    const [query, setQuery] = React.useState(initialQuery);
    const trimmed = query.trim();
    const found = trimmed ? fleet.searchCalls(agent, trimmed) : fleet.recentCalls(agent, 25);
    const shown = found.slice(0, 100);
    return h(
      "div",
      { className: "megatech-fleet__search" },
      h("input", {
        type: "search",
        className: "megatech-fleet__searchbox",
        placeholder: "Search tool calls: name, file or program, error",
        "aria-label": "Search tool calls",
        value: query,
        onChange: (event) => setQuery(event.target.value),
      }),
      !trimmed && shown.length ? h("p", { className: "megatech-fleet__muted" }, `Showing the ${shown.length} most recent tool calls. Type to search all retained calls.`) : null,
      shown.length
        ? h(
            "ol",
            { className: "megatech-fleet__calls megatech-fleet__hits" },
            shown.map(({ call, turn }) => {
              const live = turn.e === undefined && fleet.isWorking(turn.k);
              const detailText = [call.detail, call.err].filter(Boolean).join(" · ");
              return h(
                "li",
                { key: `${turn.k}:${call.id}`, "data-status": call.status ?? "pending" },
                h("button", { type: "button", className: "megatech-fleet__link", onClick: () => jump(turn.k) }, formatTurnTime(call.s, now)),
                h("span", { className: "megatech-fleet__callname", title: TOOL_LABELS.get(call.title) ?? call.title ?? "Tool" }, TOOL_LABELS.get(call.title) ?? call.title ?? "Tool"),
                h("span", { className: "megatech-fleet__muted", title: detailText }, detailText),
                h("span", null, formatCallDuration(call, turn, live, now)),
                h("span", { "data-status": call.status ?? "pending" }, callStatusLabel(call, turn, live)),
              );
            }),
          )
        : h("p", { className: "megatech-fleet__muted" }, trimmed ? "No tool call matches." : "No tool calls retained for this agent yet."),
      found.length > shown.length && trimmed ? h("p", { className: "megatech-fleet__muted" }, `Showing the newest ${shown.length} of ${found.length}.`) : null,
    );
  }

  function Calls({ calls, turn, live = false, now }) {
    return h(
      "ol",
      { className: "megatech-fleet__calls" },
      calls.map((call) => {
        const detailText = [call.detail, call.err].filter(Boolean).join(" · ");
        return h(
          "li",
          { key: call.id, "data-status": call.status ?? "pending" },
          h("span", { className: "megatech-fleet__callname", title: TOOL_LABELS.get(call.title) ?? call.title ?? "Tool" }, TOOL_LABELS.get(call.title) ?? call.title ?? "Tool"),
          h("span", { className: "megatech-fleet__muted", title: detailText }, detailText),
          h("span", null, formatCallDuration(call, turn, live, now)),
          h("span", { "data-status": call.status ?? "pending" }, callStatusLabel(call, turn, live)),
        );
      }),
    );
  }

  function Detail({ agent, info, resolvedModels, local, now, back, initialTab = "turns", initialOpen, initialQuery = "" }) {
    const row = fleet.row(agent, now);
    const stats = store.statsFor(agent, now);
    const agentInfo = info.get(agent);
    const model = resolveAgentModel({ info: agentInfo, row, stats, resolved: resolvedModels.get(agent) });
    const harness = formatHarness(agentInfo?.type);
    const error = row.lastError ?? fleet.lastError(agent);
    const history = fleet.history(agent);
    const [tab, setTab] = React.useState(initialTab);
    const [more, setMore] = React.useState(0);
    const [open, setOpen] = React.useState(initialOpen);
    const [focus, setFocus] = React.useState(undefined);
    const current = history.find((turn) => turn.e === undefined && fleet.isWorking(turn.k));
    const today = dayKey(now);
    const base = Math.max(10, history.filter((turn) => dayKey(turn.s) === today).length);
    const shown = base + more;
    const failures = history.filter((turn) => turn.r === "fail").slice(0, 50);
    const m7 = fleet.metrics(agent, now - 7 * DAY_MS, now);
    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    const mToday = fleet.metrics(agent, todayStart.getTime(), now);
    const turnsToday = Math.max(row.turns, stats?.turns ?? 0);
    const workMsToday = Math.max(row.workingMs, stats?.workingMs ?? 0);
    const cmdsToday = stats?.commands ?? 0;
    const task = stats?.working ? formatTask(stats.task) : undefined;
    // A tool-call hit switches back to Turns, loads enough rows, expands the turn, and always scrolls even on repeated clicks.
    const jump = (key) => {
      const index = history.findIndex((turn) => turn.k === key);
      if (index >= shown) setMore(index + 1 - base);
      setTab("turns");
      setOpen(key);
      setFocus((prev) => ({ key, seq: (prev?.seq ?? 0) + 1 }));
    };
    const tabBtn = (id, label, count, failTone = false) =>
      h(
        "button",
        { type: "button", role: "tab", className: "megatech-fleet__tab", "aria-selected": String(tab === id), onClick: () => setTab(id) },
        label,
        count !== undefined ? h("span", { className: failTone && count > 0 ? "megatech-fleet__tabcount megatech-fleet__tabcount--fail" : "megatech-fleet__tabcount" }, String(count)) : null,
      );
    return h(
      "div",
      { className: "megatech-fleet__detail", "data-agent": agent },
      h(
        "div",
        { className: "megatech-fleet__detailtop" },
        h("button", { type: "button", className: "megatech-fleet__btn", onClick: back }, "← All agents"),
        h("span", { className: "megatech-fleet__muted" }, row.last ? `Last active ${formatAgo(row.last, now)}` : "No activity seen yet"),
      ),
      h(
        "section",
        { className: "megatech-fleet__card" },
        h(
          "div",
          { className: "megatech-fleet__who" },
          h(Avatar, { info, agent, large: true }),
          h(
            "div",
            { className: "megatech-fleet__ident" },
            h(
              "div",
              { className: "megatech-fleet__nameline" },
              h("h1", { className: "megatech-agent-stats__title" }, name(info, agent)),
              h(StateBadge, { row, now }),
              model ? h("span", { className: "megatech-fleet__model", title: model }, model) : null,
            ),
            h(
              "div",
              { className: "megatech-fleet__meta" },
              h("span", { className: "megatech-fleet__pill", title: agentInfo?.type ?? "" }, `Harness: ${harness}`),
              h("span", { className: "megatech-fleet__pill" }, `Host: ${hostOf(info, row, local)}`),
              row.medium ? h("span", { className: "megatech-fleet__pill" }, `Medium: ${mediumLabel({ m: row.medium, ch: row.channel })}`) : null,
            ),
          ),
        ),
        h(Strip, { cells: fleet.strip(agent, now), down: row.state === "down", large: true }),
      ),
      current
        ? h(
            "section",
            { className: "megatech-fleet__banner megatech-fleet__banner--live" },
            h(
              "div",
              { className: "megatech-fleet__bannerhead" },
              h("h2", { className: "megatech-fleet__h2" }, "Live turn"),
              h("span", { className: "megatech-fleet__muted" }, [formatDuration(now - current.s), task ?? "Working", current.m ? mediumLabel(current) : undefined].filter(Boolean).join(" · ")),
            ),
            fleet.calls(agent, current.t).length
              ? h(Calls, { calls: fleet.calls(agent, current.t), turn: current, live: true, now })
              : h("p", { className: "megatech-fleet__muted" }, task ? `Doing now: ${task}` : "Waiting for tool calls…"),
          )
        : null,
      error
        ? h(
            "section",
            { className: "megatech-fleet__banner megatech-fleet__banner--error" },
            h(
              "div",
              { className: "megatech-fleet__bannerhead" },
              h("h2", { className: "megatech-fleet__h2" }, `Last error${error.errorClass ? ` · ${error.errorClass.replace(/_/g, " ")}` : ""}, ${formatAgo(error.at, now)}`),
              error.turn ? h(OpenConversationButton, { turn: error.turn }) : null,
            ),
            h("pre", null, error.text),
          )
        : null,
      h(
        "dl",
        { className: "megatech-agent-stats__grid" },
        item("Turns today", String(turnsToday), `${m7.turns} in 7d`),
        item("Time working", formatDuration(workMsToday), `${row.fails} failed today`),
        item("Commands run", String(cmdsToday), mToday.toolsPerTurn !== undefined ? `${mToday.toolsPerTurn.toFixed(1)} tools/turn` : undefined),
        item("Fail rate (7d)", m7.failRate === undefined ? "—" : `${Math.round(m7.failRate * 100)}%`, m7.gatewayErrors ? `${m7.gatewayErrors} gateway errors` : undefined),
        item("Duration p50 / p95", `${m7.p50 === undefined ? "—" : formatDuration(m7.p50)} / ${m7.p95 === undefined ? "—" : formatDuration(m7.p95)}`, "7-day turns"),
        stats?.context
          ? item("Context window", formatContext(stats.context), model ?? undefined)
          : mToday.tokIn !== undefined || mToday.tokOut !== undefined
            ? item("Tokens today", `${formatCompactNumber(mToday.tokIn ?? 0)} in / ${formatCompactNumber(mToday.tokOut ?? 0)} out`, model ?? undefined)
            : item("Model", model ?? "—", harness !== "—" ? harness : undefined),
      ),
      h(
        "div",
        { className: "megatech-fleet__tabs", role: "tablist", "aria-label": "Agent detail sections" },
        tabBtn("turns", "Turns", history.length),
        tabBtn("failures", "Failures", failures.length, true),
        tabBtn("calls", "Tool calls"),
        tabBtn("metrics", "Metrics"),
      ),
      tab === "turns"
        ? h(
            "section",
            { className: "megatech-fleet__card" },
            history.length
              ? h(
                  React.Fragment,
                  null,
                  h(
                    "ol",
                    { className: "megatech-fleet__turns" },
                    history.slice(0, shown).map((turn) =>
                      h(TurnLine, {
                        key: turn.k,
                        turn,
                        now,
                        liveTurn: current?.k,
                        expanded: open === turn.k,
                        focusSeq: focus?.key === turn.k ? focus.seq : 0,
                        toggle: () => setOpen(open === turn.k ? undefined : turn.k),
                      }),
                    ),
                  ),
                  history.length > shown ? h("div", null, h("button", { type: "button", className: "megatech-fleet__btn", onClick: () => setMore(more + 50) }, `Load more (${history.length - shown} remaining)`)) : null,
                )
              : h("p", { className: "megatech-fleet__muted" }, "No turns recorded for this agent yet."),
          )
        : null,
      tab === "failures"
        ? h(
            "section",
            { className: "megatech-fleet__card" },
            failures.length
              ? h(
                  "ol",
                  { className: "megatech-fleet__turns" },
                  failures.map((turn) =>
                    h(TurnLine, {
                      key: `f-${turn.k}`,
                      turn,
                      now,
                      expanded: open === `f-${turn.k}`,
                      toggle: () => setOpen(open === `f-${turn.k}` ? undefined : `f-${turn.k}`),
                    }),
                  ),
                )
              : h("p", { className: "megatech-fleet__muted" }, "No failed turns in the last two weeks."),
          )
        : null,
      tab === "calls" ? h("section", { className: "megatech-fleet__card" }, h(CallSearch, { agent, now, jump, initialQuery })) : null,
      tab === "metrics" ? h(Metrics, { agent, now }) : null,
    );
  }

  function FleetPage({ initialAgent, initialTab, initialOpen, initialQuery } = {}) {
    const { status } = useStore();
    useFleet();
    const info = useAgentInfo();
    const resolvedModels = useAgentModels(info);
    const [selected, setSelected] = React.useState(initialAgent);
    const [filters, setFilters] = React.useState(() => loadFilters(safeStorage()));
    const { medium, failedOnly } = filters;
    const now = useNow(fleet.hasWorking() || store.agents().some((s) => s.working));
    const agents = new Set([...fleet.agents(), ...store.agents().map((s) => s.agent), ...[...info.values()].map((agent) => agent.pubkey)]);
    const all = sortFleet([...agents].map((agent) => fleet.row(agent, now)));
    const local = localHosts(all.map((row) => ({ host: row.host, place: info.get(row.agent)?.place })));
    const hosts = [...new Set(all.map((row) => hostOf(info, row, local)))].sort();
    // A saved host no agent has any more (a renamed machine, a seat gone) is dropped, or it would hide every row with no chip to clear
    // it. Medium and failed-only are kept.
    const host = filters.host && hosts.includes(filters.host) ? filters.host : undefined;
    const staleHost = Boolean(filters.host && !host && fleet.isLoaded() && fleet.size() > 0);
    React.useEffect(() => {
      if (!staleHost) return;
      const next = { ...filters, host: undefined };
      saveFilters(safeStorage(), next);
      setFilters(next);
    }, [staleHost, filters.host]);
    const choose = (change) => {
      const next = { ...filters, host, ...change };
      saveFilters(safeStorage(), next);
      setFilters(next);
    };
    if (selected) {
      return h(
        "div",
        { className: "megatech-agent-stats megatech-agent-stats--page", "data-agent-stats": "fleet-detail" },
        h(Detail, { key: selected, agent: selected, info, resolvedModels, local, now, back: () => setSelected(undefined), initialTab, initialOpen, initialQuery }),
      );
    }
    const list = all.filter((row) => (!host || hostOf(info, row, local) === host) && (!medium || row.medium === medium) && (!failedOnly || row.state === "failed"));
    const workingCount = all.filter((r) => r.state === "working").length;
    const failedCount = all.filter((r) => r.state === "failed").length;
    const onlineCount = all.filter((r) => r.state !== "down").length;
    const totalTurnsToday = all.reduce((sum, r) => sum + Math.max(r.turns, store.statsFor(r.agent, now)?.turns ?? 0), 0);
    const totalWorkMs = all.reduce((sum, r) => sum + Math.max(r.workingMs, store.statsFor(r.agent, now)?.workingMs ?? 0), 0);
    const totalCmdsToday = all.reduce((sum, r) => sum + (store.statsFor(r.agent, now)?.commands ?? 0), 0);
    const hasFilters = Boolean(host || medium || failedOnly);
    return h(
      "div",
      { className: "megatech-agent-stats megatech-agent-stats--page", "data-agent-stats": "fleet" },
      h(
        "div",
        { className: "megatech-agent-stats__head" },
        h(
          "div",
          { className: "megatech-agent-stats__headmain" },
          h("h1", { className: "megatech-agent-stats__title" }, "Agent fleet"),
          h("p", { className: "megatech-agent-stats__note" }, FLEET_NOTE),
        ),
        h(StatusLine, { status }),
      ),
      h(
        "dl",
        { className: "megatech-agent-stats__grid" },
        item("Agents", `${onlineCount} / ${all.length}`, failedCount ? `${failedCount} failed` : "all healthy"),
        item("Working now", String(workingCount), workingCount ? "active turns" : "idle"),
        item("Turns today", String(totalTurnsToday)),
        item("Time working", formatDuration(totalWorkMs)),
        item("Commands today", String(totalCmdsToday)),
      ),
      h(Histogram, { buckets: fleet.histogram(now) }),
      h(
        "div",
        { className: "megatech-fleet__toolbar" },
        h(
          "div",
          { className: "megatech-fleet__chips", role: "group", "aria-label": "Filter" },
          hosts.map((value) => h(Chip, { key: `h-${value}`, on: host === value, label: value, onClick: () => choose({ host: host === value ? undefined : value }) })),
          hosts.length ? h("span", { className: "megatech-fleet__sep", "aria-hidden": "true" }) : null,
          MEDIA.map((value) => h(Chip, { key: `m-${value}`, on: medium === value, label: MEDIUM_LABELS[value], onClick: () => choose({ medium: medium === value ? undefined : value }) })),
          h("span", { className: "megatech-fleet__sep", "aria-hidden": "true" }),
          h(Chip, { on: failedOnly, label: failedCount ? `Failed only (${failedCount})` : "Failed only", onClick: () => choose({ failedOnly: !failedOnly }) }),
          hasFilters ? h("button", { type: "button", className: "megatech-fleet__link", onClick: () => choose({ host: undefined, medium: undefined, failedOnly: false }) }, "Clear") : null,
        ),
        h("span", { className: "megatech-fleet__muted" }, hasFilters ? `Showing ${list.length} of ${all.length}` : `${all.length} ${all.length === 1 ? "agent" : "agents"}`),
      ),
      list.length
        ? h(FleetTable, { list, info, resolvedModels, local, now, open: setSelected })
        : h("p", { className: "megatech-agent-stats__empty" }, all.length ? "No agent matches." : "No agent has reported yet. They appear here as soon as one of your agents works while Buzz is open."),
    );
  }

  ctx.pages.register({ id: "fleet", title: "Agent fleet", primary: true, layout: "workspace", component: FleetPage });
}

function safeStorage() {
  try {
    return window.localStorage;
  } catch {
    return undefined; // blocked storage: the tally lasts until Buzz closes
  }
}

function safeIndexedDB() {
  try {
    return window.indexedDB ?? undefined;
  } catch {
    return undefined; // blocked storage: the fleet's turns last until Buzz closes
  }
}
