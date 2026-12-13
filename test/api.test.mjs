import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { CONFIG_KEYS, PREFIX, mountApi, reloadSelf, renderReport, sameOrigin } from "../lib/api.js";

const HERE = import.meta.dirname;
const TMP = path.join(HERE, ".tmp-api");

function fakeServer() {
  const routes = new Map();
  const server = {
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  };
  return { server, routes };
}

function fakeReq({ method = "GET", url = "/", headers = {}, body = "" } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  process.nextTick(() => {
    if (body) req.emit("data", Buffer.from(body, "utf8"));
    req.emit("end");
  });
  return req;
}

function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) {
      res.headers[k.toLowerCase()] = v;
    },
    end(chunk) {
      if (chunk != null) res.body += String(chunk);
    },
  };
  return res;
}

async function call(server, routes, suffix, opts = {}) {
  const route = routes.get(suffix.startsWith(PREFIX) ? suffix.split("?")[0] : `${PREFIX}${suffix}`);
  assert.ok(route, `route ${suffix} not registered`);
  const req = fakeReq({ url: `${PREFIX}${suffix}`, ...opts });
  const res = fakeRes();
  await route.handler(req, res);
  return res;
}

function setup(options = {}) {
  fs.rmSync(TMP, { recursive: true, force: true });
  const profile = path.join(TMP, "profile");
  fs.mkdirSync(path.join(profile, "node_modules", "alpha", "lib"), { recursive: true });
  fs.writeFileSync(
    path.join(profile, "package.json"),
    JSON.stringify({ name: "p", dsh: { profile: { bundles: ["alpha"] } } }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(profile, "node_modules", "alpha", "package.json"),
    JSON.stringify({ name: "alpha", version: "9.9.9", exports: { "./client": "./lib/client.js" } }),
    "utf8",
  );
  fs.writeFileSync(path.join(profile, "node_modules", "alpha", "lib", "client.js"), "setInterval(f,1);", "utf8");

  const stateDir = path.join(TMP, "state");
  const { server, routes } = fakeServer();
  const dispose = mountApi(server, {
    profileDir: profile,
    stateDir,
    version: "1.2.3",
    cfg: () => ({ lazyTurns: true, pauseHidden: false, calmScroll: true }),
    ...options,
  });
  return { profile, stateDir, server, routes, dispose };
}

test("mountApi registers every route and the disposer removes them", () => {
  const { routes, dispose } = setup();
  assert.deepEqual([...routes.keys()].sort(), [
    `${PREFIX}/compare`,
    `${PREFIX}/config`,
    `${PREFIX}/history`,
    `${PREFIX}/host`,
    `${PREFIX}/metrics`,
    `${PREFIX}/ping`,
    `${PREFIX}/plugins`,
    `${PREFIX}/probe`,
    `${PREFIX}/reload`,
    `${PREFIX}/report`,
    `${PREFIX}/sample`,
    `${PREFIX}/scan`,
    `${PREFIX}/sessions/archive`,
    `${PREFIX}/sessions/restore`,
    `${PREFIX}/toggle`,
  ]);
  dispose();
  assert.equal(routes.size, 0);
});

test("GET /scan returns the ranked scan", async () => {
  const { routes } = setup();
  const res = await call({}, routes, "/scan");
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.version, "1.2.3");
  assert.equal(body.scan.ranked[0].name, "alpha");
  assert.equal(body.scan.ranked[0].score > 0, true);
});

test("cross-origin requests are refused", async () => {
  const { routes } = setup();
  const res = await call({}, routes, "/scan", { headers: { origin: "https://evil.example", host: "127.0.0.1:9" } });
  assert.equal(res.statusCode, 403);
  assert.match(res.body, /cross-origin/);
});

test("sameOrigin accepts localhost, the same host, and a missing header", () => {
  assert.equal(sameOrigin({ headers: {} }), true);
  assert.equal(sameOrigin({ headers: { origin: "http://127.0.0.1:56266", host: "127.0.0.1:56266" } }), true);
  assert.equal(sameOrigin({ headers: { origin: "http://localhost:56266", host: "127.0.0.1:56266" } }), true);
  assert.equal(sameOrigin({ headers: { origin: "https://evil.example", host: "127.0.0.1:56266" } }), false);
  assert.equal(sameOrigin({ headers: { origin: "not a url" } }), false);
});

