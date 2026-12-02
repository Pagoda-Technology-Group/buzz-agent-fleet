// The fleet: turn rows from the dashboard fields a bridge adds to a turn's end, the agent states and the day at a glance, and that the
// rows kept on disk hold no tool arguments.
import test from "node:test";
import assert from "node:assert/strict";
import { agentStats, emptyState, foldItem } from "../plugin.js";
import { DOWN_AFTER_MS, FLEET_KEEP_MS, FLEET_MAX_ROWS, CALLS_KEEP_MS, CALLS_KEEP_TURNS, activityStrip, agentMetrics, conversationTarget, createFleetDisk, createFleetStore, fleetRow, foldFleet, formatCallDuration, formatCompactNumber, formatHarness, formatTurnTime, mediumLabel, parseRow, pruneCalls, pruneFleet, readDash, recentCalls, resolveAgentModel, resolveAvatarUrl, searchCalls, sortFleet, turnsPerHour } from "../plugin.js";
import { AGENT, NOON, OTHER, event, frame, started, toolCall, toolUpdate } from "./helpers.mjs";

const MIN = 60_000;
const NOW = NOON + 3 * 3600_000;
const ROOT = "e".repeat(64);
const dash = (extra = {}) => ({ v: 1, host: "host-a", medium: "channel", channelName: "general", result: "ok", summary: "", tools: 2, workMs: 60_000, ...extra });
const end = (turnId, offset, d = dash(), kind = "turn_completed", payload = {}) => event(kind, turnId, offset, { payload: { outcome: "completed", ...payload, dash: d } });
const foldAll = (items, agent = AGENT) => {
  const rows = new Map();
  const live = {};
  for (const item of items) foldFleet(rows, live, agent, item, NOW);
  return { rows, live };
};

test("two ends of one turn fold to one row: the first sets the end and result, the second only adds its summary", () => {
  const first = end("t1", 2 * MIN);
  const second = end("t1", 2 * MIN, dash({ summary: "Deployed the reviewed bridge build" }));
  const { rows } = foldAll([started("t1", 0), first, second]);
  assert.equal(rows.size, 1);
  const row = rows.get(`${AGENT}:t1`);
  assert.equal(row.e, NOON + 2 * MIN);
  assert.equal(row.r, "ok");
  assert.equal(row.sum, "Deployed the reviewed bridge build");
  assert.equal(row.m, "channel");
  assert.equal(row.ch, "general");
  assert.equal(row.h, "host-a");
  // Seen again, nothing changes; a later end never reopens or rewrites the result.
  assert.equal(foldFleet(rows, {}, AGENT, second, NOW), false);
  foldFleet(rows, {}, AGENT, end("t1", 9 * MIN, dash({ result: "fail", summary: "Other words" })), NOW);
  assert.equal(row.e, NOON + 2 * MIN);
  assert.equal(row.r, "ok");
  assert.equal(row.sum, "Deployed the reviewed bridge build");
});

test("a failed turn keeps its error class and its error text (bounded) on the row, for its expanded line", () => {
  const { rows, live } = foldAll([started("t1", 0), end("t1", MIN, dash({ result: "fail", errorClass: "gateway_429" }), "turn_error", { error: "API Error: 429 cooldown" })]);
  const row = rows.get(`${AGENT}:t1`);
  assert.equal(row.r, "fail");
  assert.equal(row.x, "gateway_429");
  assert.equal(live[AGENT].error.text, "API Error: 429 cooldown");
  assert.equal(row.err, "API Error: 429 cooldown");
  const long = foldAll([started("t9", 0), end("t9", MIN, dash({ result: "fail" }), "turn_error", { error: "x".repeat(5000) })]).rows;
  assert.equal(long.get(`${AGENT}:t9`).err.length, 2000);
  // Without dashboard fields a turn_error still fails, and an agent_panic is a harness exit.
  const bare = foldAll([event("turn_error", "t2", 0, { payload: { error: "boom" } }), event("agent_panic", "t3", 0, { payload: {} })]).rows;
  assert.deepEqual([bare.get(`${AGENT}:t2`).r, bare.get(`${AGENT}:t2`).x], ["fail", "other"]);
  assert.deepEqual([bare.get(`${AGENT}:t3`).r, bare.get(`${AGENT}:t3`).x], ["fail", "harness_exit"]);
});

test("the dashboard fields are read only when known and bounded", () => {
  assert.equal(readDash({ dash: { v: 2, medium: "dm" } }), undefined);
  assert.equal(readDash({}), undefined);
  const d = readDash({ dash: { v: 1, medium: "carrier pigeon", result: "maybe", errorClass: "Bad Class!", summary: "x".repeat(500), channelName: "y".repeat(101), tools: -3, host: 7 } });
  assert.deepEqual(Object.keys(d), ["sum"]);
  assert.equal(d.sum.length, 80);
  // A DM or a job has no channel name, whatever the frame says.
  assert.equal(readDash({ dash: { v: 1, medium: "dm", channelName: "secret-room" } }).ch, undefined);
});

