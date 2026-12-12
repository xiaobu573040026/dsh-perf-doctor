import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  SIGNALS,
  clientEntryOf,
  conflictMatrix,
  countSignals,
  defaultProfileDir,
  levelOf,
  scanBundle,
  scanPatches,
  scanProfile,
  scanSessions,
  scoreOf,
} from "../lib/scan.js";

const HERE = import.meta.dirname;
const TMP = path.join(HERE, ".tmp");

function freshProfile(bundles) {
  fs.rmSync(TMP, { recursive: true, force: true });
  const profile = path.join(TMP, "profile");
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(
    path.join(profile, "package.json"),
    JSON.stringify({ name: "fixture-profile", dsh: { profile: { bundles } } }),
    "utf8",
  );
  return profile;
}

function addPackage(profile, name, pkg, clientSource) {
  const dir = path.join(profile, "node_modules", ...name.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg), "utf8");
  const entry = clientEntryOf(pkg);
  if (entry && clientSource !== undefined) {
    const file = path.join(dir, entry);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, clientSource, "utf8");
  }
  return dir;
}

test("clientEntryOf: string exports wins", () => {
  assert.equal(clientEntryOf({ exports: "./lib/client.js" }), "./lib/client.js");
});

test("clientEntryOf: exports['./client'] object with default", () => {
  assert.equal(clientEntryOf({ exports: { "./client": { default: "./c.js" } } }), "./c.js");
});

test("clientEntryOf: falls back to a client-ish key, then dsh.client.entry, then null", () => {
  assert.equal(clientEntryOf({ exports: { "./client/index": "./x/client.js" } }), "./x/client.js");
  assert.equal(clientEntryOf({ dsh: { client: { entry: "./e.js" } } }), "./e.js");
  assert.equal(clientEntryOf({ main: "./index.js" }), null);
  assert.equal(clientEntryOf(null), null);
});

test("countSignals counts each signal and records the first line", () => {
  const src = ["const a = 1;", "setInterval(fn, 100);", "requestAnimationFrame(loop);", "setInterval(fn2, 5);"].join("\n");
  const { counts, evidence } = countSignals(src);
  assert.equal(counts.setInterval, 2);
  assert.equal(counts.requestAnimationFrame, 1);
  assert.equal(counts.setTimeout, 0);
  const iv = evidence.find((e) => e.kind === "setInterval");
  assert.equal(iv.line, 2);
  assert.equal(iv.count, 2);
  assert.ok(iv.why.length > 0);
});

test("countSignals does not double count across repeated calls (regex state is reset)", () => {
  const src = "setInterval(a); setInterval(b);";
  const first = countSignals(src).counts.setInterval;
  const second = countSignals(src).counts.setInterval;
  assert.equal(first, 2);
  assert.equal(second, 2);
});

test("scoreOf grows with bytes and with each signal weight", () => {
  const empty = scoreOf({ clientBytes: 0, counts: {} });
  assert.equal(empty, 0);
  const kb = scoreOf({ clientBytes: 1024, counts: {} });
  assert.equal(kb, 1);
  const withTimer = scoreOf({ clientBytes: 0, counts: { setInterval: 2 } });
  const weight = SIGNALS.find((s) => s.key === "setInterval").weight;
  assert.equal(withTimer, weight * 2);
});

test("levelOf thresholds", () => {
  assert.equal(levelOf(0), "low");
  assert.equal(levelOf(249), "low");
  assert.equal(levelOf(250), "mid");
  assert.equal(levelOf(899), "mid");
  assert.equal(levelOf(900), "high");
});

test("defaultProfileDir honours env, then ~/.dsh/profiles/<profile>", () => {
  assert.equal(defaultProfileDir({ DSH_PROFILE_DIR: "D:/p" }), "D:/p");
  const viaHome = defaultProfileDir({ DSH_HOME: "D:/home", DSH_PROFILE: "web" });
  assert.match(viaHome.replace(/\\/g, "/"), /D:\/home\/profiles\/web$/);
});

test("scanBundle marks a missing package as unresolved instead of throwing", () => {
  const profile = freshProfile([]);
  const rec = scanBundle(profile, "ghost-plugin");
  assert.equal(rec.name, "ghost-plugin");
  assert.equal(rec.resolved, false);
  assert.equal(rec.clientBytes, 0);
  assert.equal(rec.level, "low");
});

test("scanBundle ignores a package that has no browser half", () => {
  const profile = freshProfile([]);
  addPackage(profile, "host-only", { name: "host-only", version: "1.0.0", main: "./index.js" });
  const rec = scanBundle(profile, "host-only");
  assert.equal(rec.resolved, true);
  assert.equal(rec.clientFile, null);
  assert.equal(rec.clientBytes, 0);
});