test("GET /config merges the live config, POST /config writes only known keys", async () => {
  const { routes, stateDir } = setup();
  const before = JSON.parse((await call({}, routes, "/config")).body);
  assert.equal(before.config.lazyTurns, true);
  assert.equal(before.config.pauseHidden, false);

  const res = await call({}, routes, "/config", {
    method: "POST",
    body: JSON.stringify({ lazyTurns: false, evil: "rm -rf", pauseHidden: true }),
  });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(body.written, ["lazyTurns", "pauseHidden"]);
  assert.equal(body.config.lazyTurns, false);

  const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8"));
  assert.equal(onDisk.lazyTurns, false);
  assert.equal(Object.prototype.hasOwnProperty.call(onDisk, "evil"), false);

  const after = JSON.parse((await call({}, routes, "/config")).body);
  assert.equal(after.config.lazyTurns, false, "panel value outranks the patch row");
});

test("POST /config rejects an empty or unknown-only body", async () => {
  const { routes } = setup();
  const res = await call({}, routes, "/config", { method: "POST", body: JSON.stringify({ nope: 1 }) });
  assert.equal(res.statusCode, 400);
});

test("GET /config rejects other methods", async () => {
  const { routes } = setup();
  const res = await call({}, routes, "/config", { method: "DELETE" });
  assert.equal(res.statusCode, 405);
});

test("GET /report renders Markdown with the worst offenders and the fix list", async () => {
  const { routes } = setup();
  const res = await call({}, routes, "/report");
  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-type"], /text\/markdown/);
  assert.match(res.body, /DSH 客户端性能体检报告/);
  assert.match(res.body, /alpha/);
  assert.match(res.body, /修复建议/);
  assert.match(res.body, /省渲染：已开启/);
});

test("renderReport flags a disabled render fix", () => {
  const scan = {
    scannedAt: "2026-01-01T00:00:00.000Z",
    profileDir: "D:/p",
    totals: { withClient: 1, clientBytes: 2048, missing: [] },
    concentration: 100,
    ranked: [
      {
        name: "x",
        version: "1.0.0",
        clientBytes: 2048,
        counts: { setInterval: 3, requestAnimationFrame: 0, MutationObserver: 1, addEventListener: 0 },
        score: 26,
        level: "mid",
        peerPlugins: [],
      },
    ],
  };
  const md = renderReport(scan, { lazyTurns: false, pauseHidden: true, calmScroll: true });
  assert.match(md, /省渲染：\*\*未开启\*\*/);
  assert.match(md, /`x`/);
  assert.match(md, /3 处 setInterval/);
});

test("CONFIG_KEYS stays in sync with the panel toggles", () => {
  for (const key of ["lazyTurns", "pauseHidden", "calmScroll", "intrinsicMin", "intrinsicMax"]) {
    assert.ok(CONFIG_KEYS.includes(key), `${key} must be writable from the panel`);
  }
});

test("POST /probe appends the DOM report to probe.jsonl", async () => {
  const { routes, stateDir } = setup();
  const payload = JSON.stringify({
    kind: "dom",
    hits: [
      { sel: "[data-chat-turn]", count: 0 },
      { sel: "[data-chat-flow-key]", count: 12 },
    ],
    note: "turnSelector=[data-chat-flow-key]",
  });
  const res = await call({}, routes, "/probe", { method: "POST", body: payload });
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).recorded, 2);

  const lines = fs.readFileSync(path.join(stateDir, "probe.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.kind, "dom");
  assert.equal(entry.hits.length, 2);
  assert.equal(entry.hits[1].count, 12);
  assert.match(entry.note, /data-chat-flow-key/);
});

