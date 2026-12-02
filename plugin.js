// Agent Stats & Agent Fleet plugin for Buzz (Apache License 2.0).
// Original Agent Stats plugin: Copyright 0xnfrith/buzz-plugins contributors (https://github.com/0xnfrith/buzz-plugins).
// Modified 2026 by Pagoda Technology Group: added Agent Fleet page, live turn detail, tool-call log,
// defense-in-depth client-side secret redaction, per-agent indexing, and lifecycle/durability fixes.
//
// What each of your agents did today (turns, time working, commands run, last active, what it is doing now), added up from the
// live telemetry Buzz already receives from the agents you own. It adds a "Stats" tab to an agent's profile, an Agent stats page,
// and an Agent fleet page. No build step: this file is the plugin. Nothing is published and nothing leaves the computer.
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
  }
  open.sort((a, b) => b.s - a.s);
  ended.sort((a, b) => b.e - a.e);
  const latest = ended[0];
  const current = open[0];
  const seen = Math.max(last, live[agent]?.beat ?? 0);
  // Working, then down (a dead agent is down however its last turn ended), then failed, then idle. A heartbeat after a down spell
  // brings back "failed" if the last turn failed: only a new turn end changes the last result.
  const state = current ? "working" : !seen || now - seen > DOWN_AFTER_MS ? "down" : latest?.r === "fail" ? "failed" : "idle";
  return {
    agent,
    state,
    since: current ? current.s : undefined,
    medium: (current ?? latest)?.m,
    channel: (current ?? latest)?.ch,
    host: hostSeen?.host,
    result: latest?.r,
    resultAt: latest?.e,
    errorClass: latest?.r === "fail" ? latest.x : undefined,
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
.megatech-agent-stats{box-sizing:border-box;display:flex;flex-direction:column;gap:16px;min-width:0;padding:16px;color:var(--text-standard,inherit)}
.megatech-agent-stats--page{height:100%;min-height:0;overflow:auto;padding:24px 28px 32px}
.megatech-agent-stats__head{display:flex;flex-direction:column;gap:4px}
.megatech-agent-stats__title{margin:0;font-size:1.25rem;font-weight:600}
.megatech-agent-stats__note,.megatech-agent-stats__status,.megatech-agent-stats__empty{margin:0;font-size:.8125rem;line-height:1.45;color:var(--text-subtle,var(--text-metadata,inherit))}
.megatech-agent-stats__status[data-state="interrupted"],.megatech-agent-stats__status[data-state="unavailable"],.megatech-agent-stats__status[data-state="missing"]{color:var(--text-standard,inherit);border-left:3px solid var(--accent-9,currentColor);padding-left:10px}
.megatech-agent-stats__list{display:flex;flex-direction:column;gap:12px;margin:0;padding:0;list-style:none}
.megatech-agent-stats__card{display:flex;flex-direction:column;gap:12px;padding:14px 16px;border:1px solid var(--border-standard,color-mix(in srgb,currentColor 18%,transparent));border-radius:10px;background:var(--surface-panel,transparent)}
.megatech-agent-stats__who{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 12px}
.megatech-agent-stats__name{margin:0;font-size:1rem;font-weight:600;overflow-wrap:anywhere}
.megatech-agent-stats__badge{font-size:.75rem;font-weight:500;color:var(--text-subtle,inherit)}
.megatech-agent-stats__badge[data-working="true"]{color:var(--text-standard,inherit)}
.megatech-agent-stats__badge[data-working="true"]::before{content:"";display:inline-block;width:8px;height:8px;margin-right:6px;border-radius:50%;background:var(--accent-9,currentColor)}
.megatech-agent-stats__grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px 16px;margin:0}
.megatech-agent-stats__item{display:flex;flex-direction:column;gap:2px;min-width:0;margin:0}
.megatech-agent-stats__task{margin:0}
.megatech-agent-stats__label{font-size:.75rem;color:var(--text-subtle,var(--text-metadata,inherit))}
.megatech-agent-stats__value{margin:0;font-size:1.125rem;font-weight:600;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.megatech-agent-stats__value--text{font-size:.875rem;font-weight:500}
@media (prefers-reduced-motion:no-preference){.megatech-agent-stats__badge[data-working="true"]::before{animation:megatech-agent-stats-pulse 1.6s ease-in-out infinite}}
@keyframes megatech-agent-stats-pulse{50%{opacity:.35}}
.megatech-fleet__chart{margin:0;display:flex;flex-direction:column;gap:6px}
.megatech-fleet__legend{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:.75rem;color:var(--text-subtle,inherit)}
.megatech-fleet__key{display:inline-flex;align-items:center;gap:4px}.megatech-fleet__key i{display:inline-block;width:10px;height:10px;border-radius:2px}
.megatech-fleet__chips{display:flex;flex-wrap:wrap;gap:6px}
.megatech-fleet__chip{font:inherit;font-size:.75rem;padding:3px 10px;border-radius:999px;border:1px solid var(--border-standard,color-mix(in srgb,currentColor 25%,transparent));background:transparent;color:inherit;cursor:pointer}
.megatech-fleet__chip[aria-pressed="true"]{background:var(--accent-9,currentColor);color:var(--accent-contrast,#fff);border-color:transparent}
.megatech-fleet__table{width:100%;border-collapse:collapse;font-size:.8125rem}
.megatech-fleet__table th{text-align:left;font-weight:500;font-size:.75rem;color:var(--text-subtle,inherit);padding:6px 8px;border-bottom:1px solid var(--border-standard,color-mix(in srgb,currentColor 18%,transparent))}
.megatech-fleet__table td{padding:8px;vertical-align:top;border-bottom:1px solid var(--border-subtle,color-mix(in srgb,currentColor 10%,transparent))}
.megatech-fleet__who{display:flex;align-items:center;gap:8px}
.megatech-fleet__name{font-weight:600}
.megatech-fleet__avatar{width:24px;height:24px;border-radius:50%;flex:none;object-fit:cover}
.megatech-fleet__avatar--blank{display:inline-flex;align-items:center;justify-content:center;font-size:.75rem;font-weight:600;background:color-mix(in srgb,currentColor 12%,transparent)}
.megatech-fleet__muted{color:var(--text-subtle,var(--text-metadata,inherit));font-size:.75rem}
.megatech-fleet__state{font-weight:500;white-space:nowrap}
.megatech-fleet__state[data-state="failed"],.megatech-fleet__result[data-result="fail"],[data-result="fail"]>span[data-result="fail"],span[data-status="failed"]{color:var(--danger-11,#dc2626);font-weight:600}
.megatech-fleet__state[data-state="working"]::before{content:"";display:inline-block;width:8px;height:8px;margin-right:6px;border-radius:50%;background:var(--accent-9,currentColor)}
.megatech-fleet__state[data-state="down"],.megatech-fleet__state[data-state="idle"]{color:var(--text-subtle,inherit)}
.megatech-fleet__summary{max-width:22em}
.megatech-fleet__today{white-space:nowrap;font-variant-numeric:tabular-nums}
.megatech-fleet__link{font:inherit;font-size:.8125rem;background:none;border:0;padding:0;color:var(--accent-11,var(--accent-9,inherit));cursor:pointer;text-decoration:underline}
.megatech-fleet__strip{display:grid;grid-template-columns:repeat(96,minmax(0,1fr));gap:1px;margin-top:6px;height:10px;min-width:192px}
.megatech-fleet__cell{background:color-mix(in srgb,currentColor 8%,transparent);border-radius:1px}
.megatech-fleet__cell[data-busy="true"]{background:var(--accent-9,currentColor)}
.megatech-fleet__cell[data-failed="true"]{box-shadow:inset 0 -3px 0 var(--danger-9,#dc2626)}
.megatech-fleet__strip[data-down="true"] .megatech-fleet__cell{background:color-mix(in srgb,currentColor 18%,transparent)}
.megatech-fleet__detail{display:flex;flex-direction:column;gap:14px}
.megatech-fleet__h2{margin:8px 0 0;font-size:.9375rem;font-weight:600}
.megatech-fleet__error h2{margin:0 0 4px;font-size:.8125rem;font-weight:600;color:var(--danger-11,#dc2626)}
.megatech-fleet__error pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:.75rem;max-height:16em;overflow:auto}
.megatech-fleet__turns,.megatech-fleet__calls{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:2px}
.megatech-fleet__turnhead{font-size:.8125rem;width:100%;display:grid;grid-template-columns:4em 9em 9em 9em 1fr 5em;gap:8px;align-items:baseline;padding:4px 0;border-bottom:1px solid var(--border-subtle,color-mix(in srgb,currentColor 10%,transparent))}
.megatech-fleet__turntime{font:inherit;text-align:left;background:none;border:0;padding:0;color:inherit;cursor:pointer;text-decoration:underline dotted}
.megatech-fleet__search{display:flex;flex-direction:column;gap:6px}
.megatech-fleet__searchbox{font:inherit;font-size:.8125rem;max-width:32em;padding:5px 8px;border-radius:6px;border:1px solid var(--border-standard,color-mix(in srgb,currentColor 25%,transparent));background:transparent;color:inherit}
.megatech-fleet__hits li{grid-template-columns:9em 12em 1fr 6em 3em}
.megatech-fleet__turnbody{padding:6px 0 10px 4.5em;display:flex;flex-direction:column;gap:6px}
.megatech-fleet__calls li{display:grid;grid-template-columns:12em 1fr 6em 3em;gap:8px;font-size:.8125rem}
.megatech-fleet__callname{font-weight:500;overflow-wrap:anywhere}
.megatech-fleet__facts{display:grid;grid-template-columns:repeat(auto-fill,minmax(11em,1fr));gap:6px 14px;margin:0;font-size:.8125rem}
.megatech-fleet__facts dt{font-size:.75rem;color:var(--text-subtle,var(--text-metadata,inherit))}
.megatech-fleet__facts dd{margin:0;overflow-wrap:anywhere}
.megatech-fleet__turnerror{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:.75rem;max-height:12em;overflow:auto;color:var(--danger-11,#dc2626)}
.megatech-fleet__metrics{max-width:36em}.megatech-fleet__metrics th[scope="row"]{font-weight:400;color:var(--text-subtle,inherit)}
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
const FLEET_NOTE = "Every agent, from the telemetry seen while Buzz is open. Turns are kept on this computer for two weeks and their tool calls for two days (at least each agent's last 50 turns), never sent anywhere.";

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
  const useNames = () => {
    const snap = React.useSyncExternalStore(ctx.agents.subscribe, ctx.agents.snapshot);
    return React.useMemo(() => new Map([...(snap?.running ?? []), ...(snap?.agents ?? [])].map((agent) => [agent.pubkey, agent.name])), [snap]);
  };

  const item = (label, value) =>
    h(
      "div",
      { className: "megatech-agent-stats__item", key: label },
      h("dt", { className: "megatech-agent-stats__label" }, label),
      h("dd", { className: `megatech-agent-stats__value${typeof value === "string" && value.length > 12 ? " megatech-agent-stats__value--text" : ""}` }, value),
    );

  /** The numbers of one agent, as a list of terms. */
  function Numbers({ stats, now }) {
    const task = formatTask(stats.task);
    // The task is a line of its own, outside the grid: an item that spans every column would keep the grid from collapsing its empty
    // columns, and the figures of a working agent would sit in narrow columns while an idle agent's spread across the card.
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
        stats.model ? item("Model", stats.model) : null,
        stats.context ? item("Context window used", formatContext(stats.context)) : null,
      ),
      stats.working ? h("dl", { className: "megatech-agent-stats__task" }, item("Doing now", task ?? "Working")) : null,
    );
  }

  const StatusLine = ({ status }) => h("p", { className: "megatech-agent-stats__status", "data-state": status }, STATUS_TEXT[status] ?? STATUS_TEXT.connecting);

  /** The tab in an agent's profile. */
  function AgentStatsTab({ agent }) {
    const { status } = useStore();
    const stats = store.statsFor(agent.pubkey);
    const now = useNow(Boolean(stats?.working));
    const shown = store.statsFor(agent.pubkey, now);
    return h(
      "div",
      { className: "megatech-agent-stats", "data-agent-stats": "tab" },
      shown
        ? h(Numbers, { stats: shown, now })
        : h("p", { className: "megatech-agent-stats__empty" }, "Nothing seen from this agent yet. Its numbers appear here while Buzz is open and it works."),
      h(StatusLine, { status }),
      h("p", { className: "megatech-agent-stats__note" }, NOTE),
    );
  }

  /** The page: every agent that has reported. */
  function AgentStatsPage() {
    const { status } = useStore();
    const names = useNames();
    const busy = store.agents().some((stats) => stats.working);
    const now = useNow(busy);
    const rows = store.agents(now);
    return h(
      "div",
      { className: "megatech-agent-stats megatech-agent-stats--page", "data-agent-stats": "page" },
      h("div", { className: "megatech-agent-stats__head" }, h("h1", { className: "megatech-agent-stats__title" }, "Agent stats"), h("p", { className: "megatech-agent-stats__note" }, NOTE)),
      h(StatusLine, { status }),
      rows.length
        ? h(
            "ul",
            { className: "megatech-agent-stats__list" },
            rows.map((stats) =>
              h(
                "li",
                { key: stats.agent, className: "megatech-agent-stats__card", "data-agent": stats.agent },
                h(
                  "div",
                  { className: "megatech-agent-stats__who" },
                  h("h2", { className: "megatech-agent-stats__name" }, names.get(stats.agent) ?? `Agent ${stats.agent.slice(0, 8)}`),
                  h("span", { className: "megatech-agent-stats__badge", "data-working": String(stats.working) }, stats.working ? "Working" : "Idle"),
                ),
                h(Numbers, { stats, now }),
              ),
            ),
          )
        : h("p", { className: "megatech-agent-stats__empty" }, "No agent has reported yet. They appear here as soon as one of your agents works while Buzz is open."),
    );
  }

  // The agent's profile is the click target. Buzz adds the tab only for agents it runs or hosts; an older Buzz has no `registerTab`.
  if (typeof ctx.agents.registerTab === "function") ctx.agents.registerTab({ id: "stats", title: "Stats", component: AgentStatsTab });
  ctx.pages.register({ id: "stats", title: "Agent stats", primary: true, layout: "workspace", component: AgentStatsPage });

  // ---------------------------------------------------------------------------------------------------------------------------------
  // The fleet page: every agent in one table, the last day at a glance, and one agent's detail with its live tool calls.

  const useFleet = () => React.useSyncExternalStore(fleet.subscribe, fleet.snapshot);
  const useAgentInfo = () => {
    const snap = React.useSyncExternalStore(ctx.agents.subscribe, ctx.agents.snapshot);
    return React.useMemo(() => new Map([...(snap?.running ?? []), ...(snap?.agents ?? [])].map((agent) => [agent.pubkey, agent])), [snap]);
  };
  const STATE_LABEL = { working: "Working", failed: "Failed", idle: "Idle", down: "Down" };
  const MEDIUM_COLOR = { dm: "var(--accent-9,#3b82f6)", channel: "var(--green-9,#16a34a)", job: "var(--amber-9,#d97706)", solo: "var(--purple-9,#8b5cf6)" };
  const name = (info, agent) => info.get(agent)?.name ?? `Agent ${agent.slice(0, 8)}`;
  const hostOf = (info, row, local) => hostLabel(row.host, info.get(row.agent)?.place, local);

  function safeAvatarUrl(raw) {
    if (typeof raw !== "string" || !raw) return undefined;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
      return parsed.href;
    } catch {
      return undefined;
    }
  }

  function Avatar({ info, agent }) {
    const picture = safeAvatarUrl(info.get(agent)?.picture);
    return picture
      ? h("img", { className: "megatech-fleet__avatar", src: picture, alt: "", width: 24, height: 24, referrerPolicy: "no-referrer" })
      : h("span", { className: "megatech-fleet__avatar megatech-fleet__avatar--blank", "aria-hidden": "true" }, name(info, agent).slice(0, 1));
  }

  function StateBadge({ row, now }) {
    const label = row.state === "working" && row.since ? `Working · ${formatDuration(now - row.since)}` : STATE_LABEL[row.state];
    return h("span", { className: "megatech-fleet__state", "data-state": row.state, title: row.state === "down" ? "No telemetry or heartbeat for 25 minutes" : undefined }, label);
  }

  function Result({ row, now }) {
    if (!row.result) return h("span", { className: "megatech-fleet__muted" }, "—");
    const word = row.result === "fail" ? `Fail${row.errorClass ? ` · ${row.errorClass.replace(/_/g, " ")}` : ""}` : "Success";
    return h("span", { className: "megatech-fleet__result", "data-result": row.result }, `${word}, ${formatAgo(row.resultAt, now)}`);
  }

  /** Turns per hour, the last 24 hours, stacked by medium. */
  function Histogram({ buckets }) {
    const max = Math.max(1, ...buckets.map((b) => MEDIA.reduce((sum, m) => sum + b[m], 0)));
    const width = 24 * 14;
    const height = 64;
    const bars = buckets.flatMap((bucket, i) => {
      let y = height;
      return MEDIA.filter((m) => bucket[m]).map((m) => {
        const hgt = (bucket[m] / max) * (height - 4);
        y -= hgt;
        return h("rect", { key: `${i}-${m}`, x: i * 14 + 1, y, width: 12, height: hgt, fill: MEDIUM_COLOR[m] }, h("title", null, `${new Date(bucket.at).getHours()}:00 · ${MEDIUM_LABELS[m]}: ${bucket[m]}`));
      });
    });
    return h(
      "figure",
      { className: "megatech-fleet__chart" },
      h("svg", { viewBox: `0 0 ${width} ${height}`, width: "100%", height, preserveAspectRatio: "none", role: "img", "aria-label": "Turns per hour, last 24 hours" }, bars),
      h(
        "figcaption",
        { className: "megatech-fleet__legend" },
        "Turns per hour, last 24 h: ",
        MEDIA.map((m) => h("span", { key: m, className: "megatech-fleet__key" }, h("i", { style: { background: MEDIUM_COLOR[m] } }), MEDIUM_LABELS[m])),
      ),
    );
  }

  /** One agent's day in 15-minute cells: shade = time working, a red mark = a failed turn, grey = an agent that is down. */
  function Strip({ cells, down }) {
    const cell = 15 * 60_000;
    return h(
      "div",
      { className: "megatech-fleet__strip", "data-down": String(down), role: "img", "aria-label": "Activity, last 24 hours" },
      cells.map((c) =>
        h("span", {
          key: c.at,
          className: "megatech-fleet__cell",
          "data-failed": String(c.failed),
          style: { opacity: c.busy ? 0.25 + 0.75 * Math.min(1, c.busy / cell) : undefined },
          "data-busy": String(c.busy > 0),
          title: `${new Date(c.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}: ${Math.round(c.busy / 60_000)} min${c.failed ? ", failed turn" : ""}`,
        }),
      ),
    );
  }

  function Chip({ on, label, onClick }) {
    return h("button", { type: "button", className: "megatech-fleet__chip", "aria-pressed": String(on), onClick }, label);
  }

  function FleetTable({ list, info, local, now, open }) {
    return h(
      "table",
      { className: "megatech-fleet__table" },
      h("thead", null, h("tr", null, ["Agent", "State", "Medium", "Last result", "Summary", "Today", ""].map((label) => h("th", { key: label || "details", scope: "col" }, label)))),
      h(
        "tbody",
        null,
        list.map((row) =>
          h(
            "tr",
            { key: row.agent, "data-agent": row.agent, "data-state": row.state },
            h(
              "td",
              null,
              h("div", { className: "megatech-fleet__who" }, h(Avatar, { info, agent: row.agent }), h("div", null, h("div", { className: "megatech-fleet__name" }, name(info, row.agent)), h("div", { className: "megatech-fleet__muted" }, hostOf(info, row, local)))),
              h(Strip, { cells: fleet.strip(row.agent, now), down: row.state === "down" }),
            ),
            h("td", null, h(StateBadge, { row, now })),
            h("td", null, row.medium ? mediumLabel({ m: row.medium, ch: row.channel }) : "—"),
            h("td", null, h(Result, { row, now })),
            h("td", { className: "megatech-fleet__summary" }, row.summary ?? ""),
            h("td", { className: "megatech-fleet__today" }, `${row.turns} turns · ${row.fails} failed · ${Math.round(row.workingMs / 60_000)} min`),
            h("td", null, h("button", { type: "button", className: "megatech-fleet__link", onClick: () => open(row.agent) }, "Details")),
          ),
        ),
      ),
    );
  }

  function TurnLine({ turn, now, expanded, toggle, focus, liveTurn }) {
    const calls = fleet.calls(turn.a, turn.t);
    const target = conversationTarget(turn, ctx.relay.snapshot());
    const ref = React.useRef(null);
    React.useEffect(() => {
      if (focus) ref.current?.scrollIntoView?.({ block: "nearest" });
    }, [focus]);
    const live = turn.e === undefined && fleet.isWorking(turn.k);
    const duration = turn.e !== undefined ? formatDuration(turn.e - turn.s) : live ? `${formatDuration(now - turn.s)}, running` : "no end seen";
    const count = Math.max(turn.n ?? 0, calls.length);
    return h(
      "li",
      { className: "megatech-fleet__turn", "data-result": turn.r ?? "open", "data-turn": turn.k, ref },
      h(
        "div",
        { className: "megatech-fleet__turnhead" },
        h("button", { type: "button", className: "megatech-fleet__turntime", "aria-expanded": String(expanded), onClick: toggle }, new Date(turn.s).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })),
        h("span", null, mediumLabel(turn)),
        h("span", null, duration),
        h("span", { "data-result": turn.r ?? "open" }, turn.r === "fail" ? `Fail${turn.x ? ` · ${turn.x.replace(/_/g, " ")}` : ""}` : turn.r === "ok" ? "Success" : "—"),
        h("span", { className: "megatech-fleet__summary" }, turn.sum ?? ""),
        h("button", { type: "button", className: "megatech-fleet__link", "data-tools": turn.k, "aria-expanded": String(expanded), onClick: toggle }, `${count} ${count === 1 ? "tool" : "tools"}`),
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
                ? h(Calls, { calls, now })
                : h("p", { className: "megatech-fleet__muted" }, "No tool calls of this turn were seen on this computer, or they are older than two days."),
            !live && calls.length && turn.n > calls.length ? h("p", { className: "megatech-fleet__muted" }, `${turn.n - calls.length} more ran before Buzz was listening.`) : null,
            target
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "megatech-fleet__link",
                    // The host opens the thread beside its channel; a plugin page never navigates the window itself.
                    onClick: () => void Promise.resolve(ctx.navigation?.open?.(target, { focus: "preserve" })).catch(() => {}),
                  },
                  "Open conversation",
                )
              : null,
          )
        : null,
    );
  }

  /** What a turn's frames said about it: only the fields they carried. */
  function TurnFacts({ turn, now, live }) {
    const time = (at) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const number = (n) => (n === undefined ? undefined : n.toLocaleString());
    const facts = [
      ["Summary", turn.sum],
      ["Medium", mediumLabel(turn)],
      ["Started", time(turn.s)],
      ["Ended", turn.e !== undefined ? time(turn.e) : live ? "running" : undefined],
      ["Duration", turn.e !== undefined ? formatDuration(turn.e - turn.s) : live ? formatDuration(now - turn.s) : undefined],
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
      "table",
      { className: "megatech-fleet__table megatech-fleet__metrics" },
      h("thead", null, h("tr", null, h("th", { scope: "col" }, ""), spans.map(([label]) => h("th", { key: label, scope: "col" }, label)))),
      h("tbody", null, lines.map(([label, show]) => h("tr", { key: label }, h("th", { scope: "row" }, label), spans.map(([span, m]) => h("td", { key: span }, show(m)))))),
    );
  }

  function CallSearch({ agent, now, jump }) {
    const [query, setQuery] = React.useState("");
    const found = fleet.searchCalls(agent, query);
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
      query.trim()
        ? found.length
          ? h(
              "ol",
              { className: "megatech-fleet__calls megatech-fleet__hits" },
              shown.map(({ call, turn }) =>
                h(
                  "li",
                  { key: `${turn.k}:${call.id}`, "data-status": call.status ?? "pending" },
                  h("button", { type: "button", className: "megatech-fleet__link", onClick: () => jump(turn.k) }, new Date(call.s).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })),
                  h("span", { className: "megatech-fleet__callname" }, TOOL_LABELS.get(call.title) ?? call.title ?? "Tool"),
                  h("span", { className: "megatech-fleet__muted" }, [call.detail, call.err].filter(Boolean).join(" · ")),
                  h("span", null, call.e !== undefined ? formatDuration(call.e - call.s) : formatDuration(now - call.s)),
                  h("span", { "data-status": call.status ?? "pending" }, call.status === "failed" ? "fail" : call.status === "completed" ? "ok" : "…"),
                ),
              ),
            )
          : h("p", { className: "megatech-fleet__muted" }, "No tool call matches.")
        : null,
      found.length > shown.length && query.trim() ? h("p", { className: "megatech-fleet__muted" }, `Showing the newest ${shown.length} of ${found.length}.`) : null,
    );
  }

  function Calls({ calls, now }) {
    return h(
      "ol",
      { className: "megatech-fleet__calls" },
      calls.map((call) =>
        h(
          "li",
          { key: call.id, "data-status": call.status ?? "pending" },
          h("span", { className: "megatech-fleet__callname" }, TOOL_LABELS.get(call.title) ?? call.title ?? "Tool"),
          h("span", { className: "megatech-fleet__muted" }, [call.detail, call.err].filter(Boolean).join(" · ")),
          h("span", null, call.e !== undefined ? formatDuration(call.e - call.s) : formatDuration(now - call.s)),
          h("span", { "data-status": call.status ?? "pending" }, call.status === "failed" ? "fail" : call.status === "completed" ? "ok" : "…"),
        ),
      ),
    );
  }

  function Detail({ agent, info, local, now, back }) {
    const row = fleet.row(agent, now);
    const stats = store.statsFor(agent, now);
    const error = fleet.lastError(agent);
    const history = fleet.history(agent);
    const [more, setMore] = React.useState(0);
    const [open, setOpen] = React.useState(undefined);
    const current = history.find((turn) => turn.e === undefined && fleet.isWorking(turn.k));
    const today = dayKey(now);
    const base = Math.max(10, history.filter((turn) => dayKey(turn.s) === today).length);
    const shown = base + more;
    const [focus, setFocus] = React.useState(undefined);
    // A search hit opens its turn in the list, loading more turns until it is shown.
    const jump = (key) => {
      const index = history.findIndex((turn) => turn.k === key);
      if (index >= shown) setMore(index + 1 - base);
      setOpen(key);
      setFocus(key);
    };
    const failures = history.filter((turn) => turn.r === "fail").slice(0, 20);
    return h(
      "div",
      { className: "megatech-fleet__detail", "data-agent": agent },
      h("button", { type: "button", className: "megatech-fleet__link", onClick: back }, "← All agents"),
      h(
        "div",
        { className: "megatech-fleet__who" },
        h(Avatar, { info, agent }),
        h("h1", { className: "megatech-agent-stats__title" }, name(info, agent)),
        h(StateBadge, { row, now }),
      ),
      h(
        "dl",
        { className: "megatech-agent-stats__grid" },
        item("Host", hostOf(info, row, local)),
        item("Medium", row.medium ? mediumLabel({ m: row.medium, ch: row.channel }) : "—"),
        item("Last result", h(Result, { row, now })),
        item("Summary", row.summary ?? "—"),
        item("Today", `${row.turns} turns · ${row.fails} failed · ${Math.round(row.workingMs / 60_000)} min`),
        item("Model", stats?.model ?? "—"),
        item("Harness", info.get(agent)?.type ?? "—"),
        item("Context window used", formatContext(stats?.context) ?? "—"),
      ),
      error ? h("div", { className: "megatech-fleet__error" }, h("h2", null, `Last error, ${formatAgo(error.at, now)}`), h("pre", null, error.text)) : null,
      h(Metrics, { agent, now }),
      h("h2", { className: "megatech-fleet__h2" }, "Live turn"),
      current ? h(Calls, { calls: fleet.calls(agent, current.t), now }) : h("p", { className: "megatech-fleet__muted" }, "Not working right now."),
      h("h2", { className: "megatech-fleet__h2" }, "Tool calls"),
      h(CallSearch, { agent, now, jump }),
      h("h2", { className: "megatech-fleet__h2" }, "Turns"),
      h(
        "ol",
        { className: "megatech-fleet__turns" },
        history
          .slice(0, shown)
          .map((turn) => h(TurnLine, { key: turn.k, turn, now, liveTurn: current?.k, expanded: open === turn.k, focus: focus === turn.k, toggle: () => setOpen(open === turn.k ? undefined : turn.k) })),
      ),
      history.length > shown ? h("button", { type: "button", className: "megatech-fleet__link", onClick: () => setMore(more + 50) }, "Load more") : null,
      h("h2", { className: "megatech-fleet__h2" }, "Failures"),
      failures.length
        ? h(
            "ol",
            { className: "megatech-fleet__turns" },
            failures.map((turn) => h(TurnLine, { key: `f-${turn.k}`, turn, now, expanded: open === `f-${turn.k}`, toggle: () => setOpen(open === `f-${turn.k}` ? undefined : `f-${turn.k}`) })),
          )
        : h("p", { className: "megatech-fleet__muted" }, "No failed turns in the last two weeks."),
    );
  }

  function FleetPage() {
    const { status } = useStore();
    useFleet();
    const info = useAgentInfo();
    const [selected, setSelected] = React.useState(undefined);
    const [filters, setFilters] = React.useState(() => loadFilters(safeStorage()));
    const { medium, failedOnly } = filters;
    const now = useNow(fleet.hasWorking());
    const agents = new Set([...fleet.agents(), ...[...info.values()].map((agent) => agent.pubkey)]);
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
    if (selected) return h("div", { className: "megatech-agent-stats megatech-agent-stats--page", "data-agent-stats": "fleet-detail" }, h(Detail, { agent: selected, info, local, now, back: () => setSelected(undefined) }));
    const list = all.filter((row) => (!host || hostOf(info, row, local) === host) && (!medium || row.medium === medium) && (!failedOnly || row.state === "failed"));
    return h(
      "div",
      { className: "megatech-agent-stats megatech-agent-stats--page", "data-agent-stats": "fleet" },
      h("div", { className: "megatech-agent-stats__head" }, h("h1", { className: "megatech-agent-stats__title" }, "Agent fleet"), h("p", { className: "megatech-agent-stats__note" }, FLEET_NOTE)),
      h(StatusLine, { status }),
      h(Histogram, { buckets: fleet.histogram(now) }),
      h(
        "div",
        { className: "megatech-fleet__chips", role: "group", "aria-label": "Filter" },
        hosts.map((value) => h(Chip, { key: `h-${value}`, on: host === value, label: value, onClick: () => choose({ host: host === value ? undefined : value }) })),
        MEDIA.map((value) => h(Chip, { key: `m-${value}`, on: medium === value, label: MEDIUM_LABELS[value], onClick: () => choose({ medium: medium === value ? undefined : value }) })),
        h(Chip, { on: failedOnly, label: "Failed only", onClick: () => choose({ failedOnly: !failedOnly }) }),
      ),
      list.length ? h(FleetTable, { list, info, local, now, open: setSelected }) : h("p", { className: "megatech-agent-stats__empty" }, "No agent matches."),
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