test("scanProfile ranks by score and reports concentration", () => {
  const profile = freshProfile(["big", "small", "ghost"]);
  addPackage(
    profile,
    "big",
    { name: "big", version: "2.0.0", exports: { "./client": "./lib/client.js" }, peerDependencies: { "@deepseek-ai/cordis": "^4" } },
    "setInterval(a,1);setInterval(b,1);new MutationObserver(f);".repeat(20),
  );
  addPackage(profile, "small", { name: "small", version: "1.0.0", exports: { "./client": "./c.js" } }, "console.log(1);");

  const scan = scanProfile(profile);
  assert.equal(scan.packageCount, 3);
  assert.equal(scan.ranked.length, 2);
  assert.equal(scan.ranked[0].name, "big");
  assert.equal(scan.ranked[1].name, "small");
  assert.deepEqual(scan.totals.missing, ["ghost"]);
  assert.equal(scan.totals.withClient, 2);
  assert.ok(scan.concentration > 90);
  assert.equal(scan.bundles.length, 3);
  assert.deepEqual(scan.ranked[0].peerPlugins, [], "official peers are filtered out");
});

test("scanProfile tolerates a profile without package.json", () => {
  fs.rmSync(TMP, { recursive: true, force: true });
  const profile = path.join(TMP, "empty");
  fs.mkdirSync(profile, { recursive: true });
  const scan = scanProfile(profile);
  assert.equal(scan.packageCount, 0);
  assert.deepEqual(scan.ranked, []);
  assert.equal(scan.concentration, 0);
});

test.after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

test("scanPatches finds global wrappers and ignores ordinary calls", () => {
  const src = [
    "const t0 = window.setTimeout;",
    "window.setTimeout = function (fn, ms) { return t0(fn, ms); };",
    "Element.prototype.scrollIntoView = function () {};",
    "Object.defineProperty(window, 'fetch', { value: wrapped });",
    "setInterval(real, 100);", // a call, not a wrapper
    "el.addEventListener('click', fn);", // instance call, not prototype
  ].join("\n");
  const hits = scanPatches(src);
  const byTarget = Object.fromEntries(hits.map((h) => [h.target, h.count]));
  assert.equal(byTarget["window.setTimeout"], 1);
  assert.equal(byTarget["Element.prototype"], 1);
  assert.equal(byTarget["defineProperty(global)"], 1);
  assert.equal(byTarget["window.setInterval"], undefined);
  assert.equal(byTarget["EventTarget.prototype"], undefined);
});

test("conflictMatrix flags only targets touched by two or more bundles", () => {
  const matrix = conflictMatrix([
    { name: "a", patches: [{ target: "window.setTimeout", count: 1 }, { target: "Element.prototype", count: 2 }] },
    { name: "b", patches: [{ target: "window.setTimeout", count: 3 }] },
    { name: "c", patches: [] },
  ]);
  assert.equal(matrix.patchers, 2);
  assert.equal(matrix.conflicts.length, 1);
  assert.equal(matrix.conflicts[0].target, "window.setTimeout");
  assert.deepEqual(matrix.conflicts[0].plugins, ["a", "b"]);
  const single = matrix.rows.find((r) => r.target === "Element.prototype");
  assert.equal(single.risk, "single");
  assert.equal(conflictMatrix([]).conflicts.length, 0);
});

test("scanProfile reports the patch matrix across installed bundles", () => {
  const profile = freshProfile(["a", "b"]);
  const pkg = { name: "a", exports: "./client.js" };
  addPackage(profile, "a", pkg, "window.setTimeout = function () {};\n");
  addPackage(profile, "b", { ...pkg, name: "b" }, "window.setTimeout = function () {};\n");
  const scan = scanProfile(profile);
  assert.equal(scan.patches.conflicts.length, 1);
  assert.equal(scan.patches.conflicts[0].plugins.length, 2);
});

/* Sessions are measured from real files on disk, so the fixture writes exact
   byte counts. These are zstd sizes, not heap sizes — but the ranking is what a
   user acts on, and it is the only view that names the offending session. */
test("scanSessions ranks real files and counts those over the warn line", () => {
  const root = path.join(TMP, "sessions");
  fs.rmSync(root, { recursive: true, force: true });
  const mk = (ws, id, bytes) => {
    const dir = path.join(root, ws, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), Buffer.alloc(bytes));
  };
  mk("ws-a", "session-big", 9 * 1048576);
  mk("ws-a", "session-small", 1048576);
  mk("ws-b", "session-mid", 2 * 1048576);
  fs.mkdirSync(path.join(root, "ws-b", "not-a-session"), { recursive: true });

  const s = scanSessions(root, { warnMb: 8 });
  assert.equal(s.count, 3, "only directories holding the session file count");
  assert.equal(s.bytes, 12 * 1048576);
  assert.equal(s.over, 1);
  assert.deepEqual(
    s.top.map((x) => x.id),
    ["session-big", "session-mid", "session-small"],
  );
  assert.equal(s.top[0].mb, 9);
  assert.equal(s.top[0].workspace, "ws-a");
});

test("scanSessions survives a missing root and an empty one", () => {
  assert.equal(scanSessions(path.join(TMP, "nope")).count, 0);
  const empty = path.join(TMP, "empty-sessions");
  fs.mkdirSync(empty, { recursive: true });
  const s = scanSessions(empty);
  assert.equal(s.count, 0);
  assert.deepEqual(s.top, []);
  assert.equal(s.bytes, 0);
});

test("scanProfile attaches a sessions block even when the dir is absent", () => {
  const out = scanProfile(freshProfile([]));
  assert.ok(out.sessions, "sessions block present");
  assert.equal(typeof out.sessions.count, "number");
});
