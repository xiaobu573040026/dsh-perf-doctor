import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ARCHIVE_DIR,
  SESSION_ID,
  archiveSessions,
  locateSession,
  planArchive,
  restoreSessions,
  sessionsRootOf,
} from "../lib/sessions.js";
import { scanSessions } from "../lib/scan.js";

const OLD = "session-11111111-2222-3333-4444-555555555555";
const NEW = "session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

function fixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pd-sessions-"));
  const home = path.join(tmp, "home");
  const profileDir = path.join(home, "profiles", "desktop");
  const root = path.join(home, "sessions");
  fs.mkdirSync(profileDir, { recursive: true });
  const rows = [
    ["ws-one", OLD, 4096, 7_200_000],
    ["ws-one", NEW, 1024, 1_000],
  ];
  for (const [ws, id, bytes, ageMs] of rows) {
    const dir = path.join(root, ws, id);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "session.v4.jsonl.zstd");
    fs.writeFileSync(file, Buffer.alloc(bytes, 1));
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(file, at, at);
  }
  return { tmp, home, profileDir, root };
}

function withFixture(fn) {
  const f = fixture();
  try {
    return fn(f);
  } finally {
    fs.rmSync(f.tmp, { recursive: true, force: true });
  }
}

test("sessionsRootOf: <home>/profiles/<name> resolves to <home>/sessions", () => {
  withFixture(({ home, profileDir }) => {
    assert.equal(sessionsRootOf(profileDir), path.join(home, "sessions"));
  });
});

test("locateSession: finds a session by id and reports size", () => {
  withFixture(({ root }) => {
    const hit = locateSession(root, OLD);
    assert.equal(hit.id, OLD);
    assert.equal(hit.workspace, "ws-one");
    assert.equal(hit.bytes, 4096);
    assert.ok(Date.now() - hit.at > 3_600_000);
  });
});

test("locateSession: rejects ids that are not session uuids", () => {
  withFixture(({ root }) => {
    for (const bad of ["../ws-one", "session-short", "other-11111111-2222-3333-4444-555555555555"]) {
      assert.equal(locateSession(root, bad), null, bad);
    }
    assert.equal(SESSION_ID.test(OLD), true);
  });
});

test("planArchive: old sessions pass, recently written ones are skipped", () => {
  withFixture(({ root }) => {
    const plan = planArchive(root, [OLD, NEW, "session-00000000-0000-0000-0000-000000000000"], {
      minAgeMs: 3_600_000,
    });
    assert.deepEqual(plan.ok.map((s) => s.id), [OLD]);
    const reasons = Object.fromEntries(plan.skip.map((s) => [s.id, s.reason]));
    assert.equal(reasons[NEW], "recent");
    assert.equal(reasons["session-00000000-0000-0000-0000-000000000000"], "not-found");
  });
});

test("archiveSessions: moves the directory under .archived and keeps it reversible", () => {
  withFixture(({ root }) => {
    const live = path.join(root, "ws-one", OLD);
    const dest = path.join(root, ARCHIVE_DIR, "ws-one", OLD);
    assert.ok(fs.existsSync(live));
    const result = archiveSessions(root, [OLD], { minAgeMs: 3_600_000 });
    assert.equal(result.archived.length, 1);
    assert.equal(result.archived[0].bytes, 4096);
    assert.equal(result.restartRequired, true);
    assert.equal(fs.existsSync(live), false);
    assert.ok(fs.existsSync(path.join(dest, "session.v4.jsonl.zstd")));

    const back = restoreSessions(root, [OLD]);
    assert.equal(back.restored.length, 1);
    assert.ok(fs.existsSync(path.join(live, "session.v4.jsonl.zstd")));
    assert.equal(fs.existsSync(dest), false);
  });
});

test("archiveSessions: archived sessions stop counting as resident", () => {
  withFixture(({ root }) => {
    assert.equal(scanSessions(root).count, 2);
    archiveSessions(root, [OLD], { minAgeMs: 3_600_000 });
    // `.archived` is skipped by name, so the resident count has to drop.
    assert.equal(scanSessions(root).count, 1);
    restoreSessions(root, [OLD]);
    assert.equal(scanSessions(root).count, 2);
  });
});

test("archiveSessions: never touches a session younger than minAgeMs", () => {
  withFixture(({ root }) => {
    const result = archiveSessions(root, [NEW], { minAgeMs: 3_600_000 });
    assert.equal(result.archived.length, 0);
    assert.equal(result.skipped[0].reason, "recent");
    assert.ok(fs.existsSync(path.join(root, "ws-one", NEW, "session.v4.jsonl.zstd")));
  });
});

test("restoreSessions: unknown or malformed ids are skipped, not thrown", () => {
  withFixture(({ root }) => {
    const result = restoreSessions(root, ["session-00000000-0000-0000-0000-000000000000", "../x"]);
    assert.equal(result.restored.length, 0);
    assert.deepEqual(
      result.skipped.map((s) => s.reason).sort(),
      ["bad-id", "not-archived"],
    );
  });
});
