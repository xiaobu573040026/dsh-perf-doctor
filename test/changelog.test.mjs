import { test } from "node:test";
import assert from "node:assert/strict";
import { insertSection } from "../lib/changelog.js";

const SEC = "## [0.6.0] — 2026-11-28\n\n- 新东西\n";

test("inserts under Unreleased when Unreleased is the first section", () => {
  const src = "# 变更记录\n\n## [Unreleased]\n\n## [0.5.1] — x\n\n- 旧\n";
  const out = insertSection(src, "0.6.0", SEC);
  const order = out.split("\n").filter((l) => l.startsWith("## ["));
  assert.deepEqual(order, ["## [Unreleased]", "## [0.6.0] — 2026-11-28", "## [0.5.1] — x"]);
});

// Unreleased at the bottom is a legacy layout (the file is normally newest-first
// with Unreleased on top). Inserting before it still beats appending after it:
// the new section lands above the placeholder instead of below the oldest entry.
test("inserts before Unreleased when Unreleased sits last", () => {
  const src = "# 变更记录\n\n## [0.5.0] — x\n\n- 旧\n\n## [Unreleased]\n";
  const out = insertSection(src, "0.6.0", SEC);
  const order = out.split("\n").filter((l) => l.startsWith("## ["));
  assert.deepEqual(order, ["## [0.5.0] — x", "## [0.6.0] — 2026-11-28", "## [Unreleased]"]);
});

test("inserts before the first section when there is no Unreleased", () => {
  const src = "# 变更记录\n\n## [0.5.0] — x\n\n- 旧\n";
  const out = insertSection(src, "0.6.0", SEC);
  assert.equal(out.indexOf("## [0.6.0]") < out.indexOf("## [0.5.0]"), true);
});

test("is idempotent for a version that is already present", () => {
  const src = "# 变更记录\n\n## [0.6.0] — 2026-11-28\n\n- 已有\n";
  assert.equal(insertSection(src, "0.6.0", SEC), src);
});

test("does not run into the header line", () => {
  const src = "# 变更记录\n\n版本号遵循语义化版本。\n\n## [0.5.0] — x\n";
  const out = insertSection(src, "0.6.0", SEC);
  assert.match(out, /# 变更记录\n\n版本号遵循语义化版本。\n/);
});
