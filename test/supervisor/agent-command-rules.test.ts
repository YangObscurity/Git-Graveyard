import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  buildCommandRulesSection,
  provisionSkeletonEnvironment,
  resolveSkeletonPaths,
} from "../../lib/supervisor/skeleton-env";

interface PolicyJsonShape {
  allowedCommands: Array<{
    name?: string;
    binaries?: string[];
  }>;
}

const COMMITTED_POLICY_PATH = path.resolve(
  __dirname,
  "../../lib/gateway/command-policy.json"
);

function readCommittedPolicy(): PolicyJsonShape {
  return JSON.parse(fs.readFileSync(COMMITTED_POLICY_PATH, "utf-8")) as PolicyJsonShape;
}

describe("Skeleton agent command rules", () => {
  it("appends generated command rules from the committed policy to the soul-stitcher agent files", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "gg-cmd-rules-"));
    try {
      const paths = resolveSkeletonPaths("run-rules-1", "sk-soul", base);
      provisionSkeletonEnvironment({ paths, role: "soul-stitcher" });

      const mdPath = path.join(paths.homeAgentsDir, "soul-stitcher.md");
      const jsonPath = path.join(paths.homeAgentsDir, "soul-stitcher.json");
      assert.ok(fs.existsSync(mdPath), "soul-stitcher.md must be written");
      assert.ok(fs.existsSync(jsonPath), "soul-stitcher.json must be written");

      const mdContent = fs.readFileSync(mdPath, "utf-8");
      const jsonContent = JSON.parse(fs.readFileSync(jsonPath, "utf-8")) as {
        prompt?: string;
      };
      const prompt = jsonContent.prompt ?? "";

      const policy = readCommittedPolicy();
      for (const content of [mdContent, prompt]) {
        assert.ok(
          content.includes("## Command rules"),
          "agent file must include ## Command rules section"
        );
        for (const entry of policy.allowedCommands) {
          if (entry.name) {
            assert.ok(
              content.includes(entry.name),
              `agent file must list allowed command "${entry.name}"`
            );
          }
          if (Array.isArray(entry.binaries)) {
            for (const bin of entry.binaries) {
              assert.ok(
                content.includes(bin),
                `agent file must list version binary "${bin}"`
              );
            }
          }
        }
        assert.match(content, /`read`\s+tool/i);
        assert.match(content, /git show/);
        assert.match(content, /`write`\s+tool/i);
        assert.match(content, /never write or edit files through `sandbox_exec`/i);
        assert.match(content, /do not run `git` in the box/i);
        assert.match(content, /report the task result/i);
        assert.ok(
          content.includes("|") &&
            content.includes(">") &&
            content.includes("<") &&
            content.includes("&&") &&
            content.includes(";"),
          "agent file must forbid shell operators in argv"
        );
      }

      const generatedSection = buildCommandRulesSection(COMMITTED_POLICY_PATH);
      assert.ok(generatedSection, "buildCommandRulesSection must return generated rules");
      assert.match(generatedSection, /`write`\s+tool/i);
      assert.match(generatedSection, /never write or edit files through `sandbox_exec`/i);
      assert.match(generatedSection, /do not run `git` in the box/i);
      assert.match(generatedSection, /report the task result/i);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("adds no Command rules section for roles without sandbox_exec (planner, scribe)", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "gg-no-cmd-rules-"));
    try {
      for (const role of ["planner", "scribe"] as const) {
        const paths = resolveSkeletonPaths("run-rules-2", `sk-${role}`, base);
        provisionSkeletonEnvironment({ paths, role });

        const mdContent = fs.readFileSync(
          path.join(paths.homeAgentsDir, `${role}.md`),
          "utf-8"
        );
        const jsonContent = JSON.parse(
          fs.readFileSync(path.join(paths.homeAgentsDir, `${role}.json`), "utf-8")
        ) as { prompt?: string };

        assert.equal(
          mdContent.includes("## Command rules"),
          false,
          `${role}.md must not contain ## Command rules`
        );
        assert.equal(
          (jsonContent.prompt ?? "").includes("## Command rules"),
          false,
          `${role}.json prompt must not contain ## Command rules`
        );
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("still writes the agent file without failing when the policy path is unreadable", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "gg-unreadable-policy-"));
    try {
      const paths = resolveSkeletonPaths("run-rules-3", "sk-soul-missing", base);
      const missingPolicy = path.join(base, "does-not-exist", "command-policy.json");

      provisionSkeletonEnvironment({
        paths,
        role: "soul-stitcher",
        commandPolicyPath: missingPolicy,
      });

      const mdPath = path.join(paths.homeAgentsDir, "soul-stitcher.md");
      const jsonPath = path.join(paths.homeAgentsDir, "soul-stitcher.json");
      assert.ok(fs.existsSync(mdPath), "soul-stitcher.md must still be written");
      assert.ok(fs.existsSync(jsonPath), "soul-stitcher.json must still be written");

      const mdContent = fs.readFileSync(mdPath, "utf-8");
      assert.equal(mdContent.includes("## Command rules"), false);
      assert.ok(
        mdContent.includes("## Tool usage"),
        "template prose guidance remains intact"
      );
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
