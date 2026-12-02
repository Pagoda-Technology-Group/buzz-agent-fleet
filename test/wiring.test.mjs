// `apply` against a made-up Buzz: the telemetry lease is taken for each ready session and given back, the plugin says so when Buzz does
// not share the telemetry, the tab and the page are registered and show the numbers, and disabling the plugin leaves nothing behind.
// The components are called as plain functions with a stand-in for React, so what they would draw can be read as text.
import test, { afterEach, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import * as plugin from "../plugin.js";
import { AGENT, NOON, OTHER, frame, started } from "./helpers.mjs";

const MIN = 60_000;
const text = (node) => (node == null || node === false ? "" : Array.isArray(node) ? node.map(text).join(" ") : typeof node === "object" ? text(node.children) : String(node));
const find = (node, test) => {
  if (!node || typeof node !== "object") return undefined;
  if (Array.isArray(node)) return node.map((child) => find(child, test)).find(Boolean);
  return test(node) ? node : find(node.children, test);
};
const fakeReact = {
  createElement: (type, props, ...children) => (typeof type === "function" ? type({ ...props, children }) : { type, props: props ?? {}, children }),
  Fragment: "fragment",
  useSyncExternalStore: (_subscribe, get) => get(),
  // A test can seed the next useState calls in order; `undefined` in the list keeps that call's initial value.
  useState: (initial) => {
    const seeded = seeds.length ? seeds.shift() : undefined;
    return [seeded !== undefined ? seeded : typeof initial === "function" ? initial() : initial, () => {}];
  },
  useRef: (value) => ({ current: value }),
  useEffect: (fn) => {
    const cleanup = fn();
    if (typeof cleanup === "function") effectCleanups.push(cleanup);
  },
  useMemo: (fn) => fn(),
};

let seeds = [];
let effectCleanups = [];
let appended;
let removed;
let storage;
beforeEach(() => {
  // A fixed clock, three hours past local noon: the tests build their times from it, so no run depends on the time of day it is made.
  mock.method(Date, "now", () => NOON + 3 * 3600_000);
  appended = 0;
  removed = 0;
  const data = new Map();
  storage = { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
  globalThis.document = { createElement: () => ({ dataset: {}, remove: () => removed++ }), head: { append: () => appended++ } };
  globalThis.window = { localStorage: storage };
});
afterEach(() => {
  effectCleanups.splice(0).forEach((fn) => fn());
  seeds = [];
  mock.restoreAll();
  delete globalThis.document;
  delete globalThis.window;
});

/** A Buzz with one telemetry store. `held` is what the session holds now; `push` changes it and tells whoever subscribed. */
function fakeBuzz({ agentActivity = true, tabs = true, status = "ready", names = [], types = [], media } = {}) {
  const log = { activated: 0, released: 0, subscribed: 0, unsubscribed: 0 };
  const held = { status: "listening", records: [], turns: [] };
  const watchers = new Set();
  const activity = {
    activate: () => (log.activated++, () => void log.released++),
    snapshot: () => held,
    subscribe: (listener) => (log.subscribed++, watchers.add(listener), () => (log.unsubscribed++, watchers.delete(listener))),
  };
  const baseSession = agentActivity === true ? { agentActivity: activity } : agentActivity === false ? {} : { agentActivity };
  const session = media ? { ...baseSession, media } : baseSession;
  const relayListeners = new Set();
  const connection = { status, session, scope: "community-a", viewer: "ef".repeat(32), origin: "wss://relay.example" };
  const opened = [];
  const registered = { tabs: [], pages: [] };
  const cleanups = [];
  const ctx = {
    react: fakeReact,
    effect: (fn) => void cleanups.push(fn()),
    relay: { snapshot: () => connection, subscribe: (listener) => (relayListeners.add(listener), () => relayListeners.delete(listener)) },
    agents: {
      subscribe: () => () => {},
      snapshot: () => ({ agents: names, running: [] }),
      types: () => types,
      ...(tabs ? { registerTab: (tab) => registered.tabs.push(tab) } : {}),
    },
    pages: { register: (page) => registered.pages.push(page) },
    navigation: { open: async (target, options) => (opened.push([target, options]), { status: "opened" }) },
  };
  return {
    ctx,
    log,
    registered,
    held,
    connection,
    opened,
    push(records, turns = [], statusNow = "listening") {
      held.records = records;
      held.turns = turns;
      held.status = statusNow;
      watchers.forEach((watch) => watch());
    },
    relayChanged: () => relayListeners.forEach((listener) => listener()),
    dispose: () => cleanups.splice(0).forEach((cleanup) => cleanup?.()),
  };
}
const page = (buzz, props = {}) => buzz.registered.pages[0].component(props);
const tab = (buzz, agent = AGENT) => buzz.registered.tabs[0].component({ agent: { pubkey: agent, name: "Scout" } });

test("it declares what it needs, registers a Stats tab and one consolidated Agent fleet page, and adds one style that it removes again", () => {
  assert.deepEqual(plugin.inject, ["react", "relay", "agents", "pages", "navigation"]);
  const buzz = fakeBuzz();
  plugin.apply(buzz.ctx);
  assert.deepEqual(buzz.registered.tabs.map((entry) => [entry.id, entry.title]), [["stats", "Stats"]]);
  assert.equal(buzz.registered.tabs[0].when, undefined, "shown for every agent Buzz gives a tab to");
  assert.deepEqual(buzz.registered.pages.map((entry) => [entry.id, entry.title, entry.primary, entry.layout]), [
    ["fleet", "Agent fleet", true, "workspace"],
  ]);
  assert.equal(appended, 1);
  buzz.dispose();
  assert.equal(removed, 1);
});

test("the telemetry lease is taken once, and given back with its subscription when the plugin goes", () => {
  const buzz = fakeBuzz();
  plugin.apply(buzz.ctx);
  assert.deepEqual([buzz.log.activated, buzz.log.subscribed], [1, 1]);
  buzz.relayChanged();
  assert.deepEqual([buzz.log.activated, buzz.log.subscribed], [1, 1], "the same session is not leased twice");
  buzz.dispose();
  assert.deepEqual([buzz.log.released, buzz.log.unsubscribed], [1, 1]);
});

test("a new session gets a new lease and the old one is given back; no session, no lease", () => {
  const buzz = fakeBuzz();
  plugin.apply(buzz.ctx);
  const next = { agentActivity: { activate: () => (buzz.log.activated++, () => void buzz.log.released++), snapshot: () => ({ status: "connecting", records: [], turns: [] }), subscribe: () => () => {} } };
  buzz.connection.session = next;
  buzz.relayChanged();
  assert.deepEqual([buzz.log.activated, buzz.log.released, buzz.log.unsubscribed], [2, 1, 1]);
  buzz.connection.status = "connecting";
  buzz.connection.session = undefined;
  buzz.relayChanged();
  assert.equal(buzz.log.released, 2);
  assert.match(text(page(buzz)), /Connecting/);
  buzz.dispose();
  assert.equal(buzz.log.released, 2, "nothing is given back twice");
});

test("a Buzz that does not share the telemetry gets a plain message, not an error", () => {
  for (const agentActivity of [false, { snapshot: () => ({}) }, { activate: 5, snapshot: () => ({}), subscribe: () => () => {} }, { activate: () => () => {}, snapshot: () => ({}) }]) {
    const buzz = fakeBuzz({ agentActivity });
    assert.doesNotThrow(() => plugin.apply(buzz.ctx));
    assert.match(text(page(buzz)), /This version of Buzz does not share agent telemetry with plugins/);
    assert.match(text(tab(buzz)), /This version of Buzz does not share agent telemetry/);
    buzz.dispose();
  }
});

test("when Buzz itself says the telemetry is unavailable, the page says that, not that the plugin is unsupported", () => {
  const buzz = fakeBuzz();
  plugin.apply(buzz.ctx);
  buzz.push([], [], "unavailable");
  const shown = text(page(buzz));
  assert.match(shown, /Buzz is not offering agent telemetry for this community right now/);
  assert.doesNotMatch(shown, /This version of Buzz/);
  assert.equal(find(page(buzz), (node) => node.props?.["data-state"] === "unavailable") !== undefined, true);
  buzz.dispose();
});

test("an older Buzz with no tabs still gets the consolidated fleet page", () => {
  const buzz = fakeBuzz({ tabs: false });
  assert.doesNotThrow(() => plugin.apply(buzz.ctx));
  assert.equal(buzz.registered.tabs.length, 0);
  assert.equal(buzz.registered.pages.length, 1);
  assert.equal(buzz.registered.pages[0].id, "fleet");
});

test("the consolidated fleet page lists agents by name with their model, commands, and live task, busy first", () => {
  const buzz = fakeBuzz({
    names: [{ pubkey: AGENT, name: "Scout", place: "here", type: "buzz.goose/goose", config: { model: "spark-glm-nothink" } }],
  });
  plugin.apply(buzz.ctx);
  const now = Date.now();
  const at = (offset) => new Date(now + offset).toISOString();
  const ev = (kind, turnId, offset, extra = {}) => ({ kind, turnId, seq: 1, channelId: "room", timestamp: at(offset), ...extra });
  const records = [
    frame(ev("turn_started", "t1", -5 * MIN, { startedAt: at(-5 * MIN) })),
    frame(ev("acp_read", "t1", -4 * MIN, { payload: { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "Bash", kind: "execute", rawInput: { command: "npm test" } } } } })),
    frame(ev("turn_started", "z1", -10 * MIN, { startedAt: at(-10 * MIN) }), OTHER),
    frame(ev("turn_completed", "z1", -9 * MIN), OTHER),
  ];
  buzz.push(records, [{ agent: AGENT, turnId: "t1", state: "working" }]);
  const rows = text(page(buzz));
  assert.match(rows, /Scout/);
  assert.match(rows, /spark-glm-nothink/, "configured underlying model is shown on the fleet overview");
  assert.match(rows, /Goose/, "clean harness label is shown");
  assert.match(rows, new RegExp(`Agent ${OTHER.slice(0, 8)}`), "an agent Buzz does not name is shown by its key");
  assert.ok(rows.indexOf("Scout") < rows.indexOf(`Agent ${OTHER.slice(0, 8)}`), "the busy one first");
  assert.match(rows, /Working/);
  assert.match(rows, /Bash · npm\b/);
  assert.doesNotMatch(rows, /npm test/, "the arguments of a command are never shown");
  assert.match(rows, /1 turn/);
  assert.match(rows, /1 cmds/);
  assert.match(rows, /Idle/);
  assert.match(rows, /Listening to your agents/);
  assert.match(rows, /never sent anywhere/);
  buzz.dispose();
});

