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
import { archiveSessions, planArchive, restoreSessions, sessionsRootOf } from "./sessions.js";

export const PREFIX = "/perf-doctor/api";

/** Keys the panel may write. Anything else is rejected, not merged. */
export const CONFIG_KEYS = [
  "enabled",
  "lazyTurns",
  "pauseHidden",
  "calmScroll",
  "autoDegrade",
  "lazyMedia",
  "autoSample",
  "degradeBelow",
  "intrinsicMin",
  "intrinsicMax",
  "top",
  "log",
  "sessionArchiveMinAgeMs",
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
export function renderReport(scan, cfg, evidence) {
  const lines = [];
  lines.push("# DSH 客户端性能体检报告", "");
  lines.push(`- 生成时间：${scan.scannedAt}`);
  lines.push(`- profile：\`${scan.profileDir}\``);
  lines.push(
    `- 带浏览器端的插件：${scan.totals.withClient} 个，常驻 JS ${Math.round(scan.totals.clientBytes / 1024)} KB`,
  );
  lines.push(`- 前两名集中度：${scan.concentration}%`);
  if (scan.sessions && scan.sessions.count) {
    const s = scan.sessions;
    const biggest = s.top[0];
    lines.push(
      `- 会话文件：${s.count} 个，共 ${Math.round(s.bytes / 1048576)} MB（zstd 压缩后，解压按 5–10× 放大）；≥${s.warnMb} MB 的 ${s.over} 个，最大 ${biggest.mb} MB（\`${biggest.id}\`）`,
    );
  }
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
  if (scan.sessions && scan.sessions.top.length) {
    lines.push("", "## 会话体积", "");
    lines.push(
      "宿主 heap 的大头是它已加载的会话，不是插件。下表是磁盘上的 zstd 体积——解压后按 5–10× 放大，所以**排序**比绝对值更有用：",
      "",
    );
    lines.push("| 会话 | 工作区 | 体积 | 最后写入 |");
    lines.push("|---|---|---|---|");
    for (const s of scan.sessions.top) {
      lines.push(`| \`${s.id}\` | ${s.workspace} | ${s.mb} MB | ${s.at.slice(0, 16).replace("T", " ")} |`);
    }
    lines.push("");
    lines.push(
      `建议：把超过 ${scan.sessions.warnMb} MB 且已经收尾的会话归档，再重启宿主。这不是"省一点"——减掉的是 heap 里整棵会话树。`,
    );
  }
  lines.push("", "## 修复建议", "");
  if (cfg.lazyTurns) lines.push("- 省渲染：已开启（屏幕外消息跳过布局与绘制）。");
  else lines.push("- 省渲染：**未开启**，长会话滚动会明显更吃力，建议在面板里打开。");
  if (cfg.pauseHidden) lines.push("- 后台暂停：已开启。");
  if (cfg.calmScroll) lines.push("- 滚动稳定化：已开启。");
  if (evidence) {
    const metrics = Array.isArray(evidence.metrics) ? evidence.metrics : [];
    const m = metrics[metrics.length - 1] || null;
    lines.push("", "## 实测证据（来自浏览器，不是静态推测）", "");
    if (m) {
      if (m.at) lines.push(`- 采样时间：${m.at}`);
      if (typeof m.fps === "number") {
        lines.push(`- 帧率：${m.fps} fps${typeof m.loaf === "number" ? `，累计 ${m.loaf} 个超过 50ms 的帧` : ""}`);
      }
      if (m.budget && typeof m.budget.dur === "number") {
        const pct = m.budget.pct || {};
        lines.push(
          `- 帧预算：${m.budget.dur}ms/帧（脚本 ${pct.script ?? 0}% · 样式与布局 ${pct.style ?? 0}% · 强制同步布局 ${pct.forced ?? 0}%）`,
        );
      }
      if (m.dom) lines.push(`- DOM：${m.dom.now} 个节点（峰值 ${m.dom.peak}，增长 ${m.dom.growth ?? 0}）`);
      if (Array.isArray(m.sources) && m.sources.length) {
        lines.push(`- 最耗帧来源：${m.sources.slice(0, 3).map((s) => `\`${s.name}\` ${s.ms}ms`).join("，")}`);
      }
      if (m.media) lines.push(`- 媒体懒加载已处理：图片 ${m.media.images}、视频 ${m.media.videos}`);
      if (Array.isArray(m.offenders) && m.offenders.length) {
        lines.push(`- 卡顿取样归因：${m.offenders.map((o) => `\`${o.name}\` ${o.ms}ms×${o.calls}`).join("，")}`);
      }
      if (m.autoSampleAt) lines.push(`- 最近一次自动取证：${m.autoSampleAt}`);
      if (m.degrade && m.degrade.level) lines.push(`- 自动降级：L${m.degrade.level}（${m.degrade.fps || "—"} fps 时触发）`);
    } else {
      lines.push("- 还没有实测数据：打开「设置 → 性能」，采样 20 秒后再导出。");
    }
    const probes = Array.isArray(evidence.probes) ? evidence.probes : [];
    const p = probes[probes.length - 1];
    if (p && p.note) lines.push(`- DOM 自证：\`${p.note}\``);

    const ab = Array.isArray(evidence.ab) ? evidence.ab : [];
    const lastBase = [...ab].reverse().find((r) => r.kind === "base" && r.sample);
    const lastAfter = [...ab].reverse().find((r) => r.kind === "after" && r.sample);
    if (lastBase && lastAfter) {
      const d = (k) => {
        const a = Number(lastBase.sample[k]);
        const b = Number(lastAfter.sample[k]);
        if (!Number.isFinite(a) || !Number.isFinite(b)) return "—";
        const diff = Math.round((b - a) * 10) / 10;
        return `${diff >= 0 ? "+" : ""}${diff}`;
      };
      lines.push(
        `- A/B：帧率 ${d("fps")}、最低帧 ${d("minFps")}、卡顿帧 ${d("stallFrames")}（基线 ${lastBase.sample.fps ?? "—"} → 对比 ${lastAfter.sample.fps ?? "—"}）`,
      );
    } else {
      lines.push("- A/B：还没有成对的基线/对比采样（面板里「测基线 20 秒」→ 改开关 → 「测对比 20 秒」）。");
    }

    const toggles = Array.isArray(evidence.toggles) ? evidence.toggles.slice(-3) : [];
    if (toggles.length) {
      const desc = toggles.map((t) => {
        const who = t.name || (Array.isArray(t.targets) ? `${t.targets.length} 个` : "—");
        return `${t.kind === "toggle-all" ? "批量" : ""}${t.enabled === false ? "暂停" : "恢复"} ${who}`;
      });
      lines.push(`- 最近操作：${desc.join("；")}`);
    }
  }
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
 * Remount this plugin inside the running loader: disable the live entries (their
 * fiber is disposed, so the old instance releases webServer routes), then
 * `loader.create({ name })` mounts a fresh one and `apply()` runs again.
 *
 * It rebuilds the *fiber*, not the module. Node's ESM cache is keyed by URL, so
 * lib/*.js is NOT re-evaluated — code changes still need a host restart. That is
 * a measured limit, not an oversight (README §13, v0.9.0 correction). Only ever
 * targets this package; other plugins and host bundles keep their own lifecycle.
 * If creation fails we re-enable what we disabled, so a failed reload never
 * leaves the plugin dead.
 */
export const SELF_NAME = "dsh-perf-doctor";

export async function reloadSelf(loader, { ms = 5000 } = {}) {
  if (!loader || typeof loader.create !== "function" || typeof loader.entries !== "function") {
    return { ok: false, reason: "no-loader" };
  }
  const entries = findEntries(loader, SELF_NAME);
  if (!entries.length) return { ok: false, reason: "not-loaded" };
  const disabled = [];
  for (const entry of entries) {
    const r = await toggleEntry(entry, true, ms);
    if (!r.ok) {
      for (const e of disabled) await toggleEntry(e, false, ms);
      return { ok: false, reason: `disable failed: ${r.reason}` };
    }
    disabled.push(entry);
  }
  try {
    const id = await loader.create({ name: SELF_NAME });
    return { ok: true, id };
  } catch (e) {
    for (const entry of disabled) await toggleEntry(entry, false, ms);
    return { ok: false, reason: `create failed: ${String(e && e.message ? e.message : e)}` };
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
  const sampleFile = path.join(stateDir, "sample.json");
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

  /* Parse a whole jsonl file, then keep the tail. Reading only the tail bytes
     is tempting but a torn final line (the writer is not atomic) would then
     eat the whole batch — see the readMetrics bug fixed in 0.2.0. */
  function readJsonl(file, limit) {
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      return [];
    }
    const rows = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        /* skip torn line */
      }
    }
    return limit ? rows.slice(-limit) : rows;
  }

  function ensureDirs() {
    fs.mkdirSync(stateDir, { recursive: true });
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

  // Host-side numbers the browser cannot see: list payload size, event volume,
  // process memory. Read-only; the panel renders them as-is.
  add({
    kind: "exact",
    path: `${PREFIX}/host`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      if (req.method !== "GET") return send(res, 405, { ok: false, error: "method" });
      try {
        const host = typeof options.host === "function" ? options.host() : null;
        send(res, 200, { ok: true, host });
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
        const md = renderReport(scan, currentConfig(), {
          metrics: readJsonl(metricsFile, 3),
          probes: readJsonl(path.join(stateDir, "probe.jsonl"), 2),
          toggles: readJsonl(auditFile, 5),
          ab: readJsonl(abFile, 6),
        });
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

  // Archiving is the one action that can lower the host's resident heap. The
  // session tree is loaded at startup (measured 2026-12-12: 108 sessions, 200 MB
  // of zstd on disk, 1.0–1.2 GB heap), so moving a session out of `sessions/` is
  // what actually shrinks the next start. Reversible by design: the directory is
  // renamed into `sessions/.archived/<ws>/<id>`, never deleted, and `restore`
  // moves it back. Sessions that may still be writing are never touched because
  // `planArchive` rejects anything touched within `sessionArchiveMinAgeMs`.
  const sessionsRoot = () => sessionsRootOf(getProfileDir());
  const archiveMinAge = () => {
    const v = Number(currentConfig().sessionArchiveMinAgeMs);
    return Number.isFinite(v) && v >= 0 ? v : 3_600_000;
  };
  const readIds = (body) =>
    Array.isArray(body.ids) ? body.ids.filter((x) => typeof x === "string").slice(0, 64) : [];

  add({
    kind: "exact",
    path: `${PREFIX}/sessions/archive`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      if (req.method !== "POST") return send(res, 405, { ok: false, error: "method" });
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        const ids = readIds(body);
        if (!ids.length) return send(res, 400, { ok: false, error: "no-ids" });
        const root = sessionsRoot();
        const minAgeMs = archiveMinAge();
        if (body.dryRun) {
          const plan = planArchive(root, ids, { minAgeMs });
          return send(res, 200, {
            ok: true,
            dryRun: true,
            root,
            willArchive: plan.ok.map((s) => ({ id: s.id, workspace: s.workspace, bytes: s.bytes })),
            skipped: plan.skip,
          });
        }
        const result = archiveSessions(root, ids, { minAgeMs });
        cache = null;
        appendAudit({
          at: new Date().toISOString(),
          kind: "archive-sessions",
          ids: result.archived.map((a) => a.id),
          bytes: result.archived.reduce((n, a) => n + (a.bytes || 0), 0),
          skipped: result.skipped.length,
        });
        send(res, 200, { ok: true, ...result });
      } catch (e) {
        send(res, 400, { ok: false, error: String(e && e.message ? e.message : e) });
      }
    },
  });

  add({
    kind: "exact",
    path: `${PREFIX}/sessions/restore`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      if (req.method !== "POST") return send(res, 405, { ok: false, error: "method" });
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        const ids = readIds(body);
        if (!ids.length) return send(res, 400, { ok: false, error: "no-ids" });
        const result = restoreSessions(sessionsRoot(), ids);
        cache = null;
        appendAudit({
          at: new Date().toISOString(),
          kind: "restore-sessions",
          ids: result.restored.map((a) => a.id),
          skipped: result.skipped.length,
        });
        send(res, 200, { ok: true, ...result });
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

  // A cheap channel the browser polls so the host half can ask for a sampling
  // run (or a reload) without a page refresh: POST /sample drops a token, /ping
  // hands it back, and the client starts the sampler when the token is newer
  // than the last one it saw.
  function readSampleRequest() {
    try {
      return JSON.parse(fs.readFileSync(sampleFile, "utf8"));
    } catch {
      return null;
    }
  }

  add({
    kind: "exact",
    path: `${PREFIX}/ping`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      send(res, 200, { ok: true, at: new Date().toISOString(), sample: readSampleRequest() });
    },
  });

  add({
    kind: "exact",
    path: `${PREFIX}/sample`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      if (req.method !== "POST") return send(res, 405, { ok: false, error: "method" });
      let body = {};
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch (e) {
        return send(res, 400, { ok: false, error: String(e && e.message ? e.message : e) });
      }
      const ms = Math.min(60000, Math.max(3000, Number(body.ms) || 8000));
      const token = { at: new Date().toISOString(), ms };
      try {
        fs.mkdirSync(stateDir, { recursive: true });
        fs.writeFileSync(sampleFile, JSON.stringify(token), "utf8");
      } catch (e) {
        return send(res, 500, { ok: false, error: String(e && e.message ? e.message : e) });
      }
      send(res, 202, { ok: true, ...token });
    },
  });

  // Live enable/disable. Nothing is written to disk: the loader entry is flipped,
  // the fiber is disposed, and a refresh reloads the page from the same profile.
  // That makes "does pausing this plugin help?" a two-click experiment.
  add({
    kind: "exact",
    path: `${PREFIX}/reload`,
    handler: async (req, res) => {
      if (!sameOrigin(req)) return send(res, 403, { ok: false, error: "cross-origin" });
      if (req.method !== "POST") return send(res, 405, { ok: false, error: "POST only" });
      if (!loader) return send(res, 503, { ok: false, error: "no-loader" });
      send(res, 202, {
        ok: true,
        reloading: true,
        note: "宿主会重建插件实例并重跑 apply()；lib/*.js 的代码改动仍需重启 DeepSeekRuntime，界面改动刷新页面即可",
      });
      setTimeout(() => {
        reloadSelf(loader)
          .then((r) => appendAudit({ at: new Date().toISOString(), kind: "reload", ...r }))
          .catch((e) => appendAudit({ at: new Date().toISOString(), kind: "reload", ok: false, reason: String(e) }));
      }, 150);
    },
  });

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
