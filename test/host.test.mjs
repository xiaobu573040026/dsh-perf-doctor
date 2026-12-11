import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createHostState,
  estimateBytes,
  installListProbe,
  keysOf,
  noteEvent,
  refreshEventRate,
  rowsOf,
  sampleMemory,
  snapshotHost,
} from "../lib/host.js";

/* Shape readers: the host has returned a bare array, `{sessions}`, and forks of
   it use `items` / `rows`. Anything else must come back as null — "not
   measured", never "empty list", because the two lead to opposite diagnoses. */
test("rowsOf accepts every shape the host has used and rejects the rest", () => {
  assert.equal(rowsOf([{ id: 1 }]).length, 1);
  assert.equal(rowsOf({ sessions: [{ id: 1 }, { id: 2 }] }).length, 2);
  assert.equal(rowsOf({ items: [1] }).length, 1);
  assert.equal(rowsOf({ rows: [1, 2, 3] }).length, 3);
  assert.equal(rowsOf({ list: [1] }).length, 1);
  assert.equal(rowsOf({ sessions: "nope" }), null);
  assert.equal(rowsOf(null), null);
  assert.equal(rowsOf("string"), null);
});

test("keysOf prefers the projections object and falls back to the row keys", () => {
  assert.equal(keysOf({ id: "a", projections: { title: 1, tokenUsage: 2 } }), 2);
  assert.equal(keysOf({ id: "a", b: 1, c: 2 }), 3);
  assert.equal(keysOf(null), 0);
  // `projections: null` is not a projections object, so the row's own keys are
  // counted — including the (empty) projections key itself. Two keys, not one.
  assert.equal(keysOf({ projections: null, x: 1 }), 2);
});

test("estimateBytes multiplies one row by the row count and survives cycles", () => {
  const rows = [{ id: "a", text: "x".repeat(100) }];
  const one = JSON.stringify(rows[0]).length;
  assert.equal(estimateBytes(rows), one);
  assert.equal(estimateBytes([{ a: 1 }, { a: 1 }]), JSON.stringify({ a: 1 }).length * 2);
  assert.equal(estimateBytes([]), 0);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.equal(estimateBytes([cyclic]), 0);
});

/* The wrapper must be invisible: same value, same `this`, same thrown error. */
test("installListProbe passes the value through unchanged and records the shape", async () => {
  const state = createHostState();
  const controller = {
    async list() {
      return { sessions: [{ id: "a", projections: { title: 1, tokenUsage: 2, inbox: 3 } }] };
    },
  };
  const installed = installListProbe(controller, state);
  assert.equal(installed.installed, true);

  const out = await controller.list({ owner: true });
  assert.deepEqual(out, { sessions: [{ id: "a", projections: { title: 1, tokenUsage: 2, inbox: 3 } }] });
  assert.equal(state.lists.calls, 1);
  assert.equal(state.lists.lastRows, 1);
  assert.equal(state.lists.lastKeys, 3);
  assert.ok(state.lists.lastMs >= 0);
  assert.equal(state.lists.errors, 0);
});

test("installListProbe keeps `this` bound to the controller", async () => {
  const state = createHostState();
  const controller = {
    prefix: "row-",
    async list() {
      return [this.prefix + "1"];
    },
  };
  installListProbe(controller, state);
  assert.deepEqual(await controller.list(), ["row-1"]);
});

test("installListProbe rethrows the original error and counts it", async () => {
  const state = createHostState();
  const boom = new Error("list exploded");
  const controller = { async list() { throw boom; } };
  installListProbe(controller, state);
  await assert.rejects(() => controller.list(), /list exploded/);
  assert.equal(state.lists.errors, 1);
  assert.equal(state.lists.calls, 0);
});

test("installListProbe refuses a second wrapper and a missing method", () => {
  const state = createHostState();
  const controller = { async list() { return []; } };
  assert.equal(installListProbe(controller, state).installed, true);
  const second = installListProbe(controller, state);
  assert.equal(second.installed, false);
  assert.match(second.reason, /already/);

  const empty = installListProbe({}, state);
  assert.equal(empty.installed, false);
  assert.match(empty.reason, /unavailable/);
});

