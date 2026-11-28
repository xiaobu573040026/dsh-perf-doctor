#!/usr/bin/env node
/**
 * 让宿主重新加载本插件，不用重启 DeepSeekRuntime。
 *
 * 原理（2026-11-28 实测）：宿主的 hmr 监听的是 profile 的 cordis.patch.yml，
 * 不监听 link: 安装的包内部文件。所以改完代码后，往 profile patch 里追加一行
 * 注释，宿主就会重建插件实例，重新 require 磁盘上的 lib/*.js。
 *
 * 用法：
 *   node scripts/reload.mjs            # touch + 等 15 秒 + 报告版本
 *   node scripts/reload.mjs --wait 30  # 等更久
 *   node scripts/reload.mjs --dry-run  # 只打印将要改哪个文件
 *
 * 安全：改之前把原文件备份到 <stateDir>/patch.bak；只追加注释，不改语义。
 * 若 profile patch 里已有本脚本写的旧注释，会被原地替换，不会无限增长。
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

/* Preferred path: ask the running plugin to remount itself (POST /reload).
   Fallback: touch the profile patch, which the host's hmr watches. */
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
  console.log(JSON.stringify({ dryRun: true, patch, bytesBefore: Buffer.byteLength(original), bytesAfter: Buffer.byteLength(kept + stamp) }, null, 2));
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
const ok = seen.version === wanted;
console.log(
  JSON.stringify(
    {
      patch,
      touchedAt: new Date().toISOString(),
      via: viaHttp.ok ? "http" : "patch-touch",
      fallbackReason: viaHttp.ok ? undefined : viaHttp.reason,
      versionOnDisk: wanted,
      versionLoadedBefore: before.version,
      versionLoadedAfter: seen.version,
      reloaded,
      upToDate: ok,
      hint: reloaded && ok
        ? "宿主已重载并跑在磁盘版本上，刷新页面即可看到新界面。"
        : reloaded
          ? `宿主重载了，但加载的仍是 v${seen.version}（磁盘 v${wanted}）：确认 lib/ 已保存、再跑一次。`
          : "宿主没在等待时间内重载：再跑一次，或在 DeepSeekRuntime 里重启。",
    },
    null,
    2,
  ),
);
process.exit(ok ? 0 : 1);