test("tool calls are kept on the turn's row with a one-line detail and a failed call's error, never their arguments", () => {
  const { rows } = foldAll([
    started("t1", 0),
    toolCall("t1", 10_000, "c1", { title: "Bash", kind: "execute", rawInput: { command: "curl -H 'Authorization: Bearer sk-live-secret' https://x" } }),
    toolUpdate("t1", 20_000, "c1", { status: "completed" }),
    toolCall("t1", 30_000, "c2", { title: "Bash", kind: "execute", rawInput: { command: "git push --force" } }),
    toolUpdate("t1", 31_000, "c2", { status: "failed", content: [{ type: "content", content: { type: "text", text: "fatal: remote rejected\n" + "x".repeat(1000) } }] }),
  ]);
  const row = rows.get(`${AGENT}:t1`);
  const [first, second] = row.c;
  assert.deepEqual([first.title, first.detail, first.status, first.e - first.s], ["Bash", "curl", "completed", 10_000]);
  assert.deepEqual([second.detail, second.status], ["git", "failed"]);
  assert.match(second.err, /^fatal: remote rejected x/);
  assert.equal(second.err.length, 300);
  assert.doesNotMatch(JSON.stringify(row), /sk-live|Bearer|https|--force/);
  // What is written is what is read back.
  assert.deepEqual(parseRow(JSON.parse(JSON.stringify(row))).c, row.c);
});

test("a turn keeps at most 200 calls, and the same update twice changes nothing", () => {
  const items = [started("t1", 0)];
  for (let i = 0; i < 205; i++) items.push(toolCall("t1", 1000 + i, `c${i}`));
  const { rows, live } = foldAll(items);
  assert.equal(rows.get(`${AGENT}:t1`).c.length, 200);
  assert.equal(foldFleet(rows, live, AGENT, toolCall("t1", 1000, "c0"), NOW), false);
  assert.equal(foldFleet(rows, live, AGENT, toolUpdate("t1", 2000, "c0", { status: "completed" }), NOW), true);
});

test("calls are dropped from turns older than two days that are not among their agent's last 50; the turns stay", () => {
  const rows = new Map();
  const add = (agent, i, at) => rows.set(`${agent}:t${i}`, { k: `${agent}:t${i}`, a: agent, t: `t${i}`, s: at, e: at, c: [{ id: "c", s: at, title: "Bash" }] });
  // 60 old turns: the newest 50 keep their calls.
  for (let i = 0; i < 60; i++) add(AGENT, i, NOW - CALLS_KEEP_MS - (i + 1) * MIN);
  // 70 recent turns of another agent: all are under two days old, so all keep their calls.
  for (let i = 0; i < 70; i++) add(OTHER, i, NOW - (i + 1) * MIN);
  const changed = pruneCalls(rows, NOW);
  assert.equal(changed.length, 60 - CALLS_KEEP_TURNS);
  assert.equal(rows.size, 130);
  assert.ok(rows.get(`${AGENT}:t49`).c && !rows.get(`${AGENT}:t50`).c);
  assert.equal([...rows.values()].filter((row) => row.a === OTHER && row.c).length, 70);
  assert.deepEqual(pruneCalls(rows, NOW), []);
});

test("newer turns without calls count toward the last 50: they do not keep an old turn's calls alive", () => {
  const rows = new Map();
  const old = NOW - CALLS_KEEP_MS - 60 * MIN;
  rows.set(`${AGENT}:old`, { k: `${AGENT}:old`, a: AGENT, t: "old", s: old, e: old, c: [{ id: "c", s: old, title: "Bash" }] });
  for (let i = 0; i < CALLS_KEEP_TURNS; i++) rows.set(`${AGENT}:n${i}`, { k: `${AGENT}:n${i}`, a: AGENT, t: `n${i}`, s: old + (i + 1) * MIN, e: old + (i + 1) * MIN });
  assert.deepEqual(pruneCalls(rows, NOW), [`${AGENT}:old`]);
  assert.equal(rows.get(`${AGENT}:old`).c, undefined);
  assert.ok(rows.has(`${AGENT}:old`), "the turn stays");
});

