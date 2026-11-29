import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BUILD_ARTIFACT_EXCLUDES, ensureBuildArtifactExcludes } from "../../lib/git/git-service";

describe("build artifact excludes", () => {
  it("adds build outputs to info/exclude once and keeps existing lines", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-excl-"));
    try {
      fs.mkdirSync(path.join(dir, "info"), { recursive: true });
      fs.writeFileSync(path.join(dir, "info", "exclude"), "# own\nsecret.txt", "utf-8");
      ensureBuildArtifactExcludes(dir);
      ensureBuildArtifactExcludes(dir);
      const text = fs.readFileSync(path.join(dir, "info", "exclude"), "utf-8");
      assert.ok(text.startsWith("# own\nsecret.txt\n"));
      for (const pattern of BUILD_ARTIFACT_EXCLUDES) {
        assert.equal(text.split("\n").filter((l) => l === pattern).length, 1, pattern);
      }
      assert.ok(BUILD_ARTIFACT_EXCLUDES.includes("*.egg-info/"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
