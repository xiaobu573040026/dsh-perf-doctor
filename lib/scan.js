/**
 * Static cost scanner for DSH plugin bundles.
 *
 * Everything here is derived from files on disk — no browser, no side effects,
 * no timers. That is the whole point of this module: it answers "which plugin
 * is likely eating my frame budget" without making the running app any slower.
 *
 * The score is a HEURISTIC, not a measurement. It ranks suspicion; the runtime
 * sampler in lib/client.js is what turns suspicion into evidence.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

/** Signals we count, with the weight each occurrence contributes to the score. */
export const SIGNALS = [
  { key: "setInterval", pattern: /\bsetInterval\s*\(/g, weight: 8, why: "periodic timer keeps the tab awake" },
  { key: "requestAnimationFrame", pattern: /\brequestAnimationFrame\s*\(/g, weight: 4, why: "per-frame callback runs on every paint" },
  { key: "MutationObserver", pattern: /\bnew\s+MutationObserver\b/g, weight: 6, why: "re-scan on DOM churn during streaming" },
  { key: "IntersectionObserver", pattern: /\bnew\s+IntersectionObserver\b/g, weight: 3, why: "layout-driven callbacks" },
  { key: "ResizeObserver", pattern: /\bnew\s+ResizeObserver\b/g, weight: 3, why: "layout-driven callbacks" },
  { key: "addEventListener", pattern: /\baddEventListener\s*\(/g, weight: 0.5, why: "event fan-out" },
  { key: "setTimeout", pattern: /\bsetTimeout\s*\(/g, weight: 1, why: "one-shot timers, often chained" },
  { key: "fetch", pattern: /\bfetch\s*\(/g, weight: 0.5, why: "network, serialised on the main thread boundary" },
  { key: "querySelectorAll", pattern: /\bquerySelectorAll\s*\(/g, weight: 1.5, why: "full-document scans" },
  { key: "localStorage", pattern: /\blocalStorage\b/g, weight: 0.5, why: "synchronous storage I/O" },
  { key: "createElement", pattern: /\bcreateElement\s*\(/g, weight: 0.2, why: "DOM construction cost" },
  { key: "globalCss", pattern: /(styles\.insert|appendChild\s*\(\s*(style|sheet)|insertRule)\s*\(?/g, weight: 2, why: "injects global stylesheets" },
];

/** One kilobyte of always-resident client JavaScript costs this much. */
const KB_WEIGHT = 1;

/** Levels, tuned so a single 1.8 MB plugin cannot hide under "low". */
export function levelOf(score) {
  if (score >= 900) return "high";
  if (score >= 250) return "mid";
  return "low";
}

/** Read and parse a JSON file, returning null when it is missing or malformed. */
export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Resolve which file inside a package is the browser half.
 * DSH reads `exports["./client"]` first, then `dsh.client.entry`, then `main`.
 */
export function clientEntryOf(pkg) {
  const exp = pkg?.exports;
  if (typeof exp === "string") return exp;
  if (exp && typeof exp === "object") {
    const direct = exp["./client"];
    if (typeof direct === "string") return direct;
    if (direct && typeof direct === "object") {
      const v = direct.default ?? direct.import ?? direct.require;
      if (typeof v === "string") return v;
    }
    for (const key of Object.keys(exp)) {
      if (/client/i.test(key)) {
        const v = exp[key];
        if (typeof v === "string") return v;
      }
    }
  }
  const declared = pkg?.dsh?.client;
  if (declared && typeof declared === "object" && typeof declared.entry === "string") return declared.entry;
  return null;
}

/** Candidate directories a plugin package can live in, in precedence order. */
export function packageRoots(profileDir) {
  return [path.join(profileDir, "node_modules")];
}

/** Resolve `<pkg>` inside the profile's node_modules, honouring links. */
export function resolvePackageDir(profileDir, name) {
  for (const root of packageRoots(profileDir)) {
    const dir = path.join(root, ...name.split("/"));
    try {
      if (fs.statSync(dir).isDirectory()) return fs.realpathSync(dir);
    } catch {
      /* keep looking */
    }
  }
  return null;
}

/** Count every signal in `text`, recording the first line of each kind. */
/**
 * Global targets a client bundle may wrap. Wrapping is legal but not
 * composable: when two bundles patch the same target, calls stack through both
 * wrappers, so the cost doubles and whichever plugin patched first starts
 * seeing the other's behaviour. That is what "two plugins fight each other"
 * looks like in code, and it is invisible to every runtime profiler.
 */
export const PATCH_TARGETS = [
  { key: "window.setTimeout", pattern: /(?:window|globalThis|self)\.setTimeout\s*=/g },
  { key: "window.setInterval", pattern: /(?:window|globalThis|self)\.setInterval\s*=/g },
  { key: "window.requestAnimationFrame", pattern: /(?:window|globalThis|self)\.requestAnimationFrame\s*=/g },
  { key: "window.requestIdleCallback", pattern: /(?:window|globalThis|self)\.requestIdleCallback\s*=/g },
  { key: "window.fetch", pattern: /(?:window|globalThis|self)\.fetch\s*=/g },
  { key: "window.queueMicrotask", pattern: /(?:window|globalThis|self)\.queueMicrotask\s*=/g },
  { key: "console.*", pattern: /\bconsole\.(?:log|warn|error|info|debug)\s*=/g },
  { key: "performance.now", pattern: /\bperformance\.now\s*=/g },
  { key: "EventTarget.prototype", pattern: /\bEventTarget\.prototype\.\w+\s*=/g },
  { key: "Element.prototype", pattern: /\b(?:Element|HTMLElement|Node|Text)\.prototype\.\w+\s*=/g },
  { key: "Storage.prototype", pattern: /\bStorage\.prototype\.\w+\s*=/g },
  { key: "String.prototype", pattern: /\bString\.prototype\.\w+\s*=/g },
  { key: "defineProperty(global)", pattern: /defineProperty\(\s*(?:window|globalThis|self)\s*,/g },
];

/** Which global targets one bundle patches, with counts. */
export function scanPatches(text) {
  const hits = [];
  for (const target of PATCH_TARGETS) {
    target.pattern.lastIndex = 0;
    const match = text.match(target.pattern);
    if (match && match.length) hits.push({ target: target.key, count: match.length });
  }
  return hits;
}

/**
 * Group patchers by target. Anything touched by two or more bundles is a
 * conflict candidate; a single patcher is listed too, because it still costs.
 */
export function conflictMatrix(bundles) {
  const byTarget = new Map();
  for (const bundle of bundles) {
    for (const hit of bundle.patches ?? []) {
      if (!byTarget.has(hit.target)) byTarget.set(hit.target, []);
      const plugins = byTarget.get(hit.target);
      if (!plugins.includes(bundle.name)) plugins.push(bundle.name);
    }
  }
  const rows = [...byTarget.entries()].map(([target, plugins]) => ({
    target,
    plugins,
    risk: plugins.length >= 2 ? "conflict" : "single",
  }));
  rows.sort((a, b) => b.plugins.length - a.plugins.length || a.target.localeCompare(b.target));
  return {
    rows,
    conflicts: rows.filter((row) => row.risk === "conflict"),
    patchers: [...new Set(rows.flatMap((row) => row.plugins))].length,
  };
}

export function countSignals(text) {
  const counts = {};
  const evidence = [];
  for (const sig of SIGNALS) {
    sig.pattern.lastIndex = 0;
    let count = 0;
    let firstIndex = -1;
    let m;
    while ((m = sig.pattern.exec(text)) !== null) {
      count += 1;
      if (firstIndex < 0) firstIndex = m.index;
      if (m[0].length === 0) sig.pattern.lastIndex += 1;
    }
    counts[sig.key] = count;
    if (count > 0 && firstIndex >= 0) {
      const line = text.slice(0, firstIndex).split("\n").length;
      evidence.push({ kind: sig.key, count, line, why: sig.why });
    }
  }
  return { counts, evidence };
}

/** Heuristic resident-cost score. Documented in README so users can argue with it. */
export function scoreOf({ clientBytes = 0, counts = {} }) {
  let score = (clientBytes / 1024) * KB_WEIGHT;
  for (const sig of SIGNALS) score += (counts[sig.key] ?? 0) * sig.weight;
  return Math.round(score * 10) / 10;
}

/**
 * Scan one bundle entry from `dsh.profile.bundles`.
 * Returns a record even when the package is missing (official bundles are
 * resolved by the host loader out of app.asar and never land in node_modules).
 */
export function scanBundle(profileDir, entry) {
  const name = typeof entry === "string" ? entry : entry?.name;
  const id = typeof entry === "string" ? undefined : entry?.id;
  const dir = resolvePackageDir(profileDir, name);
  const pkg = dir ? readJson(path.join(dir, "package.json")) : null;
  const clientRel = clientEntryOf(pkg);
  let clientFile = null;
  let clientBytes = 0;
  let counts = {};
  let evidence = [];
  let patches = [];

  if (dir && clientRel) {
    clientFile = path.resolve(dir, clientRel);
    try {
      const st = fs.statSync(clientFile);
      clientBytes = st.size;
      const text = fs.readFileSync(clientFile, "utf8");
      ({ counts, evidence } = countSignals(text));
      patches = scanPatches(text);
    } catch {
      clientFile = null;
    }
  }

  const score = scoreOf({ clientBytes, counts });
  return {
    id: id ?? name,
    name,
    version: pkg?.version ?? null,
    resolved: Boolean(dir),
    clientFile: clientFile ? path.relative(profileDir, clientFile).replace(/\\/g, "/") : null,
    clientBytes,
    counts,
    evidence,
    patches,
    score,
    level: levelOf(score),
    peerPlugins: Object.keys(pkg?.peerDependencies ?? {}).filter((d) => !d.startsWith("@deepseek-ai/")),
  };
}

/** Resolve the profile directory the same way the host does, best effort. */
export function defaultProfileDir(env = process.env) {
  if (env.DSH_PROFILE_DIR) return env.DSH_PROFILE_DIR;
  const home = env.DSH_HOME || path.join(os.homedir(), ".dsh");
  const profile = env.DSH_PROFILE || "desktop";
  return path.join(home, "profiles", profile);
}

/** Bundles named in `dsh.profile.bundles`, in declaration order. */
export function bundleList(pkg) {
  const list = pkg?.dsh?.profile?.bundles ?? pkg?.dsh?.bundles ?? [];
  return Array.isArray(list) ? list : [];
}

/**
 * Session files are the other half of the memory story. The host's heap is
 * dominated by the sessions it has loaded, and a `session.v4.jsonl.zstd` file of
 * 34 MB expands to hundreds of MB of JSON once parsed — zstd is doing 5–10×, so
 * the file size understates the cost by that factor. These are on-disk numbers,
 * not heap numbers, but on a machine like this one the ranking alone answers
 * "which session should I archive".
 *
 * Layout: <DSH_HOME>/sessions/<workspace-slug>/session-<uuid>/session.v4.jsonl.zstd
 * @param {string} root  <DSH_HOME>/sessions
 * @param {{top?: number, warnMb?: number}} [opts]
 */
export function scanSessions(root, opts = {}) {
  const warnMb = opts.warnMb ?? 8;
  const found = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return { root, count: 0, bytes: 0, top: [], over: 0, warnMb };
  }
  for (const d of dirs) {
    // `.archived` keeps the same <ws>/<session>/layout as the live tree, so it has
    // to be skipped by name — otherwise archived sessions would still be counted
    // as resident and the number would never go down.
    if (d.name.startsWith(".")) continue;
    const wsDir = path.join(root, d.name);
    let entries = [];
    try {
      entries = fs.readdirSync(wsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const file = path.join(wsDir, e.name, "session.v4.jsonl.zstd");
      try {
        const st = fs.statSync(file);
        found.push({ id: e.name, workspace: d.name, bytes: st.size, at: st.mtime.toISOString() });
      } catch {
        continue;
      }
    }
  }
  found.sort((a, b) => b.bytes - a.bytes);
  return {
    root,
    count: found.length,
    bytes: found.reduce((n, s) => n + s.bytes, 0),
    top: found.slice(0, opts.top ?? 5).map((s) => ({ ...s, mb: Math.round((s.bytes / 1048576) * 10) / 10 })),
    over: found.filter((s) => s.bytes / 1048576 >= warnMb).length,
    warnMb,
  };
}

/**
 * Scan a whole profile.
 * @param {string} profileDir
 * @param {{top?: number}} [opts]
 */
export function scanProfile(profileDir, opts = {}) {
  const profilePkg = readJson(path.join(profileDir, "package.json"));
  const entries = bundleList(profilePkg);
  const bundles = entries.map((e) => scanBundle(profileDir, e));
  const present = bundles.filter((b) => b.resolved && b.clientBytes > 0);
  const totalBytes = present.reduce((n, b) => n + b.clientBytes, 0);
  const sorted = [...present].sort((a, b) => b.score - a.score);
  const top = sorted.slice(0, opts.top ?? 8);

  const totals = {};
  for (const sig of SIGNALS) totals[sig.key] = present.reduce((n, b) => n + (b.counts[sig.key] ?? 0), 0);

  // <DSH_HOME>/profiles/<name> -> <DSH_HOME>/sessions
  const sessions = scanSessions(path.resolve(profileDir, "..", "..", "sessions"));

  return {
    profileDir,
    packageCount: entries.length,
    scannedAt: new Date().toISOString(),
    bundles,
    ranked: sorted,
    top,
    patches: conflictMatrix(present),
    sessions,
    totals: {
      ...totals,
      clientBytes: totalBytes,
      withClient: present.length,
      missing: bundles.filter((b) => !b.resolved).map((b) => b.name),
    },
    /** Share of total resident JS held by the top two, as a headline number. */
    concentration: sorted.length
      ? Math.round(((sorted[0].clientBytes + (sorted[1]?.clientBytes ?? 0)) / Math.max(totalBytes, 1)) * 1000) / 10
      : 0,
  };
}
