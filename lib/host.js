/**
 * Host-side probe: what the browser cannot see.
 *
 * The panel already measures the render side (frames, long tasks, style
 * recalc, forced layout). But "it gets slow once I add plugins" is usually not
 * a per-message render problem — it is the host pushing large snapshots and
 * per-subscriber streams at the client. Those numbers only exist on the host
 * side: `session/list` payload size, event volume, and process memory.
 *
 * Everything here is read-only. The one wrapper we install calls the original
 * method with the original `this` and original arguments and returns its value
 * unchanged — it only times the call and looks at the shape of the result. No
 * field is dropped, no promise is replaced, and any shape we do not recognise
 * is simply not measured (never guessed at).
 */

/** Marks our wrapper so a second mount cannot stack a second wrapper. */
const LIST_MARK = Symbol.for("dsh-perf-doctor/list-probe");

/** Event types we keep separate; everything else folds into "other". */
const KNOWN_EVENTS = new Set([
  "session/event",
  "session/follow",
  "session/change",
  "session/list",
  "session/created",
  "session/deleted",
  "job/list",
  "job/change",
  "agent/status",
  "message/added",
  "message/updated",
]);

const MEM_SERIES_MAX = 180;
const EVENT_WINDOW_MAX = 600;

/**
 * Pull the rows out of whatever `session/list` returned.
 *
 * The host has returned a bare array and an object with a `sessions` key at
 * different points in its life, and forks of it use `items` / `rows`. We accept
 * all of them and return `null` for anything else, which means "not measured
 * this time" rather than "empty list".
 *
 * @param value - Whatever the controller returned.
 * @returns The row array, or null when the shape is not recognised.
 */
export function rowsOf(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return null;
  for (const key of ["sessions", "items", "rows", "list"]) {
    const candidate = value[key];
    if (Array.isArray(candidate)) return candidate;
  }
  return null;
}

/**
 * Count how many projection keys a single row carries.
 *
 * A list row is `{ id, projections: {...}, ... }` in the host's own shape. We
 * count the projection keys when the nested object is there, and fall back to
 * the row's own keys so an older or newer shape still produces a number.
 *
 * @param row - One list row.
 * @returns The key count for that row.
 */
export function keysOf(row) {
  if (!row || typeof row !== "object") return 0;
  const projections = row.projections;
  if (projections && typeof projections === "object") return Object.keys(projections).length;
  return Object.keys(row).length;
}

/**
 * A cheap size estimate for the whole list.
 *
 * Serialising a 30 MB list would cost more than the thing we are measuring, so
 * we serialise exactly one row and multiply. The result is an estimate and is
 * labelled as one — it is good to an order of magnitude, which is what decides
 * whether a list is a problem at all.
 *
 * @param rows - The rows returned by a list call.
 * @returns Estimated bytes, or 0 when there is nothing to measure.
 */
export function estimateBytes(rows) {
  if (!rows.length) return 0;
  try {
    return JSON.stringify(rows[0]).length * rows.length;
  } catch {
    return 0;
  }
}

/**
 * Build the probe's state container.
 *
 * The state is plain data on purpose: `/perf-doctor/api/host` serialises it
 * straight to the panel, and a test can assert on it without touching a host.
 *
 * @returns A fresh state object.
 */
export function createHostState() {
  return {
    startedAt: Date.now(),
    installed: { list: false, events: false, memory: false, reason: "" },
    mem: null,
    memSeries: [],
    lists: {
      calls: 0,
      errors: 0,
      lastRows: 0,
      maxRows: 0,
      lastKeys: 0,
      maxKeys: 0,
      estBytes: 0,
      maxEstBytes: 0,
      lastMs: 0,
      maxMs: 0,
      totalMs: 0,
      lastAt: 0,
    },
    events: { total: 0, perType: {}, window: [], perMinute: 0 },
  };
}

/**
 * Wrap `sessionController.list` with a timing + shape probe.
 *
 * Failure discipline, in order: a missing method is reported rather than
 * thrown, an already-wrapped method is left alone, and the wrapped call
 * rethrows whatever the original threw. The caller never sees a different
 * value than it would have seen without this plugin.
 *
 * @param controller - The host's session controller.
 * @param state - State object from {@link createHostState}.
 * @returns `{ installed, reason?, restore? }`.
 */