test("nothing from a command's arguments or settings reaches the page, however the command is written", () => {
  const buzz = fakeBuzz();
  plugin.apply(buzz.ctx);
  const now = Date.now();
  const at = (offset) => new Date(now + offset).toISOString();
  const call = (id, offset, command) => frame({ kind: "acp_read", turnId: "t1", seq: 3, timestamp: at(offset), payload: { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: id, title: "buzz-dev-mcp__shell", kind: "other", rawInput: { command } } } } });
  const records = [frame({ kind: "turn_started", turnId: "t1", seq: 1, timestamp: at(-MIN), startedAt: at(-MIN) })];
  const hidden = [
    ['API_KEY="s3cr3t value" make test', /s3cr3t|value|make/],
    ['FOO="a b c" npm test', /\bb\b|\bc\b|npm/],
    ["A=$(cat /etc/secret) go test", /secret|cat|\bgo\b/],
    ["--token=abc", /token|abc/],
    ["deploy --password hunter2", /hunter2|password/],
  ];
  hidden.forEach(([command, pattern], index) => {
    records.push(call(`c${index}`, -1000 + index, command));
    buzz.push([...records], [{ agent: AGENT, turnId: "t1", state: "working" }]);
    const doing = text(find(page(buzz), (node) => node.props?.className === "megatech-fleet__doing"));
    assert.match(doing, /^Command/, command);
    assert.doesNotMatch(doing.replace(/^Command/, ""), pattern, `${command} reached the page as: ${doing}`);
    assert.doesNotMatch(text(page(buzz)), /s3cr3t|hunter2|\/etc\/secret|--token/, command);
  });
  buzz.dispose();
});

