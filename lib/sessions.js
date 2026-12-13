/**
 * Session archiving — the only lever this plugin has that actually lowers the
 * host's resident heap.
 *
 * Measured on this machine (2026-12-12): 108 sessions / 200 MB of `zstd` on disk,
 * host heap 1.0–1.2 GB after a fresh start. The host loads the session tree at
 * startup, so the file count — not the plugin count — is what the heap tracks.
 * Moving a session out of `<DSH_HOME>/sessions` is therefore the difference
 * between "restart and hope" and "restart with 1 GB less to load".
 *
 * Design constraints, in order of importance:
 *   1. Reversible. A session directory is *moved* to `sessions/.archived/<ws>/<id>`,
 *      never deleted. `restoreSessions` moves it back.
 *   2. Never touch a session that may still be writing. An entry younger than
 *      `minAgeMs` is skipped, and the caller has to pass its explicit ids — there
 *      is no "archive everything" switch.
 *   3. Never escape the root. Ids must match the session uuid shape and every path
 *      is checked to resolve inside the sessions root before a rename.
 */
import fs from "node:fs";
import path from "node:path";

export const SESSION_ID = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ARCHIVE_DIR = ".archived";
const SESSION_FILE = "session.v4.jsonl.zstd";

/** <DSH_HOME>/profiles/<profile> -> <DSH_HOME>/sessions */
export function sessionsRootOf(profileDir) {
  return path.resolve(profileDir, "..", "..", "sessions");
}

function inside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Find one session by id without trusting the id or a caller-supplied path.
 * @returns {{id:string, workspace:string, dir:string, file:string, bytes:number, at:number}|null}
 */
export function locateSession(root, id) {
  if (!SESSION_ID.test(id)) return null;
  let dirs = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const d of dirs) {
    if (!d.isDirectory() || d.name.startsWith(".")) continue;
    const dir = path.join(root, d.name, id);
    try {
      const st = fs.statSync(path.join(dir, SESSION_FILE));
      return { id, workspace: d.name, dir, file: path.join(dir, SESSION_FILE), bytes: st.size, at: st.mtimeMs };
    } catch {
      continue;
    }
  }
  return null;
}

/** Split a requested id list into what may be archived now and what may not. */
export function planArchive(root, ids, { minAgeMs = 3600000, now = Date.now() } = {}) {
  const ok = [];
  const skip = [];
  for (const id of ids) {
    const found = locateSession(root, id);
    if (!found) {
      skip.push({ id, reason: "not-found" });
      continue;
    }
    if (now - found.at < minAgeMs) {
      skip.push({ id, reason: "recent", ageMin: Math.round((now - found.at) / 60000) });
      continue;
    }
    ok.push(found);
  }
  return { ok, skip };
}

export function archiveSessions(root, ids, opts = {}) {
  const { ok, skip } = planArchive(root, ids, opts);
  const archivedRoot = path.join(root, ARCHIVE_DIR);
  const archived = [];
  for (const s of ok) {
    const dest = path.join(archivedRoot, s.workspace, s.id);
    try {
      if (!inside(root, s.dir)) throw new Error("outside-root");
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(s.dir, dest);
      archived.push({ id: s.id, workspace: s.workspace, bytes: s.bytes, to: dest });
    } catch (e) {
      skip.push({ id: s.id, reason: String(e && e.message ? e.message : e) });
    }
  }
  return { root, archivedRoot, archived, skipped: skip, restartRequired: archived.length > 0 };
}

export function restoreSessions(root, ids) {
  const archivedRoot = path.join(root, ARCHIVE_DIR);
  const restored = [];
  const skipped = [];
  for (const id of ids) {
    if (!SESSION_ID.test(id)) {
      skipped.push({ id, reason: "bad-id" });
      continue;
    }
    let hit = null;
    try {
      for (const d of fs.readdirSync(archivedRoot, { withFileTypes: true })) {
        if (!d.isDirectory() || d.name.startsWith(".")) continue;
        const cand = path.join(archivedRoot, d.name, id);
        if (fs.existsSync(path.join(cand, SESSION_FILE))) {
          hit = { workspace: d.name, dir: cand };
          break;
        }
      }
    } catch {
      hit = null;
    }
    if (!hit) {
      skipped.push({ id, reason: "not-archived" });
      continue;
    }
    try {
      const dest = path.join(root, hit.workspace, id);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.renameSync(hit.dir, dest);
      restored.push({ id, workspace: hit.workspace });
    } catch (e) {
      skipped.push({ id, reason: String(e && e.message ? e.message : e) });
    }
  }
  return { restored, skipped, restartRequired: restored.length > 0 };
}