test("POST /probe rejects other methods and cross-origin callers", async () => {
  const { routes } = setup();
  const wrong = await call({}, routes, "/probe", { method: "GET" });
  assert.equal(wrong.statusCode, 405);
  const cross = await call({}, routes, "/probe", {
    method: "POST",
    headers: { origin: "https://evil.example", host: "127.0.0.1:1" },
    body: "{}",
  });
  assert.equal(cross.statusCode, 403);
});

test.after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

test("metrics are appended and read back oldest-first", async () => {
  const { server, routes, stateDir } = setup();
  const first = await call(server, routes, "/metrics", {
    method: "POST",
    body: JSON.stringify({ at: "2026-11-28T00:00:00.000Z", fps: 58, budget: { frames: 1 } }),
  });
  assert.equal(first.statusCode, 200);
  assert.equal(JSON.parse(first.body).ok, true);
  const second = await call(server, routes, "/metrics", {
    method: "POST",
    body: JSON.stringify({ fps: 41 }),
  });
  assert.equal(second.statusCode, 200);
  const file = path.join(stateDir, "metrics.jsonl");
  assert.equal(fs.readFileSync(file, "utf8").trim().split("\n").length, 2);

  const history = await call(server, routes, "/history", { url: `${PREFIX}/history?limit=10` });
  const body = JSON.parse(history.body);
  assert.equal(body.count, 2);
  assert.equal(body.rows[0].fps, 58);
  assert.equal(body.rows[1].fps, 41);
  assert.ok(body.rows[1].at, "a snapshot without a timestamp gets one stamped");
});

test("history survives a torn last line and honours the limit", async () => {
  const { server, routes, stateDir } = setup();
  fs.mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, "metrics.jsonl");
  fs.writeFileSync(file, `${JSON.stringify({ fps: 60 })}\n${JSON.stringify({ fps: 50 })}\n{"fps":`, "utf8");
  const res = await call(server, routes, "/history", { url: `${PREFIX}/history?limit=1` });
  const body = JSON.parse(res.body);
  assert.equal(body.count, 1, "only the newest complete line is returned");
  assert.equal(body.rows[0].fps, 50);
});

test("metrics rejects cross-origin posts and non-POST methods", async () => {
  const { server, routes } = setup();
  const cross = await call(server, routes, "/metrics", {
    method: "POST",
    headers: { origin: "https://evil.example" },
    body: "{}",
  });
  assert.equal(cross.statusCode, 403);
  const wrong = await call(server, routes, "/metrics", { method: "GET" });
  assert.equal(wrong.statusCode, 405);
});

function fakeLoader(names) {
  const calls = [];
  const entries = names.map((name) => ({
    options: { name, disabled: false },
    async update(patch) {
      calls.push({ name, patch });
      this.options = { ...this.options, ...patch };
    },
  }));
  return { loader: { entries: () => entries }, calls, entries };
}

test("GET /plugins marks rows non-toggleable without a loader", async () => {
  const { routes } = setup();
  const res = await call({}, routes, "/plugins");
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.loader, false);
  const row = body.rows.find((r) => r.name === "alpha");
  assert.ok(row, "alpha missing from rows");
  assert.equal(row.toggleable, false);
  assert.equal(row.reason, "no-loader");
});

test("GET /plugins sees live entries and marks them toggleable", async () => {
  const live = fakeLoader(["alpha", "dsh-perf-doctor"]);
  const { routes } = setup({ loader: live.loader });
  const res = await call({}, routes, "/plugins");
  const body = JSON.parse(res.body);
  const alpha = body.rows.find((r) => r.name === "alpha");
  assert.equal(alpha.live, true);
  assert.equal(alpha.toggleable, true);
  assert.equal(alpha.reason, "");
  const own = body.rows.find((r) => r.name === "dsh-perf-doctor");
  assert.equal(own ? own.toggleable : false, false);
});