test("the tab shows one agent's numbers, an empty message for one that has not reported, and the model and context when known", () => {
  const buzz = fakeBuzz();
  plugin.apply(buzz.ctx);
  assert.match(text(tab(buzz)), /Nothing seen from this agent yet/);
  const now = Date.now();
  const at = (offset) => new Date(now + offset).toISOString();
  buzz.push([
    frame({ kind: "turn_started", turnId: "t1", seq: 1, timestamp: at(-2 * MIN), startedAt: at(-2 * MIN) }),
    frame({ kind: "session_config_captured", turnId: "t1", seq: 2, timestamp: at(-2 * MIN + 1), payload: { configOptions: [{ category: "model", currentValue: "m1", options: [{ value: "m1", name: "Model One" }] }] } }),
    frame({ kind: "acp_read", turnId: "t1", seq: 3, timestamp: at(-MIN), payload: { method: "session/update", params: { update: { sessionUpdate: "usage_update", used: 50_000, size: 200_000 } } } }),
    frame({ kind: "turn_completed", turnId: "t1", seq: 4, timestamp: at(-MIN) }),
  ]);
  const shown = text(tab(buzz));
  assert.match(shown, /Turns today 1/);
  assert.match(shown, /Time working 1m 00s/);
  assert.match(shown, /Model Model One/);
  assert.match(shown, /Context window used 25% of 200,000/);
  assert.doesNotMatch(shown, /Doing now/, "idle agents show no task");
  assert.match(text(tab(buzz, OTHER)), /Nothing seen from this agent yet/);
  buzz.dispose();
});

