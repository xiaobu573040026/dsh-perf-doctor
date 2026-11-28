/**
 * dsh-perf-doctor — host half.
 *
 * Owns three things:
 *   1. configuration (patch row + panel-saved overrides, panel wins)
 *   2. the static scan endpoint the client panel reads
 *   3. a Markdown report you can hand to an agent or paste into an issue
 *
 * Deliberately imports nothing from @deepseek-ai/* — the host loader resolves
 * those, and third-party plugins must not pin them.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mountApi } from "./api.js";
import { defaultProfileDir, scanProfile } from "./scan.js";

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const name = "dsh-perf-doctor";

export const inject = ["webServer"];

const DEFAULTS = {
  enabled: true,
  lazyTurns: true,
  pauseHidden: true,
  calmScroll: true,
  autoDegrade: true,
  degradeBelow: 45,
  lazyMedia: true,
  autoSample: true,
  intrinsicMin: 160,
  intrinsicMax: 900,
  top: 8,
  log: true,
  profileDir: "",
  stateDir: "",
};

function clamp(value, min, max, fallback) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function defaultStateDir() {
  if (process.env.DSH_PERF_DOCTOR_STATE) return process.env.DSH_PERF_DOCTOR_STATE;
  return path.join(PKG_ROOT, ".state");
}

function readStateConfig(stateDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8"));
  } catch {
    return {};
  }
}

export function loadConfig(raw = {}) {
  const stateDir = typeof raw.stateDir === "string" && raw.stateDir ? raw.stateDir : defaultStateDir();
  // Panel values are saved into <stateDir>/config.json and must win over the
  // patch row, otherwise every restart silently reverts the user's toggles.
  const cfg = { ...DEFAULTS, ...raw, ...readStateConfig(stateDir) };
  return {
    enabled: cfg.enabled !== false,
    lazyTurns: cfg.lazyTurns !== false,
    pauseHidden: cfg.pauseHidden !== false,
    calmScroll: cfg.calmScroll !== false,
    autoDegrade: cfg.autoDegrade !== false,
    lazyMedia: cfg.lazyMedia !== false,
    autoSample: cfg.autoSample !== false,
    degradeBelow: clamp(cfg.degradeBelow, 10, 120, DEFAULTS.degradeBelow),
    intrinsicMin: clamp(cfg.intrinsicMin, 40, 2000, DEFAULTS.intrinsicMin),
    intrinsicMax: clamp(cfg.intrinsicMax, 120, 4000, DEFAULTS.intrinsicMax),
    top: clamp(cfg.top, 3, 40, DEFAULTS.top),
    log: cfg.log !== false,
    profileDir: typeof cfg.profileDir === "string" ? cfg.profileDir : "",
    stateDir,
  };
}

function describeVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function apply(ctx, rawConfig) {
  const cfg = loadConfig(rawConfig || {});
  const version = describeVersion();

  const record = (event) => {
    if (!cfg.log) return;
    try {
      fs.mkdirSync(cfg.stateDir, { recursive: true });
      fs.appendFileSync(path.join(cfg.stateDir, "events.jsonl"), JSON.stringify({ t: new Date().toISOString(), ...event }) + "\n");
    } catch {
      /* logging must never break the host */
    }
  };

  try {
    record({ kind: "apply", version, cfg: { ...cfg, stateDir: cfg.stateDir } });
  } catch {
    /* ignore */
  }

  if (!cfg.enabled) {
    record({ kind: "disabled" });
    return;
  }

  ctx.inject(["webServer"], (wctx) => {
    try {
      ctx.effect(
        () =>
          mountApi(wctx.webServer, {
            profileDir: cfg.profileDir || undefined,
            stateDir: cfg.stateDir,
            cfg: () => cfg,
            version,
            // The cordis loader is what makes a live pause possible: patching a
            // plugin's entry disposes its fiber without touching any file, so a
            // page refresh brings it back. Optional — without it the panel only
            // reports, it never toggles.
            loader: wctx.loader ?? null,
          }),
        "perf-doctor: /perf-doctor/api routes",
      );
      record({ kind: "api", prefix: "/perf-doctor/api", loader: Boolean(wctx.loader) });
    } catch (e) {
      record({ kind: "api-error", error: String(e && e.message ? e.message : e) });
    }
  });

  // Warm the scan cache once so the panel has numbers the moment it opens.
  try {
    const dir = cfg.profileDir || defaultProfileDir();
    const scan = scanProfile(dir);
    record({
      kind: "scan",
      dir,
      packages: scan.packageCount,
      withClient: scan.totals.withClient,
      kb: Math.round(scan.totals.clientBytes / 1024),
      top: scan.ranked.slice(0, 3).map((b) => `${b.name}:${b.score}`),
    });
  } catch (e) {
    record({ kind: "scan-error", error: String(e && e.message ? e.message : e) });
  }
}