test("a search finds calls across turns by tool name, detail or error, newest first", () => {
  const { rows } = foldAll([
    started("t1", 0),
    toolCall("t1", 1000, "a", { title: "Bash", rawInput: { command: "git status" } }),
    toolCall("t1", 2000, "b", { title: "Read file", rawInput: { path: "/repo/README.md" } }),
    started("t2", MIN),
    toolCall("t2", MIN + 1000, "c", { title: "Bash", rawInput: { command: "git log" } }),
    toolCall("t2", MIN + 2000, "d", { title: "Bash", rawInput: { command: "npm test" } }),
    toolUpdate("t2", MIN + 3000, "d", { status: "failed", content: [{ type: "text", text: "Cannot find module 'git-url-parse'" }] }),
  ]);
  const hits = searchCalls(rows, AGENT, "GIT");
  assert.deepEqual(hits.map((hit) => hit.call.id), ["d", "c", "a"]);
  assert.deepEqual([...new Set(hits.map((hit) => hit.turn.t))], ["t2", "t1"]);
  assert.deepEqual(searchCalls(rows, AGENT, "readme").map((hit) => hit.call.id), ["b"]);
  assert.deepEqual(searchCalls(rows, OTHER, "git"), []);
});

test("an empty search lists nothing and reads no row", () => {
  let reads = 0;
  const rows = { values: () => (reads++, [][Symbol.iterator]()) };
  assert.deepEqual(searchCalls(rows, AGENT, ""), []);
  assert.deepEqual(searchCalls(rows, AGENT, "   "), []);
  assert.deepEqual(searchCalls(rows, AGENT, undefined), []);
  assert.equal(reads, 0);
});

test("a frame that changes nothing, or is rejected, tells no one; a heartbeat does", () => {
  const store = createFleetStore({ now: () => NOW });
  store.useScope("community-a");
  let told = 0;
  store.subscribe(() => told++);
  const item = (body, id) => ({ id, agent: AGENT, plaintext: JSON.stringify(body) });
  store.ingest([item(started("t1", 0), "a")]);
  assert.equal(told, 1);
  // The same turn start again under a new frame id, a frame with no turn, and one from the future: nothing changes.
  store.ingest([item(started("t1", 0), "a"), item(started("t1", 0), "b"), item({ kind: "turn_started", seq: 1 }, "c"), item(started("t9", 3 * 86_400_000), "d")]);
  assert.equal(told, 1);
  store.ingest([item({ kind: "seat_heartbeat", seq: 1, timestamp: new Date(NOW).toISOString(), payload: { dash: { v: 1, heartbeat: true } } }, "e")]);
  assert.equal(told, 2);
});

test("calls on disk survive a restart: a new store reads them back", async () => {
  const idb = fakeIndexedDB();
  const first = createFleetStore({ disk: createFleetDisk(idb, { schedule: () => 0 }), now: () => NOW });
  first.useScope("community-a");
  await tick();
  first.ingest([
    { id: "f1", agent: AGENT, plaintext: JSON.stringify(started("t1", 0)) },
    { id: "f2", agent: AGENT, plaintext: JSON.stringify(toolCall("t1", 1000, "c1", { title: "Bash", rawInput: { command: "git diff" } })) },
    { id: "f3", agent: AGENT, plaintext: JSON.stringify(toolUpdate("t1", 2000, "c1", { status: "completed" })) },
  ]);
  await first.flush();
  const second = createFleetStore({ disk: createFleetDisk(idb, { schedule: () => 0 }), now: () => NOW });
  second.useScope("community-a");
  await tick();
  assert.deepEqual(second.calls(AGENT, "t1").map((call) => [call.title, call.detail, call.status]), [["Bash", "git", "completed"]]);
  assert.equal(second.searchCalls(AGENT, "git").length, 1);
});

test("an agent is working while Buzz says so, failed after a failed turn, down after 25 quiet minutes, else idle; failed sorts first", () => {
  const { rows, live } = foldAll([started("t1", 0), end("t1", MIN)]);
  const at = NOON + 2 * MIN;
  assert.equal(fleetRow(rows, live, AGENT, { now: at }).state, "idle");
  assert.equal(fleetRow(rows, live, AGENT, { now: NOON + MIN + DOWN_AFTER_MS + 1 }).state, "down");
  foldFleet(rows, live, AGENT, started("t2", 3 * MIN), NOW);
  const working = fleetRow(rows, live, AGENT, { now: NOON + 4 * MIN, working: new Set([`${AGENT}:t2`]) });
  assert.deepEqual([working.state, working.since], ["working", NOON + 3 * MIN]);
  const other = foldAll([started("u1", 0), end("u1", MIN, dash({ result: "fail", errorClass: "loop_guard" }), "turn_error")], OTHER);
  const failed = fleetRow(other.rows, other.live, OTHER, { now: at });
  assert.deepEqual([failed.state, failed.result, failed.errorClass], ["failed", "fail", "loop_guard"]);
  const order = sortFleet([{ agent: "d", state: "down" }, { agent: "i", state: "idle" }, { agent: "w", state: "working" }, failed]).map((r) => r.state);
  assert.deepEqual(order, ["failed", "working", "idle", "down"]);
  const today = fleetRow(rows, live, AGENT, { now: NOON + 4 * MIN });
  assert.deepEqual([today.turns, today.fails], [2, 0]);
});