test("an interrupted connection is said, and a leftover task of an ended turn is not shown", () => {
  const buzz = fakeBuzz();
  plugin.apply(buzz.ctx);
  const now = Date.now();
  const at = (offset) => new Date(now + offset).toISOString();
  buzz.push([frame({ kind: "turn_started", turnId: "t1", seq: 1, timestamp: at(-MIN), startedAt: at(-MIN) }), frame({ kind: "acp_read", turnId: "t1", seq: 2, timestamp: at(-MIN + 1), payload: { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "c", title: "Stale thing" } } } })], [], "interrupted");
  const shown = text(page(buzz));
  assert.match(shown, /interrupted/);
  assert.doesNotMatch(shown, /Stale thing/);
  assert.equal(find(page(buzz), (node) => node.props?.["data-state"] === "interrupted") !== undefined, true);
  buzz.dispose();
});

test("disabling the plugin saves the day's tally and gives everything back", () => {
  const buzz = fakeBuzz();
  plugin.apply(buzz.ctx);
  const now = Date.now();
  buzz.push([frame({ kind: "turn_started", turnId: "t1", seq: 1, timestamp: new Date(now - MIN).toISOString() })]);
  assert.equal(storage.data.size, 0, "saved after a moment, not on every frame");
  buzz.dispose();
  assert.deepEqual([...storage.data.keys()], [`${plugin.STORAGE_KEY}:community-a`]);
  assert.deepEqual([buzz.log.released, buzz.log.unsubscribed, removed], [1, 1, 1]);
  const again = fakeBuzz();
  plugin.apply(again.ctx);
  assert.match(text(tab(again)), /Turns today 1/, "enabled again, the tally is there");
  again.dispose();
});

test("storage that is blocked does not stop the plugin from starting", () => {
  Object.defineProperty(globalThis.window, "localStorage", { get: () => { throw new Error("blocked"); } });
  const buzz = fakeBuzz();
  assert.doesNotThrow(() => plugin.apply(buzz.ctx));
  assert.doesNotThrow(() => buzz.dispose());
});