export function installListProbe(controller, state) {
  if (!controller || typeof controller.list !== "function") {
    state.installed.list = false;
    state.installed.reason = "sessionController.list unavailable";
    return { installed: false, reason: state.installed.reason };
  }

  // A host reload disposes the old fiber and applies the new one, in either
  // order. Stacking a second wrapper would measure the same call twice, and the
  // old fiber's dispose would then unwrap the new fiber's wrapper. So the
  // holder lives on the controller under a global symbol: exactly one wrapper,
  // and the fibre that most recently claimed it owns `holder.state`. A stale
  // dispose recognises it is no longer the owner and does nothing.
  const existing = controller[LIST_MARK];
  if (existing && typeof existing === "object" && existing.wrapped) {
    existing.state = state;
    state.installed.list = true;
    state.installed.reason = "";
    return {
      installed: false,
      reason: "already installed, rebound to this host fiber",
      restore() {
        if (existing.state !== state) return;
        if (controller.list !== existing.wrapped) return;
        if (existing.hadOwn) controller.list = existing.original;
        else delete controller.list;
        try {
          delete controller[LIST_MARK];
        } catch {
          /* a non-configurable symbol would leave a dangling holder; the
             wrapper identity check above still prevents double wrapping */
        }
        state.installed.list = false;
      },
    };
  }

  const holder = {
    state,
    original: controller.list,
    hadOwn: Object.prototype.hasOwnProperty.call(controller, "list"),
    wrapped: null,
  };

  const wrapped = async function listProbe(...args) {
    const live = holder.state;
    const started = performance.now();
    let result;
    try {
      result = await holder.original.apply(this, args);
    } catch (error) {
      live.lists.errors += 1;
      throw error;
    }
    const ms = performance.now() - started;
    const rows = rowsOf(result);
    const lists = live.lists;
    lists.calls += 1;
    lists.lastMs = Math.round(ms * 10) / 10;
    lists.totalMs += ms;
    lists.maxMs = Math.max(lists.maxMs, lists.lastMs);
    lists.lastAt = Date.now();
    if (rows) {
      lists.lastRows = rows.length;
      lists.maxRows = Math.max(lists.maxRows, rows.length);
      let keys = 0;
      for (const row of rows) keys = Math.max(keys, keysOf(row));
      lists.lastKeys = keys;
      lists.maxKeys = Math.max(lists.maxKeys, keys);
      // Sampling, not serialising every call: one call in ten pays for one row.
      if (lists.calls % 10 === 0) {
        lists.estBytes = estimateBytes(rows);
        lists.maxEstBytes = Math.max(lists.maxEstBytes, lists.estBytes);
      }
    }
    return result;
  };
  holder.wrapped = wrapped;

  try {
    controller.list = wrapped;
    controller[LIST_MARK] = holder;
  } catch {
    state.installed.list = false;
    state.installed.reason = "sessionController is not extensible";
    return { installed: false, reason: state.installed.reason };
  }

  state.installed.list = true;
  state.installed.reason = "";

  return {
    installed: true,
    restore() {
      if (controller[LIST_MARK] !== holder) return;
      if (holder.state !== state) return;
      if (controller.list !== wrapped) return;
      if (holder.hadOwn) controller.list = holder.original;
      else delete controller.list;
      try {
        delete controller[LIST_MARK];
      } catch {
        /* see above */
      }
      state.installed.list = false;
    },
  };
}

/**
 * Record one host event for the volume series.
 *
 * The event name comes from the subscription itself, not from the payload: a
 * payload field is a guess, the event we subscribed to is a fact.
 *
 * @param state - State object from {@link createHostState}.
 * @param name - The event name we are counting.
 * @param payload - The event payload, used only for its timestamp when present.
 */
export function noteEvent(state, name, payload) {
  const events = state.events;
  events.total += 1;
  const key = KNOWN_EVENTS.has(name) ? name : "other";
  events.perType[key] = (events.perType[key] || 0) + 1;
  const at = Number(payload?.t) && Number.isFinite(Number(payload.t)) ? Number(payload.t) : Date.now();
  events.window.push(at);
  if (events.window.length > EVENT_WINDOW_MAX) events.window.splice(0, events.window.length - EVENT_WINDOW_MAX);
}

/**
 * Recompute the event rate over the trailing 60 seconds.
 *
 * @param state - State object from {@link createHostState}.
 * @param now - Clock reading, injectable so a test does not sleep.
 */
export function refreshEventRate(state, now = Date.now()) {
  const cutoff = now - 60_000;
  const window = state.events.window;
  while (window.length && window[0] < cutoff) window.shift();
  state.events.perMinute = window.length;
}

/**
 * Sample process memory once.
 *
 * `heapUsed` is what a leak shows up in first; `rss` is what the user feels.
 * Both are recorded, and the series is bounded so a long session cannot grow
 * this plugin's own footprint without limit.
 *
 * @param state - State object from {@link createHostState}.
 * @param now - Clock reading.
 */
export function sampleMemory(state, now = Date.now()) {
  let usage;
  try {
    usage = process.memoryUsage();
  } catch {
    return;
  }
  const at = now;
  state.mem = {
    rss: usage.rss,
    heapUsed: usage.heapUsed,
    heapTotal: usage.heapTotal,
    external: usage.external ?? 0,
    at,
  };
  state.memSeries.push({ t: at, rss: usage.rss, heapUsed: usage.heapUsed });
  if (state.memSeries.length > MEM_SERIES_MAX) state.memSeries.splice(0, state.memSeries.length - MEM_SERIES_MAX);
  state.installed.memory = true;
}

/**
 * A panel-ready snapshot of the host probe.
 *
 * Derived numbers (average list time, growth over the series) are computed
 * here rather than in the browser so the panel stays a renderer.
 *
 * @param state - State object from {@link createHostState}.
 * @returns Plain data, safe to JSON-serialise.
 */
export function snapshotHost(state) {
  const lists = state.lists;
  const series = state.memSeries;
  const first = series[0];
  const last = series[series.length - 1];
  return {
    installed: state.installed,
    uptimeMs: Date.now() - state.startedAt,
    mem: state.mem,
    memSeries: series,
    memGrowth: first && last ? { rss: last.rss - first.rss, heapUsed: last.heapUsed - first.heapUsed, spanMs: last.t - first.t } : null,
    lists: {
      ...lists,
      avgMs: lists.calls ? Math.round((lists.totalMs / lists.calls) * 10) / 10 : 0,
    },
    events: {
      total: state.events.total,
      perType: state.events.perType,
      perMinute: state.events.perMinute,
    },
  };
}
