import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ARTIFACT_FILE_MAP,
  describeAllServedArtifacts,
  describeServedArtifact,
  isKnownArtifactKey,
  readServedArtifactFile,
} from "@/lib/runs/artifact-files";
import { GET as downloadRoute } from "@/app/runs/[runId]/relic/download/route";
import type { RunRecord } from "@/lib/runs/run-store";

function sha256Hex(buf: Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

describe("lib/runs/artifact-files", () => {
  it("hashes the exact bytes served by the download route", async () => {
    const runId = `run-artifact-files-${Date.now()}`;
    const runRoot = path.join(os.tmpdir(), "git-graveyard-data", "runs", runId);
    const artDir = path.join(runRoot, "artifacts");
    const patchBytes = Buffer.from(
      "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-old\n+new\n",
      "utf8"
    );

    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(artDir, "all.patch"), patchBytes);

    try {
      const describedByKey = describeServedArtifact(runId, "patch");
      const describedByName = describeServedArtifact(runId, "all.patch");

      assert.ok(describedByKey);
      assert.deepEqual(describedByKey, {
        fileName: "all.patch",
        byteSize: patchBytes.byteLength,
        sha256: sha256Hex(patchBytes),
      });
      assert.deepEqual(describedByName, describedByKey);

      const req = new Request(
        `http://test/runs/${runId}/relic/download?artifact=patch`
      );
      const res = await downloadRoute(req, {
        params: Promise.resolve({ runId }),
      });
      assert.equal(res.status, 200);
      const servedBytes = Buffer.from(await res.arrayBuffer());
      assert.equal(servedBytes.byteLength, describedByKey.byteSize);
      assert.equal(sha256Hex(servedBytes), describedByKey.sha256);
    } finally {
      fs.rmSync(runRoot, { recursive: true, force: true });
    }
  });

  it("supports custom run.metadata.artifactsDir when a RunRecord is supplied", () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "gg-art-custom-"));
    const reportBytes = Buffer.from("# Run Report\n\nEverything passed.\n", "utf8");
    fs.writeFileSync(path.join(tmpBase, "report.md"), reportBytes);

    const fakeRun = {
      runId: "run-custom-dir",
      metadata: { artifactsDir: tmpBase },
    } as unknown as RunRecord;

    try {
      const desc = describeServedArtifact("run-custom-dir", "report", fakeRun);
      assert.deepEqual(desc, {
        fileName: "report.md",
        byteSize: reportBytes.byteLength,
        sha256: sha256Hex(reportBytes),
      });
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("computes the served on-disk checksums for recorded sample run live-gulp-plumber-t40", () => {
    const patchDesc = describeServedArtifact("live-gulp-plumber-t40", "patch");
    assert.ok(patchDesc);
    assert.equal(patchDesc.fileName, "all.patch");
    assert.equal(patchDesc.byteSize, 319010);
    assert.equal(
      patchDesc.sha256,
      "3f3e4ef9bf5bb060b1a65ae89448b7c4b040dd3f174af1df1bc02bf267a69bfe"
    );

    const all = describeAllServedArtifacts("live-gulp-plumber-t40");
    assert.deepEqual(Object.keys(all).sort(), [
      "certificate",
      "events",
      "patch",
      "report",
      "spec",
    ]);
    assert.equal(all.spec.byteSize, 478);
    assert.equal(
      all.spec.sha256,
      "4fb4192a032b848f8bc59790c68d3774d65f8cca43bc613566d77d0962aefb3e"
    );
  });

  it("refuses path traversal, unsafe runIds, and unknown or prototype artifact keys", () => {
    assert.equal(isKnownArtifactKey("patch"), true);
    assert.equal(isKnownArtifactKey("all.patch"), true);
    assert.equal(isKnownArtifactKey("../../etc/passwd"), false);
    assert.equal(isKnownArtifactKey("toString"), false);
    assert.equal(isKnownArtifactKey("constructor"), false);
    assert.equal(Object.keys(ARTIFACT_FILE_MAP).includes("patch"), true);

    assert.equal(describeServedArtifact("../bad", "patch"), null);
    assert.equal(describeServedArtifact("..", "patch"), null);
    assert.equal(describeServedArtifact("run/nested", "patch"), null);
    assert.equal(describeServedArtifact("run-valid", "../../etc/passwd"), null);
    assert.equal(describeServedArtifact("run-valid", "../spec.json"), null);
    assert.equal(describeServedArtifact("run-valid", "toString"), null);
    assert.equal(describeServedArtifact("run-valid", "unknown"), null);
    assert.equal(readServedArtifactFile("run-valid", "../../etc/passwd"), null);
    assert.equal(describeServedArtifact("run-does-not-exist-xyz", "patch"), null);
  });
});
