/**
 * HTTP surface for dsh-perf-doctor.
 *
 * The browser half talks to these routes with plain fetch(); nothing here is
 * authenticated by the host, so every handler re-checks the request origin and
 * only ever returns data derived from files the user already owns.
 */
import fs from "node:fs";
import path from "node:path";
import { scanProfile, defaultProfileDir } from "./scan.js";

export const PREFIX = "/perf-doctor/api";

/** Keys the panel may write. Anything else is rejected, not merged. */
export const CONFIG_KEYS = [
  "enabled",
  "lazyTurns",
  "pauseHidden",
  "calmScroll",
  "autoDegrade",
  "lazyMedia",
  "degradeBelow",
  "intrinsicMin",
  "intrinsicMax",
  "top",
  "log",
];

const MAX_BODY = 16 * 1024;
const PROBE_MAX_BYTES = 2 * 1024 * 1024;
const METRICS_MAX_BYTES = 4 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Same-origin only; a missing Origin header is treated as a local tool call. */
export function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const url = new URL(origin);
    const host = req.headers.host || "";
    if (url.host === host) return true;
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return true;
  } catch {
    return false;
  }
  return false;
}

function send(res, status, payload, type = "application/json; charset=utf-8") {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("content-type", type);
  res.setHeader("cache-control", "no-store");
  res.end(body);
}

/** Markdown report: the artefact you hand to an agent (or paste in an issue). */
export function renderReport(scan, cfg) {
  const lines = [];
  lines.push("# DSH 客户端性能体检报告", "");
  lines.push(`- 生成时间：${scan.scannedAt}`);
  lines.push(`- profile：\`${scan.profileDir}\``);
  lines.push(
    `- 带浏览器端的插件：${scan.totals.withClient} 个，常驻 JS ${Math.round(scan.totals.clientBytes / 1024)} KB`,
  );
  lines.push(`- 前两名集中度：${scan.concentration}%`);
  if (scan.totals.missing.length) {
    lines.push(`- 由宿主 loader 提供（不在 node_modules）：${scan.totals.missing.join("、")}`);
  }
  lines.push("", "## 排行", "");
  lines.push("| # | 插件 | 版本 | 常驻 JS | setInterval | rAF | MutationObserver | 监听器 | 嫌疑分 |");
  lines.push("|---|---|---|---|---|---|---|---|---|");
  scan.ranked.forEach((b, i) => {
    lines.push(
      `| ${i + 1} | ${b.name} | ${b.version ?? "—"} | ${Math.round(b.clientBytes / 1024)} KB | ${b.counts.setInterval ?? 0} | ${b.counts.requestAnimationFrame ?? 0} | ${b.counts.MutationObserver ?? 0} | ${b.counts.addEventListener ?? 0} | ${b.score} |`,
    );
  });
  const worst = scan.ranked.slice(0, 3);
  if (worst.length) {
    lines.push("", "## 结论", "");
    worst.forEach((b) => {
      const bits = [];
      if (b.counts.setInterval) bits.push(`${b.counts.setInterval} 处 setInterval`);
      if (b.counts.requestAnimationFrame) bits.push(`${b.counts.requestAnimationFrame} 处 rAF`);
      if (b.counts.MutationObserver) bits.push(`${b.counts.MutationObserver} 个 MutationObserver`);
      lines.push(`- \`${b.name}\`：${Math.round(b.clientBytes / 1024)} KB，${bits.join("，") || "无高频回调"}。`);
    });
    lines.push("");
    lines.push("嫌疑分是静态启发式（体积 + 高频回调数量），用来排序，不是实测。实测请到「设置 → 性能」里采样 20 秒。");
  }
  lines.push("", "## 修复建议", "");
  if (cfg.lazyTurns) lines.push("- 省渲染：已开启（屏幕外消息跳过布局与绘制）。");
  else lines.push("- 省渲染：**未开启**，长会话滚动会明显更吃力，建议在面板里打开。");
  if (cfg.pauseHidden) lines.push("- 后台暂停：已开启。");
  if (cfg.calmScroll) lines.push("- 滚动稳定化：已开启。");
  lines.push("", "## 全局 API 改写", "");
  const patches = scan.patches;
  if (patches && patches.rows.length) {
    for (const row of patches.rows) {
      const tag = row.risk === "conflict" ? "冲突" : "单例";
      lines.push(`- [${tag}] \`${row.target}\` ← ${row.plugins.map((n) => `\`${n}\``).join(", ")}`);
    }
    if (!patches.conflicts.length) {
      lines.push("", "没有两个插件改写同一个全局 API，所以卡顿不是插件互相打架造成的。");
    }
  } else {
    lines.push("- 没有插件改写全局 API（setTimeout / fetch / Element.prototype 等）。");
  }

  lines.push("", "## 可以安全关闭的插件", "");
  lines.push("下面这些插件没有其它插件依赖它，关掉不影响主流程（按需再开）：");
  const leaves = scan.ranked.filter((b) => b.peerPlugins.length === 0).map((b) => b.name);
  lines.push(leaves.length ? leaves.map((n) => `- \`${n}\``).join("\n") : "- （无）");
  lines.push("");
  return lines.join("\n");
}

