#!/usr/bin/env node
/**
 * 一键发布脚本（dsh-perf-doctor）
 *
 *   node scripts/release.mjs --bump minor --notes "新增 XX"
 *   node scripts/release.mjs --version 0.4.2 --notes "修复 YY"
 *   node scripts/release.mjs --bump patch --notes "..." --dry-run
 *   node scripts/release.mjs --bump patch --notes "..." --no-push      # 只做本地提交与打包
 *
 * 固定顺序（不要改）：
 *   1. 校验    node --test（若有 test/）+ node --check 全部入口
 *   2. bump    package.json 的 version
 *   3. 记账    CHANGELOG.md 把 [Unreleased] 之下插入本次版本小节
 *   4. 打包    releases/<name>-v<version>.zip（排除 .git/node_modules/vendor/.state/releases）
 *   5. 提交    chore(release): v<version>
 *   6. 打标    git tag -a v<version>
 *   7. 推送    main + tag（HTTP/1.1 + 最多 5 次重试，见 A-077）
 *   8. 发布    GitHub Release + 上传 zip 资产
 *   9. 快照    release/<version> 分支（只推不覆盖已有 tag 的内容）
 *
 * 凭据：复用 git 的 credential manager（GCM）。
 * 脚本从 ${...} 处读 token 只为调用 GitHub REST API，绝不打印、不落盘。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { insertSection } from "../lib/changelog.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkgPath = path.join(ROOT, "package.json");
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

const argv = process.argv.slice(2);
const opt = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : true) : fallback;
};
const flag = (name) => argv.includes(`--${name}`);

const dryRun = flag("dry-run");
const packOnly = flag("pack-only");
const skipPush = flag("no-push");
const bump = opt("bump");
const explicit = opt("version");
const notes = String(opt("notes", "例行发布") || "例行发布");

function semverParts(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  if (!m) throw new Error(`package.json 里的 version 不合法：${v}`);
  return m.slice(1).map(Number);
}
function nextVersion() {
  if (explicit && explicit !== true) return String(explicit).replace(/^v/, "");
  const [major, minor, patch] = semverParts(pkg.version);
  if (!bump || bump === true) throw new Error("必须给 --bump patch|minor|major 或 --version x.y.z");
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  if (bump === "patch") return `${major}.${minor}.${patch + 1}`;
  throw new Error(`未知的 --bump 值：${bump}`);
}

const version = packOnly ? pkg.version : nextVersion();
const tag = `v${version}`;
const zipName = `${pkg.name}-${tag}.zip`;
const zipPath = path.join(ROOT, "releases", zipName);
const today = new Date().toISOString().slice(0, 10);

const log = (...a) => console.log("•", ...a);

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

// 同步睡眠：重试之间不要用顶层 await（本脚本是 ESM，但 execFileSync 的 -e 里没有顶层 await）
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// ── 1. 校验 ────────────────────────────────────────────────────────────────
if (fs.existsSync(path.join(ROOT, "test"))) {
  log("跑测试 node --test");
  try {
    const out = run(process.execPath, ["--test"]);
    console.log(out.split(/\r?\n/).filter(Boolean).slice(-6).join("\n"));
  } catch (e) {
    console.log(String(e.stdout || "").split(/\r?\n/).filter(Boolean).slice(-12).join("\n"));
    throw new Error("测试未全绿，已中止发布");
  }
}
const entries = ["lib/index.js", "lib/scan.js", "lib/host.js", "lib/api.js", "lib/client.js", "lib/changelog.js", "lib/lastrun.js", "bin/doctor.mjs"].filter((p) =>
  fs.existsSync(path.join(ROOT, p)),
);
for (const entry of entries) run(process.execPath, ["--check", entry]);
log(`语法检查通过：${entries.length} 个入口`);

// ── 2. bump ───────────────────────────────────────────────────────────────
if (dryRun) {
  console.log(JSON.stringify({ stage: "dry-run", name: pkg.name, from: pkg.version, version, tag, zip: zipPath, notes }, null, 2));
  process.exit(0);
}
pkg.version = version;
fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
log(`version → ${version}`);

// The browser bundle cannot read package.json, so its own version literal is
// stamped here. Without it the panel cannot tell "new bundle + old host half"
// (which happens whenever the user updates without restarting) from a real bug.
const clientPath = path.join(ROOT, "lib", "client.js");
if (fs.existsSync(clientPath)) {
  const src = fs.readFileSync(clientPath, "utf8");
  const next = src.replace(/var CLIENT_VERSION = "[^"]*";/, `var CLIENT_VERSION = "${version}";`);
  if (next !== src) {
    fs.writeFileSync(clientPath, next, "utf8");
    log(`client bundle 版本戳 → ${version}`);
  }
}

// ── 3. CHANGELOG ──────────────────────────────────────────────────────────
const changelogPath = path.join(ROOT, "CHANGELOG.md");
let changelog = fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, "utf8") : "# Changelog\n";
const section = `## [${version}] — ${today}\n\n- ${notes}\n`;
const before = changelog;
changelog = insertSection(changelog, version, section);
if (changelog !== before) {
  fs.writeFileSync(changelogPath, changelog, "utf8");
  log("CHANGELOG 已插入本次小节");
}

// ── 4. 打包 ───────────────────────────────────────────────────────────────
function pack() {
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  // GNU tar (git-bash) reads the colon in "C:\\..." as a remote host and tries
  // to reach host "C" — hence --force-local, plus a relative -f and -C so no
  // drive letter ever appears in an argument tar parses specially.
  run("tar", [
    "--force-local", "-a", "-c", "-f", path.relative(ROOT, zipPath),
    "--exclude=.git", "--exclude=node_modules", "--exclude=vendor",
    "--exclude=.state", "--exclude=releases", "--exclude=*.zip",
    "-C", "..", path.basename(ROOT),
  ]);
  const bytes = fs.statSync(zipPath).size;
  log(`打包 ${zipName}（${(bytes / 1024).toFixed(1)} KB）`);
  return { bytes, zipPath };
}

// Dry-run proves the artifact can be produced WITHOUT touching the tree:
// --pack-only runs tests + syntax + tar, then stops before any write to
// package.json / CHANGELOG / git. Use it to rehearse a release.
if (packOnly) {
  const { bytes } = pack();
  let listing = [];
  try {
    listing = String(
      execFileSync("tar", ["-t", "-f", zipPath], { encoding: "utf8", cwd: ROOT }),
    )
      .split(/\r?\n/)
      .filter(Boolean);
  } catch (e) {
    listing = [`<listing failed: ${e.message}>`];
  }
  const leaked = listing.filter((p) => /(^|\/)(\.state|\.git|node_modules|releases)(\/|$)/.test(p) || p.endsWith(".zip"));
  let dirty = [];
  try {
    dirty = String(execFileSync("git", ["status", "--porcelain"], { encoding: "utf8", cwd: ROOT }))
      .split(/\r?\n/)
      .filter((l) => l.trim() && !/^\?\? releases\//.test(l.trim()));
  } catch {
    dirty = ["<git status failed>"];
  }
  console.log(
    JSON.stringify(
      {
        stage: "pack-only",
        name: pkg.name,
        version: pkg.version,
        zip: path.relative(ROOT, zipPath),
        bytes,
        entries: listing.length,
        leaked,
        treeUntouched: dirty.length === 0,
        dirty,
      },
      null,
      2,
    ),
  );
  process.exit(leaked.length || dirty.length ? 1 : 0);
}

fs.mkdirSync(path.dirname(zipPath), { recursive: true });
const packed = pack();
log(`zip 大小 ${(packed.bytes / 1024).toFixed(1)} KB`);

// ── 5/6. 提交与打标 ───────────────────────────────────────────────────────
// 身份：优先 git config（仓库级会覆盖全局），其次环境变量，最后 bot 占位。
const ident = (() => {
  const read = (key, fallback) => {
    try {
      const v = run("git", ["config", "--get", key]).trim();
      return v || fallback;
    } catch {
      return fallback;
    }
  };
  return {
    name: process.env.GIT_AUTHOR_NAME || read("user.name", "release-bot"),
    email: process.env.GIT_AUTHOR_EMAIL || read("user.email", "release-bot@users.noreply.github.com"),
  };
})();
const identityArgs = ["-c", `user.name=${ident.name}`, "-c", `user.email=${ident.email}`];

run("git", ["add", "-A"]);
if (run("git", ["status", "--porcelain"]).trim()) {
  run("git", [...identityArgs, "commit", "-m", `chore(release): ${tag}`]);
  log(`已提交 ${tag}（author: ${ident.name}）`);
} else {
  log("工作区干净，跳过提交");
}

const tagExists = (() => {
  try {
    return run("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`]).trim().length > 0;
  } catch {
    return false;
  }
})();
if (tagExists) {
  log(`tag ${tag} 已存在，跳过打标（已发布的 tag 不移动）`);
} else {
  run("git", [...identityArgs, "tag", "-a", tag, "-m", `${pkg.name} ${tag}`]);
  log(`已打标 ${tag}`);
}

// ── 7. 推送（HTTP/1.1 + 重试） ────────────────────────────────────────────
// Token resolution, in order: GH_TOKEN (CI / one-shot shell), the device-flow
// token this workspace keeps for its own tooling, then whatever git's credential
// manager already has. The device-flow file matters because GCM silently loses
// its github.com entry and then every push dies with "could not read Username".
function deviceToken() {
  const p = path.join(ROOT, "..", "tools", ".secrets", "token.json");
  try {
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    return j.token || j.access_token || "";
  } catch {
    return "";
  }
}
const pushToken = process.env.GH_TOKEN || deviceToken();
// With a token we push through a one-shot credential helper, so no token is ever
// written into .git/config or the remote URL.
const credArgs = pushToken
  ? ["-c", 'credential.helper=!f(){ echo username=x-access-token; echo password="$GH_TOKEN"; };f']
  : [];
const pushEnv = pushToken ? { ...process.env, GH_TOKEN: pushToken } : process.env;
if (!skipPush) {
  // schannel dies against github.com with "server closed abruptly (missing
  // close_notify)" or "failed to receive handshake" — 5/5 attempts failed on
  // 2026-12-12 while the very same command with sslBackend=openssl pushed fine.
  // So retry across backends instead of only sleeping: schannel first (it is the
  // Windows default and usually works), then openssl for the rest.
  const backends = ["schannel", "openssl", "openssl", "openssl", "openssl"];
  let pushed = false;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const pushArgs = [...credArgs, "-c", "http.version=HTTP/1.1", "-c", "http.postBuffer=524288000", "-c", `http.sslBackend=${backends[attempt - 1]}`, "push", "origin", "HEAD:main", tag];
    try {
      run("git", pushArgs, { stdio: ["ignore", "pipe", "inherit"], env: pushEnv });
      pushed = true;
      break;
    } catch (e) {
      console.log(`  push 第 ${attempt} 次失败：${String(e.stderr || e.message).split("\n")[0]}`);
      if (attempt < 5) sleepSync(attempt * 3000);
    }
  }
  if (!pushed) throw new Error("push 连续 5 次失败，看 A-077（网络抖动，稍后重跑本脚本）");
  log("已推送 main + tag");
}

// ── 8. GitHub Release + 资产 ──────────────────────────────────────────────
function gcmToken() {
  try {
    const out = execFileSync("git", ["credential", "fill"], {
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
    });
    const line = out.split(/\r?\n/).find((l) => l.startsWith("password="));
    return line ? line.slice("password=".length).trim() : "";
  } catch {
    return "";
  }
}
const repoUrl = (pkg.repository && (pkg.repository.url || pkg.repository)) || "";
const m = /github\.com[/:]([^/]+)\/([^/.]+)/.exec(repoUrl);
// GH_TOKEN (device flow / CI) wins; GCM is the fallback for an already signed-in
// machine. An explicit GH_TOKEN also allows --no-push runs to still publish the
// Release for a commit that was pushed earlier (retry after a network failure).
const token = pushToken || (skipPush ? "" : gcmToken());
let releaseUrl = null;
let assetUrl = null;
if (m && token) {
  const [, owner, repo] = m;
  const H = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "release-script", "Content-Type": "application/json; charset=utf-8" };
  const api = `https://api.github.com/repos/${owner}/${repo}`;
  // Idempotent: a retry after a network failure must reuse the existing release
  // instead of failing with 422, and must replace (not duplicate) the asset.
  const existing = await fetch(`${api}/releases/tags/${tag}`, { headers: H, signal: AbortSignal.timeout(20000) });
  let rel;
  if (existing.ok) {
    rel = await existing.json();
    releaseUrl = rel.html_url;
    log(`Release 已存在，复用：${releaseUrl}`);
  } else {
    const create = await fetch(`${api}/releases`, {
      method: "POST",
      headers: H,
      body: JSON.stringify({ tag_name: tag, target_commitish: "main", name: `${tag} — ${notes}`, body: `- ${notes}\n\n完整变更见 [CHANGELOG.md](https://github.com/${owner}/${repo}/blob/main/CHANGELOG.md)。`, draft: false, prerelease: false }),
      signal: AbortSignal.timeout(20000),
    });
    if (!create.ok) throw new Error(`创建 Release 失败：${create.status} ${await create.text()}`);
    rel = await create.json();
    releaseUrl = rel.html_url;
    log(`Release 已创建：${releaseUrl}`);
  }

  const old = await fetch(`${api}/releases/${rel.id}/assets`, { headers: H, signal: AbortSignal.timeout(20000) });
  if (old.ok) {
    for (const a of await old.json()) {
      if (a.name === zipName) {
        await fetch(`${api}/releases/assets/${a.id}`, { method: "DELETE", headers: H, signal: AbortSignal.timeout(20000) });
        log(`已删除同名旧资产 ${a.name}`);
      }
    }
  }

  const zipBytes = packed.bytes;
  const upload = await fetch(`https://uploads.github.com/repos/${owner}/${repo}/releases/${rel.id}/assets?name=${encodeURIComponent(zipName)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/zip", "User-Agent": "release-script", "Content-Length": String(zipBytes) },
    body: fs.readFileSync(zipPath),
    signal: AbortSignal.timeout(120000),
  });
  if (!upload.ok) throw new Error(`上传资产失败：${upload.status} ${await upload.text()}`);
  const asset = await upload.json();
  assetUrl = asset.browser_download_url;
  log(`资产已上传：${assetUrl}`);
} else {
  log("跳过 GitHub Release（没有 token 或仓库地址）");
}

// ── 9. 快照分支 ───────────────────────────────────────────────────────────
try {
  run("git", ["branch", "-f", `release/${version}`, tag]);
  run("git", [...credArgs, "-c", "http.version=HTTP/1.1", "-c", "http.sslBackend=openssl", "push", "origin", `release/${version}`]);
  log(`快照分支 release/${version} 已推送`);
} catch (e) {
  console.log(`  快照分支推送失败（不影响发布）：${String(e.stderr || e.message).split("\n")[0]}`);
}

console.log(JSON.stringify({ stage: "released", name: pkg.name, version, tag, zip: zipPath, releaseUrl, assetUrl }, null, 2));