test("the medium reads as DM, #channel, Job or Solo chat", () => {
  assert.equal(mediumLabel({ m: "channel", ch: "general" }), "#general");
  assert.equal(mediumLabel({ m: "channel" }), "Channel");
  assert.equal(mediumLabel({ m: "dm" }), "DM");
  assert.equal(mediumLabel({ m: "job" }), "Job");
  assert.equal(mediumLabel({ m: "solo", ch: "scratchpad" }), "Solo · scratchpad");
  assert.equal(mediumLabel({}), "—");
});

test("the histogram counts turns per hour by medium; the strip shades busy cells and marks a failed one", () => {
  const { rows, live } = foldAll([
    started("a", -30 * MIN),
    end("a", -15 * MIN, dash({ medium: "job" })),
    started("b", -20 * MIN),
    end("b", -10 * MIN, dash({ medium: "dm", result: "fail" }), "turn_error"),
  ]);
  const hours = turnsPerHour(rows, NOON);
  assert.equal(hours.length, 24);
  assert.equal(hours.reduce((n, h) => n + h.job, 0), 1);
  assert.equal(hours.reduce((n, h) => n + h.dm, 0), 1);
  const cells = activityStrip(rows, live, AGENT, { now: NOON });
  assert.equal(cells.length, 96);
  assert.equal(cells.reduce((n, c) => n + c.busy, 0), 25 * MIN, "each cell counts the time of each turn in it");
  assert.equal(cells.filter((c) => c.failed).length, 1);
});

test("rows older than two weeks and beyond the cap are dropped, and a row read back from disk is checked", () => {
  const rows = new Map();
  rows.set("old", { k: "old", a: AGENT, t: "old", s: NOW - FLEET_KEEP_MS - 1, e: NOW - FLEET_KEEP_MS - 1 });
  rows.set("new", { k: "new", a: AGENT, t: "new", s: NOW });
  assert.deepEqual(pruneFleet(rows, NOW), ["old"]);
  for (let i = 0; i < FLEET_MAX_ROWS + 5; i++) rows.set(`k${i}`, { k: `k${i}`, a: AGENT, t: `k${i}`, s: NOW - i });
  pruneFleet(rows, NOW);
  assert.equal(rows.size, FLEET_MAX_ROWS);
  assert.equal(parseRow({ k: `${AGENT}:t`, a: AGENT, t: "t", s: 1, rawInput: "x", m: "pigeon" }).m, undefined);
  assert.equal(parseRow({ k: "forged", a: AGENT, t: "t", s: 1 }), undefined);
  assert.equal(parseRow(null), undefined);
});

test("a turn's conversation opens through Buzz's navigation, as the thread beside its channel; never as a link", () => {
  const ready = { status: "ready", viewer: "ef".repeat(32), origin: "wss://relay.example" };
  const cid = "0b6f2c1e-4a7d-4e2b-9c3f-1d2e3f4a5b6c";
  assert.deepEqual(conversationTarget({ cid, root: ROOT }, ready), {
    version: 1,
    kind: "conversation",
    scope: { viewer: ready.viewer, communityOrigin: ready.origin },
    channelId: cid,
    messageId: ROOT,
    threadRootId: ROOT,
  });
  assert.equal(conversationTarget({ cid }, ready), undefined);
  assert.equal(conversationTarget({ cid: "javascript:alert(1)", root: ROOT }, ready), undefined);
  assert.equal(conversationTarget({ cid, root: ROOT }, { ...ready, status: "connecting" }), undefined);
  assert.equal(conversationTarget({ cid, root: ROOT }, { ...ready, origin: undefined }), undefined);
});

test("the store writes each changed row to disk once per change, and reads a community's rows back on scope change", async () => {
  const written = [];
  const saved = [{ k: `${AGENT}:old`, a: AGENT, t: "old", s: NOW - MIN, e: NOW - MIN / 2, r: "ok", m: "job" }];
  const disk = { put: (scope, row) => written.push([scope, row.k, row.sum ?? ""]), remove: () => {}, load: async () => saved, flush: () => {} };
  const store = createFleetStore({ disk, now: () => NOW });
  store.useScope("community-a");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(store.history(AGENT).length, 1);
  const f1 = frame(started("t1", 3 * 3600_000 - 2 * MIN));
  const f2 = frame(end("t1", 3 * 3600_000 - MIN));
  const f3 = frame(end("t1", 3 * 3600_000 - MIN, dash({ summary: "Answered the question" })));
  store.ingest([f1, f2]);
  store.ingest([f1, f2, f3]);
  store.ingest([f1, f2, f3]);
  assert.deepEqual(written.map((w) => w[2]), ["", "Answered the question"], "one write per changed row per ingest; a repeat writes nothing");
  assert.ok(written.every((w) => w[0] === "community-a"));
  assert.equal(store.history(AGENT).length, 2);
});

