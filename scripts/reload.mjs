#!/usr/bin/env node
/**
 * 重建本插件实例（不是重新加载代码）。
 *
 * 两条路：
 *   1) POST /perf-doctor/api/reload —— 插件自己 disable 再 loader.create()，重建 fiber、重跑 apply()
 *   2) HTTP 不通时 touch profile 的 cordis.patch.yml —— 宿主 hmr 监听那个文件
 *
 * 它能做到什么、不能做到什么（2026-12-12 实测钉死）：
 *   ✅ 重新执行 apply()：重挂路由、重读配置、重建探针与定时器
 *   ❌ 重新求值 lib/*.js —— Node 的 ESM 缓存按 URL 命中，fiber 重建不会让它失效
 *      （v0.8.0 曾用「重载后 /scan 的 version 变了」当作模块重新求值的证据，
 *        那是误判：version 读的是磁盘 package.json，文件一变它就变。）
 *
 * 所以：改了 cordis.patch.yml 的 config → 本脚本；改了 lib/*.js 的代码 → 重启 DeepSeekRuntime。
 * 浏览器侧 lib/client.js → 刷新页面（宿主重新注入 bundle）。
 *
 * 用法：
 *   node scripts/reload.mjs            # 重建 + 等 15 秒 + 报告
 *   node scripts/reload.mjs --wait 30  # 等更久
 *   node scripts/reload.mjs --dry-run  # 只打印将要改哪个文件
 *
 * 安全：改 patch 之前备份到 <stateDir>/patch.bak；只追加一行注释，不改语义；
 * 旧注释原地替换，不会无限增长。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MARK = "# dsh-perf-doctor reload ";

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
}

const dryRun = process.argv.includes("--dry-run");
const waitSec = Number(arg("--wait", "15")) || 15;

function profilePatchPath() {
  const explicit = arg("--patch", "");
  if (explicit) return path.resolve(explicit);
  const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || "", ".dsh");
  const profile = process.env.DSH_PROFILE || "desktop";
  return path.join(home, "profiles", profile, "cordis.patch.yml");
}

function stateDir() {
  return process.env.DSH_PERF_DOCTOR_STATE || path.join(PKG_ROOT, ".state");
}

function pkgVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")).version || "?";
  } catch {
    return "?";
  }
}

function lastApply(file) {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { at: null, version: null };
  }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && ev.kind === "apply") return { at: ev.t || null, version: ev.version || null };
    } catch {
      continue;
    }
  }
  return { at: null, version: null };
}

const patch = profilePatchPath();
if (!fs.existsSync(patch)) {
  console.error(`找不到 profile patch：${patch}\n用 --patch 指定，或确认 DSH_HOME / DSH_PROFILE。`);
  process.exit(2);
}

async function askPlugin() {
  const base = process.env.DSH_WEB_URL;
  if (!base) return { ok: false, reason: "DSH_WEB_URL 未设置" };
  try {
    const r = await fetch(`${base.replace(/\/$/, "")}/perf-doctor/api/reload`, {
      method: "POST",
      signal: AbortSignal.timeout(5000),
    });
    const body = await r.json().catch(() => ({}));
    if (r.status === 202 && body.ok) return { ok: true, via: "http" };
    return { ok: false, reason: `HTTP ${r.status}${body.error ? ` ${body.error}` : ""}` };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e) };
  }
}

const original = fs.readFileSync(patch, "utf8");
const kept = original
  .split("\n")
  .filter((line) => !line.startsWith(MARK))
  .join("\n")
  .replace(/\n*$/, "\n");
const stamp = `${MARK}${new Date().toISOString()}\n`;

if (dryRun) {
  console.log(
    JSON.stringify(
      { dryRun: true, patch, bytesBefore: Buffer.byteLength(original), bytesAfter: Buffer.byteLength(kept + stamp) },
      null,
      2,
    ),
  );
  process.exit(0);
}

const events = path.join(stateDir(), "events.jsonl");
const before = lastApply(events);
const wanted = pkgVersion();

const viaHttp = await askPlugin();
if (!viaHttp.ok) {
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(path.join(stateDir(), "patch.bak"), original, "utf8");
  fs.writeFileSync(patch, kept + stamp, "utf8");
}

const deadline = Date.now() + waitSec * 1000;

function sleep(ms) {
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, ms);
}

let seen = before;
while (Date.now() < deadline) {
  sleep(500);
  seen = lastApply(events);
  if (seen.at && seen.at !== before.at) break;
}

const reloaded = Boolean(seen.at) && seen.at !== before.at;
console.log(
  JSON.stringify(
    {
      patch,
      at: new Date().toISOString(),
      via: viaHttp.ok ? "http" : "patch-touch",
      fallbackReason: viaHttp.ok ? undefined : viaHttp.reason,
      versionOnDisk: wanted,
      versionLoadedBefore: before.version,
      versionLoadedAfter: seen.version,
      reloaded,
      codeReloaded: false,
      hint: reloaded
        ? "fiber 已重建、apply() 重跑过。改的是 cordis.patch.yml 的 config 就到这一步为止；改了 lib/*.js 的代码请重启 DeepSeekRuntime；只改了 lib/client.js 请刷新页面。"
        : "宿主没在等待时间内重建实例：再跑一次，或在 DeepSeekRuntime 里重启。",
      note: "versionLoadedAfter 只反映磁盘 package.json，不能证明模块重新求值（ESM 缓存按 URL 命中）。",
    },
    null,
    2,
  ),
);
process.exit(reloaded ? 0 : 1);