test("the fleet page lists every agent with its state, medium, last result and summary, failed first", () => {
  const buzz = fakeBuzz({ names: [{ pubkey: AGENT, name: "Scout", place: "elsewhere" }, { pubkey: OTHER, name: "Quiet", place: "here" }] });
  plugin.apply(buzz.ctx);
  const fleetPage = () => buzz.registered.pages.find((entry) => entry.id === "fleet").component({});
  const now = Date.now();
  const at = (offset) => new Date(now + offset).toISOString();
  const dash = (extra) => ({ v: 1, host: "host-a", medium: "channel", channelName: "general", result: "ok", summary: "", tools: 1, workMs: MIN, ...extra });
  const ev = (kind, turnId, offset, extra = {}) => ({ kind, turnId, seq: 1, channelId: "0b6f2c1e-4a7d-4e2b-9c3f-1d2e3f4a5b6c", timestamp: at(offset), ...extra });
  buzz.push([
    frame(ev("turn_started", "t1", -3 * MIN, { startedAt: at(-3 * MIN) })),
    frame(ev("turn_error", "t1", -2 * MIN, { payload: { error: "API Error: 429", dash: dash({ result: "fail", errorClass: "gateway_429", medium: "dm" }) } })),
    frame(ev("turn_started", "t2", -MIN, { startedAt: at(-MIN) })),
    frame(ev("turn_completed", "t2", -30_000, { payload: { outcome: "completed", dash: dash({ summary: "Answered the runbook question" }) } }), OTHER),
  ]);
  const shown = text(fleetPage());
  assert.match(shown, /Agent fleet/);
  assert.match(shown, /Scout/);
  assert.match(shown, /host-a/);
  assert.match(shown, /Failed/);
  assert.match(shown, /Fail · gateway 429/);
  assert.match(shown, /Answered the runbook question/);
  assert.match(shown, /#general/);
  assert.match(shown, /Turns per hour/);
  assert.ok(shown.indexOf("Scout") < shown.indexOf("Quiet"), "the failed agent comes first");
  assert.doesNotMatch(shown, /API Error/, "the error text is for the detail page only");
  buzz.dispose();
});

test("the fleet page names this device for agents running here, and restores the last chosen filter", () => {
  const buzz = fakeBuzz({ names: [{ pubkey: AGENT, name: "Scout", place: "here" }, { pubkey: OTHER, name: "Far", place: "elsewhere" }] });
  window.localStorage.setItem(`${plugin.PLUGIN_ID}:fleet-filters`, JSON.stringify({ host: "host-b", medium: undefined, failedOnly: false }));
  plugin.apply(buzz.ctx);
  const fleetPage = () => buzz.registered.pages.find((entry) => entry.id === "fleet").component({});
  const now = Date.now();
  const at = (offset) => new Date(now + offset).toISOString();
  const end = (turnId, host) => ({ kind: "turn_completed", turnId, seq: 1, channelId: null, timestamp: at(-MIN), payload: { outcome: "completed", dash: { v: 1, host, medium: "job", result: "ok", summary: "" } } });
  buzz.push([frame(end("t1", "host-a")), frame(end("u1", "host-b"), OTHER)]);
  const shown = text(fleetPage());
  assert.match(shown, /host-b/);
  assert.doesNotMatch(shown, /Scout/, "the saved host filter hides the agent on this device");
  window.localStorage.setItem(`${plugin.PLUGIN_ID}:fleet-filters`, "{}");
  const all = text(fleetPage());
  assert.match(all, /this device · host-a/);
  assert.match(all, /Scout/);
  buzz.dispose();
});

test("a saved host filter no agent has any more is dropped and the fleet stays visible; medium and failed-only are kept", async () => {
  const buzz = fakeBuzz({ names: [{ pubkey: AGENT, name: "Scout", place: "elsewhere" }] });
  const key = `${plugin.PLUGIN_ID}:fleet-filters`;
  window.localStorage.setItem(key, JSON.stringify({ host: "old-name", medium: "job", failedOnly: false }));
  plugin.apply(buzz.ctx);
  const fleetPage = () => buzz.registered.pages.find((entry) => entry.id === "fleet").component({});
  const now = Date.now();
  buzz.push([frame({ kind: "turn_completed", turnId: "t1", seq: 1, channelId: null, timestamp: new Date(now - MIN).toISOString(), payload: { outcome: "completed", dash: { v: 1, host: "new-name", medium: "job", result: "ok", summary: "" } } })]);
  await new Promise((resolve) => setImmediate(resolve));
  const shown = text(fleetPage());
  assert.match(shown, /Scout/, "not hidden by a filter with no chip");
  assert.doesNotMatch(shown, /No agent matches/);
  assert.deepEqual(JSON.parse(window.localStorage.getItem(key)), { medium: "job", failedOnly: false });
  buzz.dispose();
});

test("a saved host filter is kept while no rows have loaded yet", () => {
  const buzz = fakeBuzz({ names: [{ pubkey: AGENT, name: "Scout", place: "elsewhere" }] });
  const key = `${plugin.PLUGIN_ID}:fleet-filters`;
  window.localStorage.setItem(key, JSON.stringify({ host: "host-a", failedOnly: false }));
  plugin.apply(buzz.ctx);
  buzz.registered.pages.find((entry) => entry.id === "fleet").component({});
  assert.equal(JSON.parse(window.localStorage.getItem(key)).host, "host-a");
  buzz.dispose();
});

test("an agent's detail: the tools count is a button, the conversation opens through Buzz, and a search lists calls of several turns", async () => {
  const buzz = fakeBuzz({ names: [{ pubkey: AGENT, name: "Scout", place: "here", type: "buzz.codex/codex", config: { model: "gpt-6-astra" } }] });
  plugin.apply(buzz.ctx);
  const now = Date.now();
  const at = (offset) => new Date(now + offset).toISOString();
  const cid = "0b6f2c1e-4a7d-4e2b-9c3f-1d2e3f4a5b6c";
  const root = "12".repeat(32);
  const ev = (kind, turnId, offset, extra = {}) => ({ kind, turnId, seq: 1, channelId: cid, timestamp: at(offset), ...extra });
  const call = (turnId, offset, id, command) => frame(ev("acp_read", turnId, offset, { payload: { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: id, title: "Bash", kind: "execute", rawInput: { command } } } } }));
  buzz.push([
    frame(ev("turn_started", "t1", -10 * MIN, { startedAt: at(-10 * MIN), payload: { threadRootEventId: root } })),
    call("t1", -9 * MIN, "a", "git status"),
    frame(ev("turn_completed", "t1", -8 * MIN, { payload: { outcome: "completed", dash: { v: 1, tools: 1, result: "ok" } } })),
    frame(ev("turn_started", "t2", -5 * MIN, { startedAt: at(-5 * MIN), payload: { threadRootEventId: root } })),
    call("t2", -4 * MIN, "b", "git log --all"),
    call("t2", -4 * MIN + 1, "c", "npm test"),
    frame(ev("turn_completed", "t2", -3 * MIN, { payload: { outcome: "completed" } })),
  ]);
  const detail = page(buzz, { initialAgent: AGENT, initialTab: "turns", initialOpen: `${AGENT}:t2` });
  const shown = text(detail);
  assert.match(shown, /gpt-6-astra/);
  assert.match(shown, /Harness: Codex/);
  const tools = find(detail, (node) => node.props?.["data-tools"] === `${AGENT}:t2`);
  assert.equal(tools.type, "button");
  assert.equal(text(tools), "2 tools");
  assert.equal(find(detail, (node) => node.props?.["data-tools"] === `${AGENT}:t1`).children.join(""), "1 tool");
  assert.equal(find(detail, (node) => typeof node.props?.href === "string"), undefined, "no anchor: a plugin page never navigates the window");
  const open = find(detail, (node) => node.type === "button" && text(node) === "Open conversation");
  open.props.onClick();
  await Promise.resolve();
  assert.deepEqual(buzz.opened, [[{ version: 1, kind: "conversation", scope: { viewer: "ef".repeat(32), communityOrigin: "wss://relay.example" }, channelId: cid, messageId: root, threadRootId: root }, { focus: "preserve" }]]);
  // In the Tool calls tab, searching "git" matches one call in each of two turns.
  const callsTab = page(buzz, { initialAgent: AGENT, initialTab: "calls", initialQuery: "git" });
  const hits = find(callsTab, (node) => node.props?.className === "megatech-fleet__calls megatech-fleet__hits");
  assert.equal(hits.children.flat().length, 2, "git matches one call in each of two turns");
  // With an empty search query, recent calls are shown immediately.
  const defaultCalls = page(buzz, { initialAgent: AGENT, initialTab: "calls", initialQuery: "" });
  const recentHits = find(defaultCalls, (node) => node.props?.className === "megatech-fleet__calls megatech-fleet__hits");
  assert.equal(recentHits.children.flat().length, 3, "empty search lists recent tool calls");
  assert.doesNotMatch(shown, /git status|--all|npm test/, "never the arguments");
  assert.doesNotMatch(shown, /shown only for turns seen since Buzz opened/);
  buzz.dispose();
});

