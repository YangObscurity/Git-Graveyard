// Regression tests for nlhepler/pydot run-1796391080044-ebc8ce31: two re-plans in a row
// left out pydot/__init__.py and pydot/_dotparser.py although the failed tasks'
// blockers named them, so the run ended partial.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PactTask } from "../../lib/pact/pact-parser";
import {
  findRepoSourceFilesNamedIn,
  widenReplanScope,
} from "../../lib/orchestrator/run-orchestrator";

const PYDOT_FILES = [
  "README",
  "setup.py",
  "pydot/__init__.py",
  "pydot/_dotparser.py",
  "test/pydot_unittest.py",
  "test/graphs/labelclust-fdd.dot",
  "test/my_tests/parsing_test.dot",
];

// T4's real blocker (seq 85), whitespace-normalized as collectBlockerReports does.
const T4_BLOCKER =
  "T4 test-side fix is applied (TEST_DIR now resolves to the test file's directory; " +
  "test/__init__.py added). The acceptance command `python3 -m unittest -v " +
  "test/pydot_unittest.py` still exits 1 with 3 failures: test_graph_with_shapefiles, " +
  "test_graphviz_regression_tests, test_my_regression_tests. Per-file BAD output: " +
  "labelclust-fdd.dot and parsing_test.dot. Fixing that needs edits to the library parser " +
  "or serializer, which are not in Files in scope: pydot/_dotparser.py (DOT parsing) " +
  "and/or pydot/__init__.py (Dot/Graph serialization, to_string, and attribute handling).";

function task(id: string, role: string, files: string[], supersedes?: string): PactTask {
  return {
    id,
    title: `Task ${id}`,
    role,
    dependencies: [],
    depends: [],
    dependsOn: [],
    files,
    filesInScope: files,
    acceptanceCommand: "python3 -m unittest -v test/pydot_unittest.py",
    accept: "python3 -m unittest -v test/pydot_unittest.py",
    hard: false,
    hardFlag: false,
    hardRaw: "no",
    rules: [],
    ruleIds: [],
    line: 1,
    ...(supersedes ? { supersedes } : {}),
  } as PactTask;
}

describe("findRepoSourceFilesNamedIn", () => {
  it("finds the source files a real blocker names and ignores fixtures", () => {
    const found = findRepoSourceFilesNamedIn([T4_BLOCKER], PYDOT_FILES);
    assert.deepEqual(found.sort(), [
      "pydot/__init__.py",
      "pydot/_dotparser.py",
      "test/pydot_unittest.py",
    ]);
  });

  it("matches whole paths only, never a longer path or a bare basename", () => {
    assert.deepEqual(
      findRepoSourceFilesNamedIn(["edit lib/pydot/__init__.py and __init__.py"], PYDOT_FILES),
      []
    );
    assert.deepEqual(
      findRepoSourceFilesNamedIn(["needs `setup.py` changed."], PYDOT_FILES),
      ["setup.py"]
    );
  });

  it("skips source and manifest files under fixture or data directories", () => {
    const files = [
      "test/fixtures/pkg/package.json",
      "test/data/requirements.txt",
      "tests/__snapshots__/view.ts",
      "src/app.py",
    ];
    assert.deepEqual(
      findRepoSourceFilesNamedIn(
        [
          "Blocked by test/fixtures/pkg/package.json, test/data/requirements.txt, " +
            "tests/__snapshots__/view.ts and src/app.py.",
        ],
        files
      ),
      ["src/app.py"]
    );
  });

  it("does not take a longer extension for the named file, but allows a closing period", () => {
    const files = ["src/app.py"];
    assert.deepEqual(findRepoSourceFilesNamedIn(["see src/app.py.bak for the old copy"], files), []);
    assert.deepEqual(findRepoSourceFilesNamedIn(["the fix belongs in src/app.py."], files), [
      "src/app.py",
    ]);
  });

  it("names nothing that is not in the repository", () => {
    assert.deepEqual(findRepoSourceFilesNamedIn(["pydot/compat.py"], PYDOT_FILES), []);
  });
});