test("POST /toggle flips the loader entry and audits it", async () => {
  const live = fakeLoader(["alpha"]);
  const { routes, stateDir } = setup({ loader: live.loader });
  const res = await call({}, routes, "/toggle", {
    method: "POST",
    body: JSON.stringify({ name: "alpha", enabled: false }),
  });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.equal(body.needsReload, true);
  assert.deepEqual(live.calls, [{ name: "alpha", patch: { disabled: true } }]);
  const audit = fs.readFileSync(path.join(stateDir, "toggles.jsonl"), "utf8").trim().split("\n");
  assert.equal(audit.length, 1);
  assert.equal(JSON.parse(audit[0]).name, "alpha");
});

test("POST /toggle refuses host and self, and unknown names", async () => {
  const live = fakeLoader(["alpha"]);
  const { routes } = setup({ loader: live.loader });
  for (const name of ["dsh-perf-doctor", "@deepseek-ai/dsh-base"]) {
    const res = await call({}, routes, "/toggle", {
      method: "POST",
      body: JSON.stringify({ name, enabled: false }),
    });
    assert.equal(res.statusCode, 403, name);
  }
  const missing = await call({}, routes, "/toggle", {
    method: "POST",
    body: JSON.stringify({ name: "nope", enabled: false }),
  });
  assert.equal(missing.statusCode, 404);
  const wrongMethod = await call({}, routes, "/toggle");
  assert.equal(wrongMethod.statusCode, 405);
  assert.equal(live.calls.length, 0);
  const cross = await call({}, routes, "/toggle", {
    method: "POST",
    headers: { origin: "https://evil.example" },
    body: JSON.stringify({ name: "alpha", enabled: false }),
  });
  assert.equal(cross.statusCode, 403);
});

test("POST /compare appends one A/B sample", async () => {
  const { routes, stateDir } = setup();
  const res = await call({}, routes, "/compare", {
    method: "POST",
    body: JSON.stringify({ kind: "after", sample: { fps: 58, minFps: 41, stallFrames: 3 } }),
  });
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).kind, "after");
  const lines = fs.readFileSync(path.join(stateDir, "ab.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).sample.fps, 58);
  const bad = await call({}, routes, "/compare", { method: "POST", body: "{" });
  assert.equal(bad.statusCode, 400);
});

test("POST /toggle {all} skips protected entries and audits the batch", async () => {
  const live = fakeLoader(["alpha", "beta", "dsh-perf-doctor", "dsh-plugin"]);
  const { routes, stateDir } = setup({ loader: live.loader });
  const res = await call({}, routes, "/toggle", {
    method: "POST",
    body: JSON.stringify({ all: true, enabled: false }),
  });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.all, true);
  assert.equal(body.enabled, false);
  assert.deepEqual(body.names, ["alpha", "beta"], "self and the plugin market stay up");
  assert.equal(
    live.calls.filter((c) => c.patch.disabled === true).length,
    2,
    "exactly the two third-party entries were disabled",
  );
  const audit = fs.readFileSync(path.join(stateDir, "toggles.jsonl"), "utf8").trim().split("\n");
  const last = JSON.parse(audit[audit.length - 1]);
  assert.equal(last.kind, "toggle-all");
  assert.deepEqual(last.targets, ["alpha", "beta"]);
});

test("POST /toggle {all} without a loader is 501, and {all} can resume", async () => {
  const bare = setup();
  const denied = await call({}, bare.routes, "/toggle", {
    method: "POST",
    body: JSON.stringify({ all: true, enabled: false }),
  });
  assert.equal(denied.statusCode, 501);

  const live = fakeLoader(["alpha"]);
  const { routes } = setup({ loader: live.loader });
  live.entries[0].options.disabled = true;
  const back = await call({}, routes, "/toggle", {
    method: "POST",
    body: JSON.stringify({ all: true, enabled: true }),
  });
  assert.equal(back.statusCode, 200);
  assert.deepEqual(JSON.parse(back.body).names, ["alpha"]);
});