test("a heartbeat keeps an idle agent from reading as down, and opens no turn in either fold", () => {
  const beat = (offset) => ({ kind: "seat_heartbeat", seq: 1, turnId: null, channelId: null, sessionId: null, timestamp: new Date(NOON + offset).toISOString(), payload: { dash: { v: 1, heartbeat: true, host: "host-a" } } });
  const { rows, live } = foldAll([started("t1", 0), end("t1", MIN), beat(20 * MIN), beat(40 * MIN)]);
  assert.equal(rows.size, 1, "the beats add no row");
  assert.equal(live[AGENT].beat, NOON + 40 * MIN);
  // 64 minutes after the turn but 24 after the last beat: idle; 26 after it: down.
  assert.equal(fleetRow(rows, live, AGENT, { now: NOON + 64 * MIN }).state, "idle");
  assert.equal(fleetRow(rows, live, AGENT, { now: NOON + 66 * MIN }).state, "down");
  assert.equal(fleetRow(rows, live, AGENT, { now: NOON + 64 * MIN }).turns, 1);
  // An agent heard from only by heartbeats is idle with no turns.
  const only = foldAll([beat(0)], OTHER);
  assert.equal(only.rows.size, 0);
  assert.deepEqual([fleetRow(only.rows, only.live, OTHER, { now: NOON + MIN }).state, fleetRow(only.rows, only.live, OTHER, { now: NOON + MIN }).turns], ["idle", 0]);
  // The stats page's tally skips it too: no turn, no agent entry.
  const state = emptyState();
  assert.equal(foldItem(state, {}, AGENT, beat(0), NOW), false);
  assert.equal(agentStats(state, AGENT, { now: NOW }), undefined);
  // A beat that claims no heartbeat, or comes from a bad agent key, changes nothing.
  assert.equal(foldFleet(new Map(), {}, AGENT, { ...beat(0), payload: { dash: { v: 1 } } }, NOW), false);
  assert.equal(foldFleet(new Map(), {}, "nope", beat(0), NOW), false);
});

test("a seat whose last turn failed is failed while it is heard from, down after 25 silent minutes, and failed again after a heartbeat", () => {
  const beat = (offset) => ({ kind: "seat_heartbeat", seq: 1, turnId: null, channelId: null, sessionId: null, timestamp: new Date(NOON + offset).toISOString(), payload: { dash: { v: 1, heartbeat: true } } });
  const { rows, live } = foldAll([started("t1", 0), end("t1", MIN, dash({ result: "fail", errorClass: "gateway_429" }), "turn_error")]);
  assert.equal(fleetRow(rows, live, AGENT, { now: NOON + 25 * MIN }).state, "failed", "24 minutes after its last frame");
  assert.equal(fleetRow(rows, live, AGENT, { now: NOON + 27 * MIN }).state, "down", "26 minutes after its last frame");
  foldFleet(rows, live, AGENT, beat(40 * MIN), NOW);
  const back = fleetRow(rows, live, AGENT, { now: NOON + 41 * MIN });
  assert.deepEqual([back.state, back.result, back.errorClass], ["failed", "fail", "gateway_429"]);
  // A seat whose last turn succeeded comes back idle.
  const ok = foldAll([started("u1", 0), end("u1", MIN)], OTHER);
  assert.equal(fleetRow(ok.rows, ok.live, OTHER, { now: NOON + 27 * MIN }).state, "down");
  foldFleet(ok.rows, ok.live, OTHER, beat(40 * MIN), NOW);
  assert.equal(fleetRow(ok.rows, ok.live, OTHER, { now: NOON + 41 * MIN }).state, "idle");
  // Down sorts after failed and idle, and the failed-only filter sees only live failed seats.
  assert.deepEqual(sortFleet([{ agent: "d", state: "down" }, { agent: "f", state: "failed" }]).map((r) => r.state), ["failed", "down"]);
});

test("a turn with no end seen lasts to its own last frame, not to the agent's next turn", () => {
  const { rows, live } = foldAll([started("lost", 0), toolCall("lost", MIN, "c1"), started("next", 178 * MIN), end("next", 179 * MIN)]);
  const row = fleetRow(rows, live, AGENT, { now: NOON + 180 * MIN });
  assert.equal(row.workingMs, 2 * MIN, "one minute each, not the 177 idle minutes between");
  const busy = activityStrip(rows, live, AGENT, { now: NOON + 180 * MIN }).reduce((n, c) => n + c.busy, 0);
  assert.equal(busy, 2 * MIN);
});