test("the running turn's calls are listed once, under Live turn; its row in Turns points there", () => {
  const buzz = fakeBuzz({ names: [{ pubkey: AGENT, name: "Scout", place: "here" }] });
  plugin.apply(buzz.ctx);
  const now = Date.now();
  const at = (offset) => new Date(now + offset).toISOString();
  buzz.push(
    [
      frame({ kind: "turn_started", turnId: "t1", seq: 1, channelId: null, timestamp: at(-MIN), startedAt: at(-MIN) }),
      frame({ kind: "acp_read", turnId: "t1", seq: 2, timestamp: at(-30_000), payload: { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "Bash", kind: "execute", rawInput: { command: "git status" } } } } }),
    ],
    [{ agent: AGENT, turnId: "t1", state: "working" }],
  );
  const detail = page(buzz, { initialAgent: AGENT, initialTab: "turns", initialOpen: `${AGENT}:t1` });
  const shown = text(detail);
  assert.equal(shown.match(/Live turn/g).length, 2, "the heading, and the pointer in the turn's row");
  assert.match(shown, /In progress, see Live turn\./);
  const callRows = (node) => (!node || typeof node !== "object" ? 0 : Array.isArray(node) ? node.reduce((n, child) => n + callRows(child), 0) : (node.type === "li" && node.props?.["data-status"] ? 1 : 0) + callRows(node.children));
  assert.equal(callRows(detail), 1, "the call is listed once");
  buzz.dispose();
});