describe("widenReplanScope", () => {
  it("gives the replacement soul-stitcher every named file it was missing (the T4 case)", () => {
    const added = [
      task("T4", "soul-stitcher", ["test/__init__.py", "test/pydot_unittest.py"], "T3"),
    ];
    const named = findRepoSourceFilesNamedIn([T4_BLOCKER], PYDOT_FILES);
    const out = widenReplanScope(
      added,
      named,
      ["test/__init__.py", "test/pydot_unittest.py"],
      ["T3"]
    );
    assert.equal(out.targetId, "T4");
    assert.deepEqual(out.addedFiles.sort(), ["pydot/__init__.py", "pydot/_dotparser.py"]);
    assert.ok(out.tasks[0].files.includes("pydot/__init__.py"));
    assert.deepEqual(out.tasks[0].filesInScope, out.tasks[0].files);
    // The input is not mutated.
    assert.deepEqual(added[0].files, ["test/__init__.py", "test/pydot_unittest.py"]);
  });

  it("prefers the task that supersedes the failed one over more file overlap", () => {
    // T5 shares both failed-task files but supersedes nothing; T6 shares none
    // but replaces T4. Overlap alone would pick T5.
    const added = [
      task("T5", "soul-stitcher", ["test/__init__.py", "test/pydot_unittest.py"]),
      task("T6", "soul-stitcher", ["docs/notes.py"], "T4"),
    ];
    const out = widenReplanScope(
      added,
      ["pydot/__init__.py"],
      ["test/__init__.py", "test/pydot_unittest.py"],
      ["T4"]
    );
    assert.equal(out.targetId, "T6");
  });

  it("prefers replacing the current failure over replacing an earlier task in its chain", () => {
    // T4 is the current failure, T2 an ancestor. T5 replaces T2 and shares more
    // files; T6 replaces T4 and must still win.
    const added = [
      task("T5", "soul-stitcher", ["test/__init__.py", "test/pydot_unittest.py"], "T2"),
      task("T6", "soul-stitcher", ["docs/notes.py"], "T4"),
    ];
    const out = widenReplanScope(
      added,
      ["pydot/__init__.py"],
      ["test/__init__.py", "test/pydot_unittest.py"],
      ["T4", "T2"]
    );
    assert.equal(out.targetId, "T6");
  });

  it("skips files an added task already covers", () => {
    const added = [
      task("T5", "soul-stitcher", ["docs/notes.py"]),
      task("T6", "soul-stitcher", ["test/pydot_unittest.py"], "T4"),
      task("T7", "soul-stitcher", ["pydot/_dotparser.py"]),
    ];
    const out = widenReplanScope(
      added,
      ["pydot/__init__.py", "pydot/_dotparser.py"],
      ["test/pydot_unittest.py"],
      ["T4"]
    );
    assert.equal(out.targetId, "T6");
    assert.deepEqual(out.addedFiles, ["pydot/__init__.py"]);
  });

  it("does not count a source file listed on a bonesetter as covered", () => {
    const added = [
      task("T5", "bonesetter", ["requirements.txt", "pydot/__init__.py"]),
      task("T6", "soul-stitcher", ["test/pydot_unittest.py"], "T4"),
    ];
    const out = widenReplanScope(added, ["pydot/__init__.py"], ["test/pydot_unittest.py"], ["T4"]);
    assert.equal(out.targetId, "T6");
    assert.deepEqual(out.addedFiles, ["pydot/__init__.py"]);
  });

  it("leaves a bonesetter-only re-plan alone", () => {
    const added = [task("T2", "bonesetter", ["requirements.txt"])];
    const out = widenReplanScope(added, ["pydot/__init__.py"], [], ["T1"]);
    assert.deepEqual(out.addedFiles, []);
    assert.deepEqual(out.tasks[0].files, ["requirements.txt"]);
  });
});
