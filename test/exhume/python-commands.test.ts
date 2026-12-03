import { describe, test } from "node:test";
import * as assert from "node:assert/strict";
import {
  inspectPythonManifests,
  inspectRepositoryManifests,
  isPytestCollectExitCode5,
  createNoTestsFoundRecord,
} from "../../lib/exhume/script-detector";
import {
  runExhumerHarness,
  type CommandExecutionResult,
} from "../../lib/exhume/exhume-harness";
import { BOX_COMMAND_ENV } from "../../lib/backend/box-env";

describe("script-detector: Python test command detection", () => {
  test("selects python -m pytest when pytest is declared in requirements-dev.txt", () => {
    const res = inspectPythonManifests([
      { path: "requirements.txt", content: "requests>=2.28\n" },
      { path: "requirements-dev.txt", content: "pytest>=7.0\nflake8\n" },
      { path: "tests/test_app.py" },
    ]);

    assert.equal(res.test.hasTests, true);
    assert.deepEqual(res.test.testCommand, ["python3", "-m", "pytest"]);
    assert.equal(res.test.testCommandLine, res.test.testCommand!.join(" "));
    assert.equal(res.test.testCommandLine, "python3 -m pytest");
  });

  test("falls back to python -m unittest discover -v when pytest is declared nowhere", () => {
    const res = inspectPythonManifests([
      { path: "requirements.txt", content: "requests==2.31.0\n# pytest is not used\n" },
      { path: "setup.py", content: "from setuptools import setup\nsetup(name='legacy')\n" },
      { path: "tests/test_legacy.py" },
    ]);

    assert.equal(res.test.hasTests, true);
    assert.deepEqual(res.test.testCommand, [
      "python3",
      "-m",
      "unittest",
      "discover",
      "-v",
    ]);
    assert.equal(res.test.testCommandLine, res.test.testCommand!.join(" "));
    assert.equal(res.test.testCommandLine, "python3 -m unittest discover -v");
  });

  test("selects python -m pytest when setup.py declares tests_require=['pytest']", () => {
    const res = inspectPythonManifests(
      ["setup.py", "tests/test_core.py"],
      undefined,
      "from setuptools import setup\nsetup(name='demo', tests_require=['pytest'])\n"
    );

    assert.deepEqual(res.test.testCommand, ["python3", "-m", "pytest"]);
    assert.equal(res.test.testCommandLine, "python3 -m pytest");
  });

  test("selects python -m pytest for setup.py extras_require, setup.cfg, tox.ini, pyproject.toml, and Pipfile", () => {
    const fromExtras = inspectPythonManifests([
      {
        path: "setup.py",
        content:
          "from setuptools import setup\nsetup(name='demo', extras_require={'test': ['pytest>=7']})\n",
      },
      { path: "tests/test_a.py" },
    ]);
    assert.deepEqual(fromExtras.test.testCommand, ["python3", "-m", "pytest"]);

    const fromSetupCfg = inspectPythonManifests([
      {
        path: "setup.cfg",
        content: "[options.extras_require]\ntest =\n  pytest\n",
      },
      { path: "tests/test_a.py" },
    ]);
    assert.deepEqual(fromSetupCfg.test.testCommand, ["python3", "-m", "pytest"]);

    const fromToxIni = inspectPythonManifests([
      {
        path: "tox.ini",
        content: "[testenv]\ndeps =\n    pytest>=7.0\n",
      },
      { path: "tests/test_a.py" },
    ]);
    assert.deepEqual(fromToxIni.test.testCommand, ["python3", "-m", "pytest"]);

    const fromPyproject = inspectRepositoryManifests({
      files: ["pyproject.toml", "tests/test_a.py"],
      pyprojectToml: '[project]\nname = "demo"\n[project.optional-dependencies]\ntest = ["pytest"]\n',
    });
    assert.deepEqual(fromPyproject.test.testCommand, ["python3", "-m", "pytest"]);

    const fromPipfile = inspectRepositoryManifests({
      files: ["Pipfile", "tests/test_a.py"],
      pipfile: '[dev-packages]\npytest = "*"\n',
    });
    assert.deepEqual(fromPipfile.test.testCommand, ["python3", "-m", "pytest"]);
  });

  test("exhume harness executes Python commands with BOX_COMMAND_ENV and treats exit code 5 as M13 for unittest", async () => {
    const recordedEnvs: Array<Record<string, string> | undefined> = [];
    const recordedArgvs: string[][] = [];

    const mockRunner = async (
      argv: string[],
      opts?: { env?: Record<string, string> }
    ): Promise<CommandExecutionResult> => {
      recordedArgvs.push([...argv]);
      recordedEnvs.push(opts?.env);
      if (argv[0] === "python3" && argv[1] === "-m" && argv[2] === "unittest") {
        return { exitCode: 5, stdout: "Ran 0 tests" };
      }
      return { exitCode: 0 };
    };

    const result = await runExhumerHarness({
      runId: "run-py-env-exit5",
      baseSha: "sha-py-env",
      runner: mockRunner,
      wallClockTimeoutMs: 60000,
      files: ["requirements.txt", "tests/test_empty.py"],
      requirementsTxt: "six==1.16.0\n",
    });

    assert.ok(
      recordedArgvs.some(
        (a) =>
          a.length === 5 &&
          a[0] === "python3" &&
          a[1] === "-m" &&
          a[2] === "unittest" &&
          a[3] === "discover" &&
          a[4] === "-v"
      )
    );
    for (const env of recordedEnvs) {
      assert.ok(env);
      for (const [k, v] of Object.entries(BOX_COMMAND_ENV)) {
        assert.equal(env[k], v);
      }
    }
    assert.equal(isPytestCollectExitCode5(5), true);
    assert.equal(createNoTestsFoundRecord("none", "python").ruleId, "M13");
    assert.equal(result.deathCertificate.test.noTestsFound, true);
    assert.equal(result.deathCertificate.test.ruleId, "M13");
  });
  test("every generated Python test command uses python3, never bare python", () => {
    const cases = [
      {
        label: "pytest",
        result: inspectPythonManifests([
          { path: "requirements.txt", content: "pytest>=7.0\n" },
          { path: "tests/test_a.py" },
        ]),
      },
      {
        label: "unittest discover",
        result: inspectPythonManifests([
          { path: "requirements.txt", content: "requests==2.31.0\n" },
          { path: "setup.py", content: "from setuptools import setup\n" },
          { path: "tests/test_legacy.py" },
        ]),
      },
      {
        label: "unittest explicit files",
        result: inspectPythonManifests([
          { path: "requirements.txt", content: "requests==2.31.0\n" },
          { path: "setup.py", content: "from setuptools import setup\n" },
          { path: "tests/feature_spec.py" },
        ]),
      },
    ];
    for (const { label, result } of cases) {
      const command = result.test.testCommand;
      assert.ok(command, `${label}: expected a generated test command`);
      assert.equal(command![0], "python3", `${label}: argv[0] must be python3`);
      assert.notEqual(command![0], "python", `${label}: never bare python`);
    }
  });

});