test("an older concurrent running turn keeps its own calls when opened", () => {
  const buzz = fakeBuzz({ names: [{ pubkey: AGENT, name: "Scout", place: "here" }] });
  plugin.apply(buzz.ctx);
  const now = Date.now();
  const at = (offset) => new Date(now + offset).toISOString();
  buzz.push(
    [
      frame({ kind: "turn_started", turnId: "t1", seq: 1, channelId: null, timestamp: at(-MIN), startedAt: at(-MIN) }),
      frame({ kind: "acp_read", turnId: "t1", seq: 2, timestamp: at(-30_000), payload: { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "Bash", kind: "execute", rawInput: { command: "git status" } } } } }),
      frame({ kind: "turn_started", turnId: "t2", seq: 1, channelId: null, timestamp: at(-10_000), startedAt: at(-10_000) }),
    ],
    [{ agent: AGENT, turnId: "t2", state: "working" }, { agent: AGENT, turnId: "t1", state: "working" }],
  );
  const detail = page(buzz, { initialAgent: AGENT, initialTab: "turns", initialOpen: `${AGENT}:t1` });
  const shown = text(detail);
  assert.equal(shown.match(/Live turn/g).length, 1);
  assert.doesNotMatch(shown, /In progress, see Live turn\./);
  const callRows = (node) => (!node || typeof node !== "object" ? 0 : Array.isArray(node) ? node.reduce((n, child) => n + callRows(child), 0) : (node.type === "li" && node.props?.["data-status"] ? 1 : 0) + callRows(node.children));
  assert.equal(callRows(detail), 1, "the call is listed once");
  buzz.dispose();
});