/**
 * Plugins the panel must never pause: the host's own bundles resolve from
 * app.asar and pausing one can wedge the whole UI, dsh-plugin is the recovery
 * path if this plugin misbehaves, and pausing our own host half would leave a
 * cross-module entry dangling with no way to re-enable it from the panel.
 */
export const LIVE_PROTECTED = new Set(["dsh-perf-doctor", "dsh-plugin"]);

export function isProtected(name) {
  if (typeof name !== "string" || !name) return true;
  return LIVE_PROTECTED.has(name) || name.startsWith("@deepseek-ai/");
}

/** Live entries with their disabled flag; a missing loader yields an empty map. */
export function liveEntries(loader) {
  const out = new Map();
  if (!loader || typeof loader.entries !== "function") return out;
  try {
    for (const entry of loader.entries()) {
      const name = entry?.options?.name;
      if (typeof name === "string" && name) out.set(name, entry.options?.disabled === true);
    }
  } catch {
    /* loader shape changed: report nothing rather than throw */
  }
  return out;
}

function findEntries(loader, name) {
  const hits = [];
  if (!loader || typeof loader.entries !== "function") return hits;
  try {
    for (const entry of loader.entries()) {
      const n = entry?.options?.name;
      if (typeof n !== "string") continue;
      if (n === name || n.startsWith(`${name}/`)) hits.push(entry);
    }
  } catch {
    /* ignore */
  }
  return hits;
}

/**
 * A live pause is `entry.update({ disabled })` — no file changes, so a page
 * refresh restores the plugin. Disposal can hang, so every call is raced
 * against a deadline instead of trusting it.
 */
async function toggleEntry(entry, disabled, ms = 5000) {
  try {
    await Promise.race([
      Promise.resolve(entry.update({ disabled }, false, true)),
      new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout")), ms);
        if (typeof timer === "object" && timer && typeof timer.unref === "function") timer.unref();
      }),
    ]);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e) };
  }
}

/**
 * Mount every route. Returns a disposer that unregisters them all.
 * @param {{register: Function}} webServer
 * @param {{profileDir?: string, stateDir: string, cfg: () => any, version: string}} options
 */
