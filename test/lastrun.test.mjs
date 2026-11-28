import { test } from "node:test";
import assert from "node:assert/strict";
import { lastApplyVersion } from "../lib/lastrun.js";

test("takes the newest apply event, not the first", () => {
  const text = [
    JSON.stringify({ at: "1", kind: "apply", version: "0.1.1" }),
    JSON.stringify({ at: "2", kind: "scan" }),
    JSON.stringify({ at: "3", kind: "apply", version: "0.5.1" }),
  ].join("\n");
  assert.equal(lastApplyVersion(text), "0.5.1");
});

test("survives a torn tail and blank lines", () => {
  const text = [JSON.stringify({ kind: "apply", version: "0.4.0" }), "", '{"kind":"apply","vers'].join("\n");
  assert.equal(lastApplyVersion(text), "0.4.0");
});

test("returns empty when the host never loaded the plugin", () => {
  assert.equal(lastApplyVersion(""), "");
  assert.equal(lastApplyVersion(JSON.stringify({ kind: "api" })), "");
});
