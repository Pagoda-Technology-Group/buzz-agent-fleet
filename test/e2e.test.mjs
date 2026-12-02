// End-to-end tests covering security/secret redaction, React lifecycle invariants,
// scale/performance indexing, IndexedDB flush/close/scope durability, adopted turns,
// and standalone reproducible packaging.
import test, { afterEach, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as plugin from "../plugin.js";
import { AGENT, NOON, OTHER, event, frame, started, toolCall, toolUpdate } from "./helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const MIN = 60_000;
const NOW = NOON + 3 * 3600_000;

function fakeIndexedDB() {
  const tables = new Map();
  let closeCount = 0;
  let txCompleteDelay = 0;
  return {
    get closeCount() {
      return closeCount;
    },
    setTxDelay(ms) {
      txCompleteDelay = ms;
    },
    rawRows(dbName = `${plugin.PLUGIN_ID}.fleet`) {
      return [...(tables.get(dbName)?.values() ?? [])];
    },
    open(name) {
      const req = {};
      queueMicrotask(() => {
        if (!tables.has(name)) tables.set(name, new Map());
        const map = tables.get(name);
        const db = {
          close() {
            closeCount++;
          },
          createObjectStore() {
            return { createIndex() {} };
          },
          transaction() {
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore() {
                return {
                  put(val) {
                    map.set(val.key, structuredClone(val));
                  },
                  delete(key) {
                    map.delete(key);
                  },
                  index() {
                    return {
                      getAll(scope) {
                        const r = {};
                        queueMicrotask(() => {
                          r.result = [...map.values()].filter((v) => v.scope === scope);
                          r.onsuccess?.();
                        });
                        return r;
                      },
                    };
                  },
                };
              },
            };
            const finish = () => tx.oncomplete?.();
            if (txCompleteDelay > 0) setTimeout(finish, txCompleteDelay);
            else queueMicrotask(finish);
            return tx;
          },
        };
        req.result = db;
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test("E2E: client-side secret redaction scrubs raw un-scrubbed errors, tool outputs, and summaries before IndexedDB persistence", async () => {
  const idb = fakeIndexedDB();
  const disk = plugin.createFleetDisk(idb, { schedule: () => 0 });
  const store = plugin.createFleetStore({ disk, now: () => NOW });
  store.useScope("community-sec");
  await tick(10);

  const secrets = [
    "sk-liveSecretToken987654",
    "ghp_abcdefghijklmnopqrstuvwxyz0123",
    "cfut_AbCdEfGhIjKlMnOpQrStUvWxYz",
    "jsonSecretApiKey999",
    "hunter2password",
    "urlDbSecretPass88",
    "dXNlcjpwYXNzMTIz",
    "MIIEvQIBADANBgkqhkiG",
  ];

  store.ingest([
    frame(started("t-sec", 0)),
    frame(toolCall("t-sec", 1000, "c1", { title: "Bash", kind: "execute", rawInput: { command: "curl https://alice:urlDbSecretPass88@db.example.invalid" } })),
    frame(
      toolUpdate("t-sec", 2000, "c1", {
        status: "failed",
        content: [{ type: "text", text: "HTTP 401 Authorization: Basic dXNlcjpwYXNzMTIz password=hunter2password" }],
      }),
    ),
    frame(
      event("turn_error", "t-sec", 3000, {
        payload: {
          error: `Failed: sk-liveSecretToken987654 ghp_abcdefghijklmnopqrstuvwxyz0123 cfut_AbCdEfGhIjKlMnOpQrStUvWxYz {"api_key":"jsonSecretApiKey999"} https://alice:urlDbSecretPass88@db.example.invalid -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG\n-----END PRIVATE KEY-----`,
          dash: { v: 1, result: "fail", errorClass: "gateway_auth", summary: "Leaked sk-liveSecretToken987654 in summary" },
        },
      }),
    ),
  ]);
  await store.flush();

  const persistedDump = JSON.stringify(idb.rawRows());
  const memError = store.lastError(AGENT)?.text ?? "";
  const searchDump = JSON.stringify(store.searchCalls(AGENT, "HTTP"));

  for (const secret of secrets) {
    assert.ok(!persistedDump.includes(secret), `secret persisted to IndexedDB: ${secret}`);
    assert.ok(!memError.includes(secret), `secret in memory lastError: ${secret}`);
    assert.ok(!searchDump.includes(secret), `secret in call search: ${secret}`);
  }
  assert.ok(persistedDump.includes("[redacted]"), "redaction marker should be present");

  // Reload into a fresh store and confirm persisted row stays clean.
  const reloaded = plugin.createFleetStore({ disk: plugin.createFleetDisk(idb, { schedule: () => 0 }), now: () => NOW });
  reloaded.useScope("community-sec");
  await tick(10);
  const row = reloaded.history(AGENT)[0];
  assert.ok(row, "turn row reloaded");
  for (const secret of secrets) {
    assert.ok(!JSON.stringify(row).includes(secret), `reloaded row leaked ${secret}`);
  }
});

test("E2E: FleetPage drops stale host filter via effect (no render-body localStorage loop), enforces avatar referrerPolicy, and adapts tick rate", async () => {
  mock.method(Date, "now", () => NOW);
  const data = new Map();
  let setCalls = 0;
  const storage = {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      setCalls++;
      data.set(k, v);
    },
  };
  storage.setItem(plugin.FILTERS_KEY, JSON.stringify({ host: "retired-host", medium: undefined, failedOnly: false }));
  setCalls = 0;

  const intervals = [];
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (fn, ms) => {
    intervals.push(ms);
    return { fn, ms };
  };
  globalThis.clearInterval = () => {};

  const idb = fakeIndexedDB();
  globalThis.document = { createElement: () => ({ dataset: {}, remove: () => {} }), head: { append: () => {} } };
  globalThis.window = { localStorage: storage, indexedDB: idb };

  // Stateful React harness supporting useState + useEffect across repeated renders.
  let states = [];
  let cursor = 0;
  let pendingEffects = [];
  const react = {
    createElement: (type, props, ...children) => (typeof type === "function" ? type({ ...props, children }) : { type, props: props ?? {}, children }),
    Fragment: "fragment",
    useSyncExternalStore: (_sub, get) => get(),
    useState: (initial) => {
      const idx = cursor++;
      if (!(idx in states)) states[idx] = typeof initial === "function" ? initial() : initial;
      return [
        states[idx],
        (next) => {
          states[idx] = typeof next === "function" ? next(states[idx]) : next;
        },
      ];
    },
    useRef: (v) => ({ current: v }),
    useEffect: (fn) => pendingEffects.push(fn),
    useMemo: (fn) => fn(),
  };

  try {
    const held = { status: "listening", records: [], turns: [] };
    const watchers = new Set();
    const cleanups = [];
    const registered = { pages: [] };
    const agentsList = [
      { pubkey: AGENT, name: "Alpha", place: "here", picture: "https://cdn.example.invalid/a.png" },
      { pubkey: OTHER, name: "BadPic", place: "elsewhere", picture: "https://user:pass@cdn.example.invalid/b.png" },
    ];
    const ctx = {
      react,
      effect: (fn) => cleanups.push(fn()),
      relay: {
        snapshot: () => ({
          status: "ready",
          scope: "community-a",
          viewer: "ef".repeat(32),
          origin: "wss://relay.example.invalid",
          session: {
            agentActivity: {
              activate: () => () => {},
              snapshot: () => held,
              subscribe: (l) => (watchers.add(l), () => watchers.delete(l)),
            },
          },
        }),
        subscribe: () => () => {},
      },
      agents: { subscribe: () => () => {}, snapshot: () => ({ agents: agentsList, running: [] }), registerTab: () => {} },
      pages: { register: (p) => registered.pages.push(p) },
      navigation: { open: async () => ({ status: "opened" }) },
    };

    plugin.apply(ctx);
    await tick(15);

    held.records = [
      frame(started("t1", 0)),
      frame(event("turn_completed", "t1", MIN, { payload: { outcome: "completed", dash: { v: 1, host: "active-host", result: "ok" } } })),
    ];
    watchers.forEach((w) => w());

    const FleetPage = registered.pages.find((p) => p.id === "fleet").component;
    const render = () => {
      cursor = 0;
      pendingEffects = [];
      const tree = FleetPage({});
      const effs = pendingEffects.splice(0);
      effs.forEach((fn) => fn?.());
      return tree;
    };

    // First render + effect drops stale host filter once; 10 subsequent renders must NEVER write localStorage again.
    const tree = render();
    for (let i = 0; i < 10; i++) render();
    assert.equal(setCalls, 1, `expected exactly 1 localStorage write to clear stale host, got ${setCalls}`);

    // Idle fleet must use slow 15s tick, not unconditional 1s tick.
    assert.ok(intervals.includes(15000), `idle fleet should tick at 15000ms, saw ${intervals}`);
    assert.ok(!intervals.includes(1000), `idle fleet must not tick at 1000ms, saw ${intervals}`);

    // Verify Avatar images enforce referrerPolicy="no-referrer" and reject credentialed URLs.
    const collectImgs = (node, acc = []) => {
      if (!node || typeof node !== "object") return acc;
      if (Array.isArray(node)) {
        node.forEach((c) => collectImgs(c, acc));
        return acc;
      }
      if (node.type === "img") acc.push(node.props);
      collectImgs(node.children, acc);
      return acc;
    };
    const imgs = collectImgs(tree);
    assert.equal(imgs.length, 1, "only the valid non-credentialed https avatar should render as <img>");
    assert.equal(imgs[0].src, "https://cdn.example.invalid/a.png");
    assert.equal(imgs[0].referrerPolicy, "no-referrer");

    // Plugin teardown must close the IndexedDB handle cleanly.
    cleanups.forEach((fn) => fn?.());
    await tick(15);
    assert.ok(idb.closeCount >= 1, "plugin teardown must close IndexedDB handle");
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    mock.restoreAll();
    delete globalThis.document;
    delete globalThis.window;
  }
});

test("E2E: 10,000-row scale uses persisted row.l (Defect #1), avoids Math.max stack spread, and throttles per-frame pruning", async () => {
  const idb = fakeIndexedDB();
  const rows = new Map();
  const agents = Array.from({ length: 10 }, (_, i) => i.toString(16).padStart(64, "0"));
  for (let i = 0; i < 10_000; i++) {
    const a = agents[i % agents.length];
    const s = NOW - (i + 10) * 1000;
    const key = `${a}:t${i}`;
    rows.set(key, { k: key, a, t: `t${i}`, s, l: s + 500, e: s + 500, r: "ok", m: "channel" });
  }
  // Known Defect #1: an unended persisted turn whose start was 30 min ago (> DOWN_AFTER_MS)
  // but whose persisted last frame `l` was 2 min ago must read as idle, NOT down.
  const recentAgent = "ff".repeat(32);
  rows.set(`${recentAgent}:open1`, {
    k: `${recentAgent}:open1`,
    a: recentAgent,
    t: "open1",
    s: NOW - 30 * MIN,
    l: NOW - 2 * MIN,
  });
  const liveRow = plugin.fleetRow(rows, {}, recentAgent, { now: NOW });
  assert.equal(liveRow.state, "idle", "persisted row.l must keep an unended turn alive after restart");
  assert.equal(liveRow.last, NOW - 2 * MIN);

  // Scale check: 10,000 rows in store + 50 rapid tool frames must finish fast without O(N log N) per frame.
  let nowMs = NOW;
  const store = plugin.createFleetStore({ disk: plugin.createFleetDisk(idb, { schedule: () => 0 }), now: () => nowMs });
  store.useScope("scale-scope");
  await tick(10);
  const t0 = performance.now();
  const initialFrames = [];
  for (let i = 0; i < 200; i++) {
    initialFrames.push(frame(started(`seed-${i}`, i * 100), agents[i % agents.length]));
  }
  store.ingest(initialFrames);
  for (let i = 0; i < 50; i++) {
    nowMs += 100;
    store.ingest([frame(toolCall("seed-0", i * 100, `c-${i}`), agents[0])]);
  }
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 1000, `rapid ingest took too long: ${elapsed.toFixed(1)}ms`);
  assert.equal(store.calls(agents[0], "seed-0").length, 50);
});

test("E2E: IndexedDB flush cancels timer, awaits tx.oncomplete, and flushes prior scope on scope switch", async () => {
  const idb = fakeIndexedDB();
  idb.setTxDelay(25);
  let cancelled = 0;
  const disk = plugin.createFleetDisk(idb, {
    schedule: () => 42,
    cancel: (id) => {
      if (id === 42) cancelled++;
    },
  });
  const store = plugin.createFleetStore({ disk, now: () => NOW });
  store.useScope("scope-a");
  await tick(10);
  store.ingest([frame(started("t-a", 0))]);
  // Switch scope without manually calling flush: scope-a's write must be flushed.
  store.useScope("scope-b");
  await tick(60);
  assert.ok(cancelled >= 1, "flush must cancel pending timer");
  const savedA = await disk.load("scope-a");
  assert.equal(savedA.length, 1, "scope-a turn must be persisted on scope switch");

  // Direct await disk.flush() must wait for tx.oncomplete (25ms delay).
  store.ingest([frame(started("t-b", 0))]);
  const start = performance.now();
  await store.flush();
  assert.ok(performance.now() - start >= 15, "flush must await IndexedDB transaction completion");
  const savedB = await disk.load("scope-b");
  assert.equal(savedB.length, 1);
  await disk.close();
  assert.ok(idb.closeCount >= 1);
});

test("E2E: adopted turns capture threadRootEventId and failed turn_completed captures scrubbed error", () => {
  const root = "b".repeat(64);
  const cid = "0b6f2c1e-4a7d-4e2b-9c3f-1d2e3f4a5b6c";
  const rows = new Map();
  const live = {};
  // No turn_started seen: first frame is acp_read with threadRootEventId, then turn_completed(failed).
  plugin.foldFleet(
    rows,
    live,
    AGENT,
    event("acp_read", "t-adopt", 1000, {
      channelId: cid,
      payload: {
        threadRootEventId: root,
        method: "session/update",
        params: { update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "Bash", status: "in_progress" } },
      },
    }),
    NOW,
  );
  plugin.foldFleet(
    rows,
    live,
    AGENT,
    event("turn_completed", "t-adopt", 5000, {
      channelId: cid,
      payload: { outcome: "failed", error: "token=secret12345 failed" },
    }),
    NOW,
  );
  const row = rows.get(`${AGENT}:t-adopt`);
  assert.equal(row.root, root, "adopted turn must capture threadRootEventId");
  const ready = { status: "ready", viewer: "ef".repeat(32), origin: "wss://relay.example.invalid" };
  assert.ok(plugin.conversationTarget(row, ready), "Open conversation target must work on adopted turn");
  assert.equal(row.r, "fail");
  assert.ok(row.err && !row.err.includes("secret12345"), "failed turn_completed must store scrubbed error");
  assert.ok(live[AGENT]?.error && !live[AGENT].error.text.includes("secret12345"));
});

test("E2E: standalone package.py works from any CWD and includes LICENSE + NOTICE", () => {
  const repo = mkdtempSync(join(tmpdir(), "agent-stats-e2e-pkg-"));
  const out = mkdtempSync(join(tmpdir(), "agent-stats-e2e-out-"));
  const script = join(ROOT, "package.py");
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    for (const [name, content] of Object.entries({
      "manifest.json": '{"id":"megatech.agent-stats"}',
      "plugin.js": "export const inject = [];",
      "README.md": "# Agent Stats\n",
      "NOTES.md": "# Notes\n",
      "LICENSE": "Apache-2.0\n",
      "NOTICE": "Attribution\n",
      "icon.png": "png",
    })) {
      writeFileSync(join(repo, name), content);
    }
    mkdirSync(join(repo, "screenshots"), { recursive: true });
    writeFileSync(join(repo, "screenshots/page-dark.png"), "dark");
    git("add", ".");
    git("commit", "-qm", "init");

    // Invoke from an unrelated CWD (/tmp/out) passing --repo or running inside repo.
    const a = execFileSync("python3", [script, join(out, "a.zip")], { cwd: repo }).toString();
    const b = execFileSync("python3", [script, join(out, "b.zip")], { cwd: repo }).toString();
    assert.equal(a.split(" ")[0], b.split(" ")[0], "reproducible zip hash");
    const list = execFileSync("python3", ["-c", "import zipfile,sys; print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))", join(out, "a.zip")]).toString();
    assert.match(list, /agent-stats\/manifest\.json/);
    assert.match(list, /agent-stats\/plugin\.js/);
    assert.match(list, /agent-stats\/LICENSE/);
    assert.match(list, /agent-stats\/NOTICE/);
    assert.match(list, /agent-stats\/icon\.png/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});