export function mountApi(webServer, options) {
  const stateDir = options.stateDir;
  const configFile = path.join(stateDir, "config.json");
  const metricsFile = path.join(stateDir, "metrics.jsonl");
  const auditFile = path.join(stateDir, "toggles.jsonl");
  const abFile = path.join(stateDir, "ab.jsonl");
  const loader = options.loader ?? null;
  let cache = null;

  const getProfileDir = () => options.profileDir || defaultProfileDir();

  function currentScan(force) {
    const dir = getProfileDir();
    if (!force && cache && cache.dir === dir && Date.now() - cache.at < 60_000) return cache.scan;
    const scan = scanProfile(dir);
    cache = { dir, at: Date.now(), scan };
    return scan;
  }

  function readConfigFile() {
    try {
      return JSON.parse(fs.readFileSync(configFile, "utf8"));
    } catch {
      return {};
    }
  }

  function currentConfig() {
    const live = typeof options.cfg === "function" ? options.cfg() : {};
    return { ...live, ...readConfigFile() };
  }

  function writeConfigFile(patch) {
    fs.mkdirSync(stateDir, { recursive: true });
    const merged = { ...readConfigFile(), ...patch };
    fs.writeFileSync(configFile, JSON.stringify(merged, null, 2), "utf8");
    return merged;
  }

  function appendProbe(entry) {
    const file = path.join(stateDir, "probe.jsonl");
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      if (fs.existsSync(file) && fs.statSync(file).size > PROBE_MAX_BYTES) {
        fs.renameSync(file, `${file}.1`);
      }
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      /* probing is diagnostic only; never let it break the request */
    }
  }

  function appendMetric(entry) {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      if (fs.existsSync(metricsFile) && fs.statSync(metricsFile).size > METRICS_MAX_BYTES) {
        fs.renameSync(metricsFile, `${metricsFile}.1`);
      }
      fs.appendFileSync(metricsFile, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      /* telemetry must never break the page */
    }
  }

  /** A/B samples are small and rare: append-only, rotated like the probe log. */
  function appendAb(entry) {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      if (fs.existsSync(abFile) && fs.statSync(abFile).size > PROBE_MAX_BYTES) {
        fs.renameSync(abFile, `${abFile}.1`);
      }
      fs.appendFileSync(abFile, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      /* measurement history is a convenience, never a blocker */
    }
  }

  function appendAudit(entry) {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.appendFileSync(auditFile, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      /* an audit trail that can break the toggle is worse than none */
    }
  }

  /** Last N metrics snapshots, oldest first; a torn line is skipped, not fatal. */
  function readMetrics(limit) {
    let text = "";
    try {
      text = fs.readFileSync(metricsFile, "utf8");
    } catch {
      return [];
    }
    const lines = text.split("\n").filter(Boolean);
    const parsed = [];
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line));
      } catch {
        /* a torn write must not hide the complete snapshots around it */
      }
    }
    return parsed.slice(-limit);
  }

  const disposers = [];
  const add = (route) => disposers.push(webServer.register(route));

  add({
    kind: "exact",
    path: `${PREFIX}/scan`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      try {
        const force = /[?&]fresh=1/.test(req.url || "");
        send(res, 200, { ok: true, version: options.version, scan: currentScan(force) });
      } catch (e) {
        send(res, 500, { ok: false, error: String(e && e.message ? e.message : e) });
      }
    },
  });

  add({
    kind: "exact",
    path: `${PREFIX}/config`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      if (req.method === "GET") {
        return send(res, 200, { ok: true, config: currentConfig() });
      }
      if (req.method !== "POST") return send(res, 405, { ok: false, error: "method" });
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        const patch = {};
        for (const key of CONFIG_KEYS) {
          if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key];
        }
        if (!Object.keys(patch).length) return send(res, 400, { ok: false, error: "no-known-keys" });
        const merged = writeConfigFile(patch);
        send(res, 200, { ok: true, config: merged, written: Object.keys(patch) });
      } catch (e) {
        send(res, 400, { ok: false, error: String(e && e.message ? e.message : e) });
      }
    },
  });

  add({
    kind: "exact",
    path: `${PREFIX}/report`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      try {
        const scan = currentScan(/[?&]fresh=1/.test(req.url || ""));
        const md = renderReport(scan, currentConfig());
        send(res, 200, md, "text/markdown; charset=utf-8");
      } catch (e) {
        send(res, 500, { ok: false, error: String(e && e.message ? e.message : e) });
      }
    },
  });

  // The panel reports which DOM selectors actually matched. That is the only way
  // to learn the host's real markup on this machine: the host bundles live in
  // app.asar and cannot be read from Node.
  add({
    kind: "exact",
    path: `${PREFIX}/probe`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      if (req.method !== "POST") return send(res, 405, { ok: false, error: "method" });
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        const hits = Array.isArray(body.hits) ? body.hits.slice(0, 60) : [];
        const entry = {
          at: new Date().toISOString(),
          kind: String(body.kind || "dom").slice(0, 40),
          hits,
          note: String(body.note || "").slice(0, 400),
        };
        appendProbe(entry);
        send(res, 200, { ok: true, recorded: entry.hits.length });
      } catch (e) {
        send(res, 400, { ok: false, error: String(e && e.message ? e.message : e) });
      }
    },
  });

  // Frame-budget telemetry. The browser posts one snapshot every 15 seconds;
  // keeping it as JSONL lets the panel draw a trend and lets two runs be diffed
  // after a setting change, which is the only way to know a fix helped.
  add({
    kind: "exact",
    path: `${PREFIX}/metrics`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      if (req.method !== "POST") return send(res, 405, { ok: false, error: "method" });
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        appendMetric({ ...body, at: body.at || new Date().toISOString() });
        send(res, 200, { ok: true });
      } catch (e) {
        send(res, 400, { ok: false, error: String(e && e.message ? e.message : e) });
      }
    },
  });

  add({
    kind: "exact",
    path: `${PREFIX}/history`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      try {
        const asked = Number(/[?&]limit=(\d+)/.exec(req.url || "")?.[1] || 120);
        const limit = Math.max(1, Math.min(500, Number.isFinite(asked) ? asked : 120));
        const rows = readMetrics(limit);
        send(res, 200, { ok: true, count: rows.length, rows });
      } catch (e) {
        send(res, 500, { ok: false, error: String(e && e.message ? e.message : e) });
      }
    },
  });

  // Live enable/disable. Nothing is written to disk: the loader entry is flipped,
  // the fiber is disposed, and a refresh reloads the page from the same profile.
  // That makes "does pausing this plugin help?" a two-click experiment.
  add({
    kind: "exact",
    path: `${PREFIX}/plugins`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      try {
        const scan = currentScan(/[?&]fresh=1/.test(req.url || ""));
        const live = liveEntries(loader);
        const rows = scan.bundles
          .filter((b) => b.resolved && b.clientBytes > 0)
          .map((b) => {
            const running = live.has(b.name);
            const disabled = running ? live.get(b.name) === true : false;
            let reason = "";
            if (!loader) reason = "no-loader";
            else if (isProtected(b.name)) reason = "protected";
            else if (!running) reason = "not-loaded";
            return {
              name: b.name,
              version: b.version,
              kb: Math.round(b.clientBytes / 1024),
              score: b.score,
              level: b.level,
              disabled,
              live: running,
              toggleable: Boolean(loader) && running && !isProtected(b.name),
              reason,
            };
          });
        send(res, 200, { ok: true, loader: Boolean(loader), rows });
      } catch (e) {
        send(res, 500, { ok: false, error: String(e && e.message ? e.message : e) });
      }
    },
  });

  add({
    kind: "exact",
    path: `${PREFIX}/toggle`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      if (req.method !== "POST") return send(res, 405, { ok: false, error: "method" });
      let body;
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch (e) {
        return send(res, 400, { ok: false, error: String(e && e.message ? e.message : e) });
      }
      const enabled = body.enabled !== false;
      if (body.all === true) {
        if (!loader) return send(res, 501, { ok: false, error: "no-loader" });
        const names = [];
        for (const n of liveEntries(loader).keys()) {
          if (!isProtected(n)) names.push(n);
        }
        const done = [];
        for (const n of names) {
          const entries = findEntries(loader, n);
          const results = [];
          for (const entry of entries) results.push(await toggleEntry(entry, !enabled));
          done.push({ name: n, ok: results.length > 0 && results.every((r) => r.ok), entries: entries.length });
        }
        const ok = done.every((d) => d.ok);
        appendAudit({
          at: new Date().toISOString(),
          kind: "toggle-all",
          enabled,
          ok,
          count: done.length,
          targets: done.map((d) => d.name),
        });
        return send(res, ok ? 200 : 500, {
          ok,
          all: true,
          enabled,
          names: done.map((d) => d.name),
          results: done,
          needsReload: ok,
          note: ok ? "全部第三方插件的服务端部分已停，刷新页面后它们的界面一起摘除" : "部分条目切换失败，看 results",
        });
      }
      const name = String(body.name || "");
      if (!name) return send(res, 400, { ok: false, error: "name-required" });
      if (isProtected(name)) return send(res, 403, { ok: false, error: "protected", name });
      if (!loader) return send(res, 501, { ok: false, error: "no-loader", name });
      const entries = findEntries(loader, name);
      if (!entries.length) return send(res, 404, { ok: false, error: "not-loaded", name });
      const results = [];
      for (const entry of entries) results.push(await toggleEntry(entry, !enabled));
      const ok = results.every((r) => r.ok);
      appendAudit({
        at: new Date().toISOString(),
        kind: "toggle",
        name,
        enabled,
        ok,
        entries: entries.length,
        results,
      });
      send(res, ok ? 200 : 500, {
        ok,
        name,
        enabled,
        results,
        needsReload: ok,
        note: ok ? "刷新页面后该插件的界面会摘除，服务端已停止它的定时器与监听" : "宿主可能需要在设置里重启",
      });
    },
  });

  add({
    kind: "exact",
    path: `${PREFIX}/compare`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      if (req.method !== "POST") return send(res, 405, { ok: false, error: "method" });
      let body;
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch (e) {
        return send(res, 400, { ok: false, error: String(e && e.message ? e.message : e) });
      }
      const kind = body.kind === "after" ? "after" : "base";
      const sample = body.sample && typeof body.sample === "object" ? body.sample : {};
      appendAb({ at: new Date().toISOString(), kind, sample });
      send(res, 200, { ok: true, kind });
    },
  });

  return () => {
    for (const dispose of disposers) {
      try {
        if (typeof dispose === "function") dispose();
      } catch {
        /* keep unmounting */
      }
    }
    cache = null;
  };
}