test("frames folded before the disk is read merge with the saved row instead of replacing it", async () => {
  const saved = [{ k: `${AGENT}:t1`, a: AGENT, t: "t1", s: NOW - 20 * MIN, l: NOW - 15 * MIN, e: NOW - 10 * MIN, r: "ok", m: "dm", sum: "Answered the question", cid: "room-1" }];
  const written = [];
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const disk = { put: (_scope, row) => written.push({ ...row }), remove: () => {}, load: () => gate.then(() => saved), flush: () => {} };
  const store = createFleetStore({ disk, now: () => NOW });
  store.useScope("community-a");
  // The buffer holds only the tail of the saved turn: a late repeat of its end, with no dashboard fields.
  store.ingest([frame(event("turn_completed", "t1", 3 * 3600_000 - 10 * MIN, { payload: { outcome: "completed" } }))]);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const [row] = store.history(AGENT);
  assert.deepEqual([row.s, row.e, row.m, row.sum, row.r], [NOW - 20 * MIN, NOW - 10 * MIN, "dm", "Answered the question", "ok"]);
  assert.equal(written.at(-1).s, NOW - 20 * MIN, "the merged row is what is written back");
  assert.equal(written.at(-1).sum, "Answered the question");
});

test("an agent's host reads as this device when an agent running here names it, else by its name; a place only without a host", async () => {
  const { hostLabel, localHosts } = await import("../plugin.js");
  const here = localHosts([{ host: "host-a", place: "here" }, { host: "host-b", place: "elsewhere" }, { place: "here" }]);
  assert.deepEqual([...here], ["host-a"]);
  assert.equal(hostLabel("host-a", "here", here), "this device · host-a");
  assert.equal(hostLabel("host-a", "elsewhere", here), "this device · host-a", "same machine, whatever Buzz says of this agent");
  assert.equal(hostLabel("host-b", "elsewhere", here), "host-b");
  assert.equal(hostLabel("host-b", "elsewhere", new Set()), "host-b");
  assert.equal(hostLabel(undefined, "here"), "this device");
  assert.equal(hostLabel(undefined, "elsewhere"), "another device");
  assert.equal(hostLabel(undefined, undefined), "—");
});

test("a heartbeat's host updates an agent's host, newer than its last turn's", () => {
  const beat = (offset, host) => ({ kind: "seat_heartbeat", seq: 1, turnId: null, channelId: null, timestamp: new Date(NOON + offset).toISOString(), payload: { dash: { v: 1, heartbeat: true, host } } });
  const { rows, live } = foldAll([started("t1", 0), end("t1", MIN, dash({ host: "old-name" })), beat(10 * MIN, "new-name")]);
  assert.equal(fleetRow(rows, live, AGENT, { now: NOON + 11 * MIN }).host, "new-name");
  foldFleet(rows, live, AGENT, started("t2", 12 * MIN), NOW);
  foldFleet(rows, live, AGENT, end("t2", 13 * MIN, dash({ host: "newest" })), NOW);
  assert.equal(fleetRow(rows, live, AGENT, { now: NOON + 14 * MIN }).host, "newest");
});