test("renderReport folds live evidence into the markdown", () => {
  const scan = {
    scannedAt: "2026-11-28T00:00:00.000Z",
    profileDir: "C:/profiles/desktop",
    totals: { withClient: 1, clientBytes: 2048, missing: [] },
    concentration: 100,
    ranked: [
      {
        name: "alpha",
        version: "1.0.0",
        clientBytes: 2048,
        counts: { setInterval: 2, requestAnimationFrame: 1, MutationObserver: 0, addEventListener: 3 },
        score: 20,
        peerPlugins: [],
      },
    ],
    patches: { rows: [], conflicts: [], patchers: 0 },
  };
  const md = renderReport(scan, { lazyTurns: true }, {
    metrics: [
      {
        at: "2026-11-28T00:01:00.000Z",
        fps: 48,
        loaf: 3,
        budget: { dur: 22, pct: { script: 60, style: 30, forced: 10 } },
        dom: { now: 900, peak: 950, growth: 20 },
        sources: [{ name: "alpha", ms: 12 }],
        media: { images: 4, videos: 1 },
        degrade: { level: 1, fps: 30 },
        offenders: [{ name: "alpha", kind: "setInterval", ms: 41.2, calls: 120 }],
        autoSampleAt: "2026-11-28T00:00:30.000Z",
      },
    ],
    probes: [{ note: "turnSelector=[data-chat-turn] cv=240 turns=135" }],
    toggles: [{ kind: "toggle", name: "alpha", enabled: false }],
    ab: [
      { kind: "base", sample: { fps: 40, minFps: 20, stallFrames: 12 } },
      { kind: "after", sample: { fps: 52, minFps: 30, stallFrames: 4 } },
    ],
  });
  assert.match(md, /## 实测证据/);
  assert.match(md, /帧预算：22ms\/帧（脚本 60% · 样式与布局 30% · 强制同步布局 10%）/);
  assert.match(md, /媒体懒加载已处理：图片 4、视频 1/);
  assert.match(md, /A\/B：帧率 \+12、最低帧 \+10、卡顿帧 -8/);
  assert.match(md, /暂停 alpha/);
  assert.match(md, /卡顿取样归因：`alpha` 41\.2ms×120/);
  assert.match(md, /最近一次自动取证：2026-11-28T00:00:30\.000Z/);
});

test("renderReport degrades honestly when there is no evidence yet", () => {
  const scan = {
    scannedAt: "t",
    profileDir: "p",
    totals: { withClient: 0, clientBytes: 0, missing: [] },
    concentration: 0,
    ranked: [],
    patches: { rows: [], conflicts: [], patchers: 0 },
  };
  const md = renderReport(scan, {}, { metrics: [], probes: [], toggles: [], ab: [] });
  assert.match(md, /还没有实测数据/);
  assert.match(md, /还没有成对的基线\/对比采样/);
});

test("reloadSelf disables this plugin's own entries and mounts a fresh one", async () => {
  const calls = [];
  const entries = [
    { options: { name: "dsh-perf-doctor" }, update: async (patch) => calls.push(["update", patch.disabled]) },
    { options: { name: "other-plugin" }, update: async () => calls.push(["wrong-entry"]) },
  ];
  const loader = {
    entries: () => entries,
    create: async (opts) => {
      calls.push(["create", opts.name]);
      return "entry-9";
    },
  };
  const r = await reloadSelf(loader);
  assert.deepEqual(r, { ok: true, id: "entry-9" });
  assert.deepEqual(calls, [["update", true], ["create", "dsh-perf-doctor"]]);
});

test("reloadSelf re-enables the entry when mounting fails", async () => {
  const calls = [];
  const entry = { options: { name: "dsh-perf-doctor" }, update: async (patch) => calls.push(patch.disabled) };
  const loader = {
    entries: () => [entry],
    create: async () => {
      throw new Error("import exploded");
    },
  };
  const r = await reloadSelf(loader);
  assert.equal(r.ok, false);
  assert.match(r.reason, /import exploded/);
  assert.deepEqual(calls, [true, false]);
});

test("POST /reload answers 202 and refuses the rest", async () => {
  const created = [];
  const entries = [{ options: { name: "dsh-perf-doctor" }, update: async () => {} }];
  const { routes } = setup({
    loader: { entries: () => entries, create: async (o) => (created.push(o.name), "id-1") },
  });
  const ok = await call({}, routes, "/reload", { method: "POST" });
  assert.equal(ok.statusCode, 202);
  assert.equal(JSON.parse(ok.body).reloading, true);
  const bad = await call({}, routes, "/reload", { method: "GET" });
  assert.equal(bad.statusCode, 405);
  const cross = await call({}, routes, "/reload", { method: "POST", headers: { origin: "https://evil.example", host: "127.0.0.1:1" } });
  assert.equal(cross.statusCode, 403);
});

test("POST /reload is 503 without a loader", async () => {
  const { routes } = setup();
  const res = await call({}, routes, "/reload", { method: "POST" });
  assert.equal(res.statusCode, 503);
});

test("POST /sessions/archive: dryRun plans without moving, then archives for real", async () => {
  const { routes } = setup();
  const root = path.join(TMP, "sessions");
  const id = "session-11111111-2222-3333-4444-555555555555";
  const dir = path.join(root, "ws", id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "session.v4.jsonl.zstd");
  fs.writeFileSync(file, Buffer.alloc(2048, 1));
  const old = new Date(Date.now() - 7_200_000);
  fs.utimesSync(file, old, old);

  const dry = await call({}, routes, "/sessions/archive", {
    method: "POST",
    body: JSON.stringify({ ids: [id], dryRun: true }),
  });
  assert.equal(dry.statusCode, 200);
  const dryBody = JSON.parse(dry.body);
  assert.equal(dryBody.dryRun, true);
  assert.equal(dryBody.willArchive.length, 1);
  assert.equal(dryBody.willArchive[0].bytes, 2048);
  assert.ok(fs.existsSync(dir), "dryRun must not move anything");

  const real = await call({}, routes, "/sessions/archive", {
    method: "POST",
    body: JSON.stringify({ ids: [id] }),
  });
  assert.equal(real.statusCode, 200);
  const realBody = JSON.parse(real.body);
  console.log("REAL", real.statusCode, real.body.slice(0, 400), "exists:", fs.existsSync(dir), "root:", root);
  assert.equal(realBody.archived.length, 1);
  assert.equal(realBody.restartRequired, true);
  assert.equal(fs.existsSync(dir), false);
  assert.ok(fs.existsSync(path.join(root, ".archived", "ws", id, "session.v4.jsonl.zstd")));
});

test("POST /sessions/restore: moves an archived session back to the live tree", async () => {
  const { routes } = setup();
  const root = path.join(TMP, "sessions");
  const id = "session-22222222-3333-4444-5555-666666666666";
  const live = path.join(root, "ws", id);
  fs.mkdirSync(live, { recursive: true });
  const file = path.join(live, "session.v4.jsonl.zstd");
  fs.writeFileSync(file, Buffer.alloc(512, 1));
  const old = new Date(Date.now() - 7_200_000);
  fs.utimesSync(file, old, old);

  await call({}, routes, "/sessions/archive", { method: "POST", body: JSON.stringify({ ids: [id] }) });
  assert.equal(fs.existsSync(live), false);

  const back = await call({}, routes, "/sessions/restore", {
    method: "POST",
    body: JSON.stringify({ ids: [id] }),
  });
  assert.equal(back.statusCode, 200);
  assert.equal(JSON.parse(back.body).restored.length, 1);
  assert.ok(fs.existsSync(path.join(live, "session.v4.jsonl.zstd")));
});

test("POST /sessions/archive: enforces origin, method and a non-empty id list", async () => {
  const { routes } = setup();
  const cross = await call({}, routes, "/sessions/archive", {
    method: "POST",
    headers: { host: "127.0.0.1:1", origin: "http://evil.example" },
    body: JSON.stringify({ ids: ["x"] }),
  });
  assert.equal(cross.statusCode, 403);
  const empty = await call({}, routes, "/sessions/archive", { method: "POST", body: "{}" });
  assert.equal(empty.statusCode, 400);
  assert.equal(JSON.parse(empty.body).error, "no-ids");
  const wrong = await call({}, routes, "/sessions/archive", { method: "GET" });
  assert.equal(wrong.statusCode, 405);
});