test("an opened turn shows what its frames said, and the Metrics tab shows today and seven days", () => {
  const buzz = fakeBuzz({ names: [{ pubkey: AGENT, name: "Scout", place: "here" }] });
  plugin.apply(buzz.ctx);
  const now = Date.now();
  const at = (offset) => new Date(now + offset).toISOString();
  const d = { v: 1, medium: "job", result: "fail", errorClass: "gateway_429", summary: "Tried the deploy", tools: 3, model: "claude-opus-5-5", tokIn: 12000, tokOut: 400, tokCacheRead: 9000, tokCacheWrite: 0, posts: 2, retries: 3, rateLimited: 2 };
  buzz.push([
    frame({ kind: "turn_started", turnId: "t1", seq: 1, channelId: null, timestamp: at(-5 * MIN), startedAt: at(-5 * MIN) }),
    frame({ kind: "turn_error", turnId: "t1", seq: 2, channelId: null, timestamp: at(-3 * MIN), payload: { error: "API Error: 429 too many requests", dash: d } }),
  ]);
  const turnsShown = text(page(buzz, { initialAgent: AGENT, initialTab: "turns", initialOpen: `${AGENT}:t1` }));
  for (const part of [/Model claude-opus-5-5/, /Tokens in 12,000/, /Tokens out 400/, /Cache read \/ write 9,000 \/ 0/, /Messages posted 2/, /Retried model calls 3 \(2 rate limited\)/, /Duration 2m 00s/, /Fail · gateway 429/, /API Error: 429 too many requests/, /Summary Tried the deploy/]) assert.match(turnsShown, part);
  const metricsShown = text(page(buzz, { initialAgent: AGENT, initialTab: "metrics" }));
  for (const part of [/Turns 1 1/, /Fail rate 100% 100%/, /Tool calls per turn 3\.0 3\.0/, /Gateway errors 1 1/, /Tokens in \/ out 12,000 \/ 400/]) assert.match(metricsShown, part);
  const failTabShown = text(page(buzz, { initialAgent: AGENT, initialTab: "failures" }));
  assert.match(failTabShown, /Fail · gateway 429/);
  buzz.dispose();
});

test("avatars resolve through session.media when available, and fall back to initials instead of broken images", () => {
  const buzz = fakeBuzz({
    names: [
      { pubkey: AGENT, name: "Opus", place: "here", picture: "https://buzz.pagodatechnology.com/media/abc.png" },
      { pubkey: OTHER, name: "NoAuth", place: "here", picture: "https://buzz.pagodatechnology.com/media/private.png" },
    ],
    media: (url, size) => (url.includes("abc") ? `buzz-media://signed/${size}/abc.thumb.jpg` : undefined),
  });
  plugin.apply(buzz.ctx);
  const tree = page(buzz);
  const opusImg = find(tree, (n) => n.type === "img" && n.props?.src === "buzz-media://signed/small/abc.thumb.jpg");
  assert.ok(opusImg, "relay media avatar is resolved through session.media(url, 'small')");
  assert.equal(typeof opusImg.props.onError, "function", "img has onError fallback handler");
  const rawImg = find(tree, (n) => n.type === "img" && n.props?.src?.includes("private.png"));
  assert.equal(rawImg, undefined, "unresolvable relay media falls back to initials rather than broken <img>");
  buzz.dispose();
});

test("buffered startup telemetry does not erase a host filter while disk is loading", async () => {
  const buzz = fakeBuzz({ names: [{ pubkey: AGENT, name: "Scout", place: "elsewhere" }] });
  const key = `${plugin.PLUGIN_ID}:fleet-filters`;
  window.localStorage.setItem(key, JSON.stringify({ host: "host-a", failedOnly: false }));
  buzz.held.records = [frame(started("startup", 0))];
  plugin.apply(buzz.ctx);
  buzz.registered.pages.find((entry) => entry.id === "fleet").component({});
  assert.equal(JSON.parse(window.localStorage.getItem(key)).host, "host-a");
  buzz.dispose();
});