test("installListProbe.restore puts the original method back, own or inherited", async () => {
  const state = createHostState();
  const base = { async list() { return [1]; } };
  const own = Object.create(null);
  own.list = base.list;
  const installedOwn = installListProbe(own, state);
  installedOwn.restore();
  assert.equal(own.list, base.list);

  const child = Object.create(base);
  const installedInherited = installListProbe(child, state);
  assert.notEqual(child.list, base.list);
  installedInherited.restore();
  assert.equal(Object.prototype.hasOwnProperty.call(child, "list"), false);
  assert.equal(child.list, base.list);
});

test("the byte estimate is sampled, never computed on every call", async () => {
  const state = createHostState();
  const controller = { async list() { return [{ id: "a", text: "x".repeat(50) }]; } };
  installListProbe(controller, state);
  await controller.list();
  assert.equal(state.lists.estBytes, 0, "first call must not pay for a JSON walk");
  for (let i = 1; i < 10; i += 1) await controller.list();
  assert.ok(state.lists.estBytes > 0, "the tenth call samples once");
  assert.ok(state.lists.maxEstBytes >= state.lists.estBytes);
});

test("noteEvent folds unknown names into other and keeps counts", () => {
  const state = createHostState();
  noteEvent(state, "session/event", { t: 1_000 });
  noteEvent(state, "job/list", {});
  noteEvent(state, "plugin/whatever", {});
  assert.equal(state.events.total, 3);
  assert.equal(state.events.perType["session/event"], 1);
  assert.equal(state.events.perType["job/list"], 1);
  assert.equal(state.events.perType.other, 1);
});

test("refreshEventRate only counts the trailing minute", () => {
  const state = createHostState();
  const now = 10_000_000;
  noteEvent(state, "session/event", { t: now - 90_000 });
  noteEvent(state, "session/event", { t: now - 30_000 });
  noteEvent(state, "session/event", { t: now - 1_000 });
  refreshEventRate(state, now);
  assert.equal(state.events.perMinute, 2);
  assert.equal(state.events.window.length, 2);
});

test("sampleMemory records rss and heap and caps the series", () => {
  const state = createHostState();
  sampleMemory(state, 1_000);
  assert.ok(state.mem.rss > 0);
  assert.ok(state.mem.heapUsed > 0);
  assert.equal(state.memSeries.length, 1);
  for (let i = 0; i < 200; i += 1) sampleMemory(state, 2_000 + i);
  assert.equal(state.memSeries.length, 180);
  assert.equal(state.installed.memory, true);
});

test("snapshotHost derives average list time and memory growth", async () => {
  const state = createHostState();
  const controller = { async list() { return [{ id: "a" }]; } };
  installListProbe(controller, state);
  await controller.list();
  await controller.list();
  sampleMemory(state, 1_000);
  sampleMemory(state, 2_000);
  const snap = snapshotHost(state);
  assert.equal(snap.lists.calls, 2);
  assert.ok(snap.lists.avgMs >= 0);
  assert.ok(snap.memGrowth !== null);
  assert.equal(snap.memGrowth.spanMs, 1_000);
  assert.equal(snap.installed.list, true);
  assert.equal(snap.events.total, 0);
});

/* A host reload applies the new fiber before (or after) disposing the old one.
   The regression this guards: two wrappers stacking, or the stale dispose
   unwrapping the live one — either way the panel goes blind after a reload. */
test("a reloading fiber rebinds the wrapper instead of stacking a second one", async () => {
  const controller = { async list() { return [{ id: "a" }]; } };
  const oldState = createHostState();
  const newState = createHostState();

  const oldInstall = installListProbe(controller, oldState);
  assert.equal(oldInstall.installed, true);
  const wrapped = controller.list;

  const rebind = installListProbe(controller, newState);
  assert.equal(rebind.installed, false);
  assert.match(rebind.reason, /rebound/);
  assert.equal(controller.list, wrapped, "still exactly one wrapper");

  await controller.list();
  assert.equal(oldState.lists.calls, 0, "the disposed fiber stops owning the numbers");
  assert.equal(newState.lists.calls, 1);

  // The stale dispose must not pull the wrapper out from under the live fiber.
  oldInstall.restore();
  assert.equal(controller.list, wrapped);
  await controller.list();
  assert.equal(newState.lists.calls, 2);

  // The live fiber's dispose does unwrap.
  rebind.restore();
  assert.notEqual(controller.list, wrapped);
  assert.deepEqual(await controller.list(), [{ id: "a" }]);
  assert.equal(newState.installed.list, false);
});