test("the fleet filters are kept across a restart, and garbage reads as no filter", async () => {
  const { loadFilters, saveFilters, FILTERS_KEY } = await import("../plugin.js");
  const data = new Map();
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
  assert.deepEqual(loadFilters(storage), { host: undefined, medium: undefined, failedOnly: false });
  saveFilters(storage, { host: "this device · host-a", medium: "dm", failedOnly: true });
  assert.deepEqual(loadFilters(storage), { host: "this device · host-a", medium: "dm", failedOnly: true });
  data.set(FILTERS_KEY, '{"host":7,"medium":"pigeon","failedOnly":"yes"}');
  assert.deepEqual(loadFilters(storage), { host: undefined, medium: undefined, failedOnly: false });
  data.set(FILTERS_KEY, "not json");
  assert.deepEqual(loadFilters(storage), { host: undefined, medium: undefined, failedOnly: false });
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

/** Enough of IndexedDB for the fleet's one store: open, one index, put, delete, getAll by index. Requests answer on a later tick. */
function fakeIndexedDB() {
  const dbs = new Map();
  const later = (request, value) => setTimeout(() => ((request.result = value), request.onsuccess?.()), 0);
  return {
    open(name) {
      const request = {};
      setTimeout(() => {
        let records = dbs.get(name);
        const fresh = !records;
        if (fresh) dbs.set(name, (records = new Map()));
        const store = {
          put: (value) => void records.set(value.key, structuredClone(value)),
          delete: (key) => void records.delete(key),
          createIndex: () => {},
          index: () => ({ getAll: (scope) => { const r = {}; later(r, [...records.values()].filter((v) => v.scope === scope).map((v) => structuredClone(v))); return r; } }),
        };
        request.result = { transaction: () => ({ objectStore: () => store }), createObjectStore: () => store };
        if (fresh) request.onupgradeneeded?.();
        request.onsuccess?.();
      }, 0);
      return request;
    },
  };
}

test("a turn's end carries the bridge's model, tokens, posts and retries, and the turn keeps its error text", () => {
  const extra = { model: "claude-opus-5-5", tokIn: 5000, tokOut: 300, tokCacheRead: 4000, tokCacheWrite: 100, posts: 2, retries: 3, rateLimited: 1 };
  const { rows } = foldAll([started("t1", 0), end("t1", MIN, dash({ result: "fail", errorClass: "gateway_429", ...extra }), "turn_error")]);
  const row = rows.get(`${AGENT}:t1`);
  assert.deepEqual([row.mo, row.ti, row.to, row.tcr, row.tcw, row.po, row.rt, row.rl], ["claude-opus-5-5", 5000, 300, 4000, 100, 2, 3, 1]);
  const back = parseRow(JSON.parse(JSON.stringify(row)));
  assert.deepEqual([back.mo, back.ti, back.rl], ["claude-opus-5-5", 5000, 1]);
  assert.equal(readDash({ dash: { v: 1, tokIn: -1, posts: "2", model: 7 } }).ti, undefined);
});

test("an agent's numbers: fail rate, p50/p95, calls per turn, tool-call fail rate, tokens, gateway errors, the longest gap", () => {
  const rows = new Map();
  const add = (t, s, e, extra = {}) => rows.set(`${AGENT}:${t}`, { k: `${AGENT}:${t}`, a: AGENT, t, s: NOW - s, e: e === undefined ? undefined : NOW - e, ...extra });
  add("a", 60 * MIN, 59 * MIN, { r: "ok", n: 4, ti: 1000, to: 100, c: [{ id: "1", s: 0, status: "completed" }, { id: "2", s: 0, status: "failed" }] });
  add("b", 40 * MIN, 38 * MIN, { r: "fail", x: "gateway_429", n: 2, ti: 500, to: 50, rt: 2, rl: 1 });
  add("c", 10 * MIN, 7 * MIN, { r: "ok", c: [{ id: "3", s: 0, status: "completed" }, { id: "4", s: 0, status: "pending" }] });
  rows.set(`${OTHER}:z`, { k: `${OTHER}:z`, a: OTHER, t: "z", s: NOW - MIN, e: NOW, r: "fail" });
  const m = agentMetrics(rows, AGENT, NOW - 2 * 3600_000, NOW);
  assert.equal(m.turns, 3);
  assert.equal(m.failRate, 1 / 3);
  assert.deepEqual([m.p50, m.p95], [2 * MIN, 3 * MIN]);
  assert.equal(m.toolsPerTurn, 3);
  assert.equal(m.toolFailRate, 1 / 3, "pending calls are not counted");
  assert.deepEqual([m.tokIn, m.tokOut, m.gatewayErrors, m.retries, m.rateLimited], [1500, 150, 1, 2, 1]);
  assert.equal(m.longestGap, 28 * MIN);
  // An abandoned turn (no end seen) long before the next one is no boundary: it adds no gap.
  const sparse = new Map();
  sparse.set(`${AGENT}:x`, { k: `${AGENT}:x`, a: AGENT, t: "x", s: NOW - 100 * MIN, l: NOW - 99 * MIN });
  sparse.set(`${AGENT}:y`, { k: `${AGENT}:y`, a: AGENT, t: "y", s: NOW - 10 * MIN, e: NOW - 9 * MIN, r: "ok" });
  sparse.set(`${AGENT}:z`, { k: `${AGENT}:z`, a: AGENT, t: "z", s: NOW - 5 * MIN, e: NOW - 4 * MIN, r: "ok" });
  assert.equal(agentMetrics(sparse, AGENT, NOW - 2 * 3600_000, NOW).longestGap, 4 * MIN);
  sparse.delete(`${AGENT}:z`);
  assert.equal(agentMetrics(sparse, AGENT, NOW - 2 * 3600_000, NOW).longestGap, undefined);
  const none = agentMetrics(new Map(), AGENT, 0, NOW);
  assert.deepEqual([none.turns, none.failRate, none.tokIn, none.longestGap], [0, undefined, undefined, undefined]);
});

test("nested overlapping turns do not create an inactivity gap", () => {
  const rows = new Map([
    ["a", { a: AGENT, s: 0, e: 100 * MIN }],
    ["b", { a: AGENT, s: 10 * MIN, e: 20 * MIN }],
    ["c", { a: AGENT, s: 30 * MIN, e: 40 * MIN }],
  ]);
  assert.equal(agentMetrics(rows, AGENT, 0, 120 * MIN).longestGap, undefined);
  rows.set("d", { a: AGENT, s: 110 * MIN, e: 115 * MIN });
  assert.equal(agentMetrics(rows, AGENT, 0, 120 * MIN).longestGap, 10 * MIN);
});

test("resolveAgentModel prioritizes ACP, then latest turn telemetry, then resolved type model, then agent config", () => {
  assert.equal(resolveAgentModel({ stats: { model: "acp-m" }, row: { model: "dash-m" }, resolved: "type-m", info: { config: { model: "cfg-m" } } }), "acp-m");
  assert.equal(resolveAgentModel({ row: { model: "claude-opus-4-6" }, resolved: "type-m", info: { config: { model: "opus" } } }), "claude-opus-4-6");
  assert.equal(resolveAgentModel({ resolved: "gemini-4-neon-high", info: { config: { model: "" } } }), "gemini-4-neon-high");
  assert.equal(resolveAgentModel({ info: { config: { model: "spark-glm-nothink" } } }), "spark-glm-nothink");
  assert.equal(resolveAgentModel({ info: { config: { model: "   " } } }), undefined);
});

test("fleetRow surfaces newest observed turn model and persisted lastError after restart", () => {
  const rows = new Map([
    [`${AGENT}:old`, { k: `${AGENT}:old`, a: AGENT, t: "old", s: NOW - 20 * MIN, e: NOW - 19 * MIN, r: "ok", mo: "old-model" }],
    [`${AGENT}:err`, { k: `${AGENT}:err`, a: AGENT, t: "err", s: NOW - 5 * MIN, e: NOW - 4 * MIN, r: "fail", x: "stream_decode", err: "Network error: Stream decode error", mo: "claude-opus-4-6" }],
  ]);
  // Empty `live` simulates a fresh Buzz restart with only IndexedDB rows loaded.
  const row = fleetRow(rows, {}, AGENT, { now: NOW });
  assert.equal(row.model, "claude-opus-4-6");
  assert.equal(row.state, "failed");
  assert.equal(row.lastError.text, "Network error: Stream decode error");
  assert.equal(row.lastError.errorClass, "stream_decode");
  assert.equal(row.lastError.at, NOW - 4 * MIN);
});

test("formatHarness, formatCompactNumber, formatTurnTime, formatCallDuration, resolveAvatarUrl, and recentCalls", () => {
  assert.equal(formatHarness("kvncrw.claude-subscription/claude-subscription"), "Claude");
  assert.equal(formatHarness("buzz.goose/goose"), "Goose");
  assert.equal(formatHarness("buzz.codex/codex"), "Codex");
  assert.equal(formatHarness("acme.custom/my-harness"), "My harness");
  assert.equal(formatHarness(undefined), "—");

  assert.equal(formatCompactNumber(840), "840");
  assert.equal(formatCompactNumber(1240), "1.2k");
  assert.equal(formatCompactNumber(45200), "45k");
  assert.equal(formatCompactNumber(1_450_000), "1.4M");
  assert.equal(formatCompactNumber(undefined), "—");

  // Same-day vs earlier-day turn time.
  const sameDay = formatTurnTime(NOW - 5 * MIN, NOW);
  const twoDaysAgo = formatTurnTime(NOW - 2 * 24 * 3600_000, NOW);
  assert.ok(!sameDay.includes(","), `same-day timestamp should omit date: ${sameDay}`);
  assert.ok(twoDaysAgo.length > sameDay.length, `older timestamp should include date: ${twoDaysAgo}`);

  // Ended turn with an orphaned pending call must never tick forever.
  const endedTurn = { s: NOW - 10 * MIN, e: NOW - 9 * MIN };
  assert.equal(formatCallDuration({ s: NOW - 10 * MIN }, endedTurn, false, NOW), "—");
  assert.equal(formatCallDuration({ s: NOW - 10 * MIN, e: NOW - 10 * MIN + 4000 }, endedTurn, false, NOW), "4s");
  assert.equal(formatCallDuration({ s: NOW - 15_000 }, { s: NOW - 20_000 }, true, NOW), "15s");

  // Avatar resolution uses session.media when present and rejects insecure/credentialed URLs.
  assert.equal(resolveAvatarUrl("http://example.com/a.png"), undefined);
  assert.equal(resolveAvatarUrl("https://u:p@example.com/a.png"), undefined);
  assert.equal(resolveAvatarUrl("https://cdn.example/a.png"), "https://cdn.example/a.png");
  assert.equal(resolveAvatarUrl("https://relay.example/media/x.png", { media: (u, sz) => `signed://${sz}/${u}` }), "signed://small/https://relay.example/media/x.png");
  assert.equal(resolveAvatarUrl("https://relay.example/media/x.png", { media: () => undefined }), undefined);

  // recentCalls returns newest calls across turns, capped to limit.
  const rows = new Map([
    [`${AGENT}:t1`, { k: `${AGENT}:t1`, a: AGENT, t: "t1", s: NOW - 10 * MIN, c: [{ id: "1", s: NOW - 10 * MIN }, { id: "2", s: NOW - 9 * MIN }] }],
    [`${AGENT}:t2`, { k: `${AGENT}:t2`, a: AGENT, t: "t2", s: NOW - 5 * MIN, c: [{ id: "3", s: NOW - 4 * MIN }] }],
  ]);
  assert.deepEqual(recentCalls(rows, AGENT, 2).map((x) => x.call.id), ["3", "2"]);
});
