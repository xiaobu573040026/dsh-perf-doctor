#!/usr/bin/env node
/**
 * perf-doctor CLI — the same static scan, in a terminal, with no browser open.
 *
 *   node bin/doctor.mjs                     human table for the active profile
 *   node bin/doctor.mjs --json              machine readable
 *   node bin/doctor.mjs --report out.md     write the Markdown report
 *   node bin/doctor.mjs --dir <profile>     scan another profile directory
 *   node bin/doctor.mjs --history --limit 20  recent frame-budget snapshots
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultProfileDir, scanProfile } from "../lib/scan.js";
import { renderReport } from "../lib/api.js";
import { lastApplyVersion } from "../lib/lastrun.js";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const value = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};

const cfg = { lazyTurns: true, pauseHidden: true, calmScroll: true };
const dir = value("dir", defaultProfileDir());

if (!fs.existsSync(dir)) {
  console.error(`找不到 profile 目录：${dir}`);
  console.error("用 --dir 指定，或设置 DSH_PROFILE_DIR。");
  process.exit(1);
}

const stateDir =
  process.env.DSH_PERF_DOCTOR_STATE || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".state");

if (flag("history")) {
  const limit = Math.max(1, Number(value("limit", 20)) || 20);
  const file = path.join(stateDir, "metrics.jsonl");
  if (!fs.existsSync(file)) {
    console.log(`还没有帧预算快照：${file}`);
    console.log("装上插件、用一会儿界面，宿主半每 15 秒会写一条；也可以直接看面板的趋势折线。");
    process.exit(0);
  }
  const rows = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      /* a torn tail line is expected after a crash; skip it */
    }
  }
  const tail = rows.slice(-limit);
  console.log("");
  console.log(`  最近 ${tail.length} 条帧预算快照（共 ${rows.length} 条，${file}）`);
  console.log("");
  console.log("  时间        帧率  卡顿帧  脚本%  样式%  强同%  DOM");
  console.log("  ───────────────────────────────────────────────────");
  for (const r of tail) {
    const t = r.at ? new Date(r.at).toLocaleTimeString("zh-CN", { hour12: false }) : "—";
    const b = r.budget || {};
    const pct = b.pct || {};
    const pad = (v, n) => String(v ?? "—").padStart(n);
    console.log(
      `  ${String(t).padEnd(10)}${pad(Math.round(r.fps ?? 0), 5)}${pad(b.frames ?? 0, 7)}${pad(pct.script ?? 0, 7)}${pad(
        pct.style ?? 0,
        7,
      )}${pad(pct.forced ?? 0, 6)}${pad(r.dom && r.dom.now != null ? r.dom.now : "—", 7)}`,
    );
  }
  console.log("");
  process.exit(0);
}

const scan = scanProfile(dir);

if (flag("json")) {
  console.log(JSON.stringify(scan, null, 2));
  process.exit(0);
}

const out = value("report", null);
if (out) {
  // The CLI runs outside the host, so it can still read the same .state/*.jsonl
  // and produce the same evidence-backed report the panel exports.
  const readJsonl = (file, limit) => {
    try {
      const rows = [];
      for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          rows.push(JSON.parse(line));
        } catch {
          /* torn tail */
        }
      }
      return rows.slice(-limit);
    } catch {
      return [];
    }
  };
  const evidence = {
    metrics: readJsonl(path.join(stateDir, "metrics.jsonl"), 3),
    probes: readJsonl(path.join(stateDir, "probe.jsonl"), 2),
    toggles: readJsonl(path.join(stateDir, "toggles.jsonl"), 5),
    ab: readJsonl(path.join(stateDir, "ab.jsonl"), 6),
  };
  fs.writeFileSync(out, renderReport(scan, cfg, evidence), "utf8");
  console.log(`已写入 ${out}`);
  process.exit(0);
}

const kb = (n) => `${Math.round(n / 1024)} KB`.padStart(9);
console.log("");
console.log(`profile  ${scan.profileDir}`);
console.log(
  `概况     ${scan.totals.withClient} 个带浏览器端的插件 / 常驻 ${Math.round(scan.totals.clientBytes / 1024)} KB / 前两名占 ${scan.concentration}%`,
);
const pkgVersion = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")).version || "";
  } catch {
    return "";
  }
})();
let loadedVersion = "";
try {
  loadedVersion = lastApplyVersion(fs.readFileSync(path.join(stateDir, "events.jsonl"), "utf8"));
} catch {
  /* 宿主还没加载过插件 */
}
if (loadedVersion && pkgVersion && loadedVersion !== pkgVersion) {
  // hmr never re-reads a linked package: say it here so a stale host instance is
  // never mistaken for a broken feature.
  console.log("");
  console.log(`⚠  宿主最近加载的是 v${loadedVersion}，磁盘上是 v${pkgVersion} —— 重启 DeepSeekRuntime 后新代码才生效。`);
}
if (scan.totals.missing.length) {
  console.log(`宿主内置 ${scan.totals.missing.length} 个（不在 node_modules）：${scan.totals.missing.join(", ")}`);
}
console.log("");
console.log("   插件                              版本      常驻JS  iv raf  mo 监听  嫌疑分");
console.log("  ────────────────────────────────────────────────────────────────────────────");
for (const b of scan.ranked) {
  const pad = (s, n) => String(s).padEnd(n);
  console.log(
    `  ${pad(b.name, 32)}${pad(b.version ?? "—", 9)}${kb(b.clientBytes)}  ${String(b.counts.setInterval ?? 0).padStart(2)} ${String(
      b.counts.requestAnimationFrame ?? 0,
    ).padStart(3)} ${String(b.counts.MutationObserver ?? 0).padStart(3)} ${String(b.counts.addEventListener ?? 0).padStart(4)}  ${String(
      b.score,
    ).padStart(7)}  ${b.level}`,
  );
}
console.log("");
const worst = scan.ranked.slice(0, 3);
if (worst.length) {
  console.log("  最值得怀疑的：");
  for (const b of worst) {
    const bits = [];
    if (b.counts.setInterval) bits.push(`${b.counts.setInterval} 个 setInterval`);
    if (b.counts.requestAnimationFrame) bits.push(`${b.counts.requestAnimationFrame} 处 rAF`);
    if (b.counts.MutationObserver) bits.push(`${b.counts.MutationObserver} 个 MutationObserver`);
    console.log(`   · ${b.name} — ${Math.round(b.clientBytes / 1024)} KB${bits.length ? "，" + bits.join("，") : ""}`);
  }
}

const patches = scan.patches;
if (patches && patches.rows.length) {
  console.log("");
  console.log(`  全局 API 改写（${patches.patchers} 个插件，冲突 ${patches.conflicts.length} 处）：`);
  for (const row of patches.rows) {
    const tag = row.risk === "conflict" ? "冲突" : "单例";
    console.log(`   · [${tag}] ${row.target} ← ${row.plugins.join(", ")}`);
  }
  if (!patches.conflicts.length) {
    console.log("   没有两个插件改写同一个全局 API，所以卡顿不是「互相打架」造成的。");
  }
} else {
  console.log("");
  console.log("  没有插件改写全局 API（setTimeout/fetch/Element.prototype 等）。");
}
console.log("");
console.log("  嫌疑分是静态启发式，用来排序而不是定罪。实测归因：设置 → 性能 → 采样 20 秒。");
console.log("  生成可粘贴的报告：node bin/doctor.mjs --report perf.md");
console.log("");
