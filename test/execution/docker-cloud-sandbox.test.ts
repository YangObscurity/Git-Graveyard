// Offline integration tests for the DockerCloudSandboxBackend (Topology P-B),
// workspace sync security, and cloud sandbox lifecycle / host config.
// All tests run deterministically offline via an injected DockerCloudClient.

import test, { describe, it, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import {
  DEFAULT_HOST_SYNC_CONCURRENCY,
  DEFAULT_HOST_SYNC_TIMEOUT_MS,
  DEFAULT_SANDBOX_ENV,
  MAX_HOST_SYNC_CONCURRENCY,
  DockerCloudSandboxBackend,
  FsHostWorktree,
  normalizeKitArgv,
  isSensitiveSyncEntry,
  assertNoSandboxPathCollision,
  TopologyViolationError,
  SandboxDestroyedDuringCreateError,
  ArgvValidationError,
  RootUserRejectedError,
  type DockerCloudClient,
  type CloudExecOutcome,
  type ProbeResultLookup,
} from "../../lib/execution/docker-cloud-sandbox-backend";
import {
  selectExecutionBackend,
  createProductionExecutionBackend,
} from "../../lib/execution/backend-factory";
import {
  syncIn,
  syncOut,
  type HostWorktree,
  type SyncTransport,
} from "../../lib/execution/sandbox-sync";
import {
  MAX_SYNC_FILE_BYTES,
  SandboxSyncValidationError,
} from "../../lib/execution/sync-validator";
import {
  CloudSandboxLifecycle,
  DEFAULT_SANDBOX_TTL_MS,
  MAX_SANDBOX_TTL_MS,
  MAX_CONCURRENT_RUNS,
  SnapshotProhibitedError,
  TtlCapExceededError,
  ConcurrencyQuotaExceededError,
} from "../../lib/execution/cloud-lifecycle";
import {
  loadProductionHostConfig,
  daemonSupervisionDescriptor,
  HostConfigError,
} from "../../lib/execution/host-config";
import { buildRunNetworkPolicy } from "../../lib/backend/network-policy";
import { SpecValidationError } from "../../lib/backend/spec-validator";
import type { SandboxSpec, ExecRequest } from "../../lib/backend/types";
import {
  DockerSandboxesSdkClient,
  createDockerSandboxesClientFromEnv,
  DEFAULT_CLOUD_EXEC_TIMEOUT_MS,
  SANDBOX_WORKSPACE_ROOT,
  resolveWorkingDir,
  type SdkFileEntry,
  type SdkListPage,
  type SdkRunResult,
  type SdkSandbox,
  type SandboxesSdk,
} from "../../lib/execution/docker-sandboxes-sdk-client";
import { RunOrchestrator } from "../../lib/orchestrator/run-orchestrator";
import { TaskDispatcher } from "../../lib/scheduler/dispatcher";
import { Scheduler } from "../../lib/scheduler/scheduler";
import { RuntimeHost, resetRuntimeHost } from "../../lib/runtime/runtime-host";
import { RunStore } from "../../lib/runs/run-store";
import { EventStore } from "../../lib/events/event-store";
import { LogStore } from "../../lib/events/log-store";
import { GitService } from "../../lib/git/git-service";
import { candidateSha256FromDiff } from "../../lib/merge/candidate-hash";
import { parsePact } from "../../lib/pact/pact-parser";
import {
  releaseRunNetworkPolicy,
} from "../../lib/backend/network-policy";
import { teardownBoxes } from "../../lib/lifecycle/run-finalizer";
import { TimeoutError } from "@docker/sandboxes";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const PINNED_IMAGE =
  "docker.io/library/node@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

interface ExecCall {
  id: string;
  argv: string[];
  options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; maxOutputBytes?: number };
}

/**
 * In-memory fake DockerCloudClient. Records all calls and returns scripted
 * outcomes so tests are fully deterministic and offline.
 */
class FakeCloudClient implements DockerCloudClient {
  readonly execCalls: ExecCall[] = [];
  readonly created: SandboxSpec[] = [];
  readonly destroyed: string[] = [];
  readonly files = new Map<string, Map<string, Uint8Array | string>>();
  readonly labelsById = new Map<string, Record<string, string>>();
  private nextId = 1;
  /** Scripted outcome per argv[0] match, or a default. */
  constructor(
    private readonly handler?: (
      id: string,
      argv: string[],
      options?: ExecCall["options"]
    ) => CloudExecOutcome | Promise<CloudExecOutcome>
  ) {}

  async createSandbox(spec: SandboxSpec): Promise<{ id: string }> {
    this.created.push(spec);
    const id = `box-${this.nextId++}`;
    this.files.set(id, new Map());
    // Store exactly the labels handed to createSandbox, so re-attachment relies
    // only on what the client persisted (not on labels the backend sets later).
    this.labelsById.set(id, { ...(spec.labels ?? {}) });
    return { id };
  }

  async getSandbox(id: string): Promise<{ id: string; labels?: Record<string, string> } | undefined> {
    if (this.files.has(id)) {
      return {
        id,
        labels: this.labelsById.get(id) ?? { "git-graveyard.managed": "true" },
      };
    }
    return undefined;
  }

  async listSandboxes(labels?: Record<string, string>): Promise<Array<{ id: string; labels?: Record<string, string> }>> {
    const all = [...this.files.keys()].map((id) => ({
      id,
      labels: this.labelsById.get(id) ?? { "git-graveyard.managed": "true" },
    }));
    if (!labels) return all;
    return all.filter((s) =>
      Object.entries(labels).every(([k, v]) => s.labels?.[k] === v)
    );
  }

  async destroySandbox(id: string): Promise<void> {
    this.destroyed.push(id);
  }

  async exec(
    id: string,
    argv: string[],
    options?: ExecCall["options"]
  ): Promise<CloudExecOutcome> {
    this.execCalls.push({ id, argv: [...argv], options });
    if (this.handler) {
      return this.handler(id, argv, options);
    }
    return {
      exitCode: 0,
      timedOut: false,
      oomKilled: false,
      separateStderr: true,
      chunks: [
        { seq: 0, stream: "stdout", data: "ok\n", at: 1 },
      ],
      stdoutTail: "ok\n",
      stderrTail: "",
      logRef: `log-${id}`,
    };
  }

  async readFile(id: string, path: string): Promise<Uint8Array | string> {
    const sandboxFiles = this.files.get(id);
    const v = sandboxFiles?.get(path);
    if (v === undefined) throw new Error(`No file ${path} in ${id}`);
    return v;
  }

  async writeFile(id: string, path: string, data: Uint8Array | string, options?: { mode?: number }): Promise<void> {
    this.writtenPaths.push(path);
    this.writeCalls.push({ id, path, data, options });
    const sandboxFiles = this.files.get(id) ?? new Map();
    sandboxFiles.set(path, data);
    this.files.set(id, sandboxFiles);
  }

  readonly writtenPaths: string[] = [];
  readonly writeCalls: Array<{
    id: string;
    path: string;
    data: Uint8Array | string;
    options?: { mode?: number };
  }> = [];
  readonly removedFiles: Array<{ id: string; path: string }> = [];

  async removeFile(id: string, path: string): Promise<void> {
    this.removedFiles.push({ id, path });
    this.files.get(id)?.delete(path);
  }

  async listFiles(id: string, _root?: string): Promise<Array<{ path: string; size?: number; isSymlink?: boolean }>> {
    const sandboxFiles = this.files.get(id) ?? new Map();
    return [...sandboxFiles.entries()].map(([p, d]) => ({
      path: p,
      size: typeof d === "string" ? Buffer.byteLength(d) : d.length,
    }));
  }

  async exportLogs(_id: string): Promise<void> {
    // no-op
  }

  seedFile(id: string, path: string, data: Uint8Array | string): void {
    const sandboxFiles = this.files.get(id) ?? new Map();
    sandboxFiles.set(path, data);
    this.files.set(id, sandboxFiles);
  }
}

function allProbesPass(): ProbeResultLookup {
  return {
    P10: { id: "P10", passed: true },
    P11: { id: "P11", passed: true },
    P16: { id: "P16", passed: true },
  };
}

function makeBackend(
  client: DockerCloudClient,
  probes?: ProbeResultLookup
): DockerCloudSandboxBackend {
  const policy = buildRunNetworkPolicy(`run-${Math.random().toString(36).slice(2)}`);
  return new DockerCloudSandboxBackend({ client, probes, networkPolicy: policy });
}

describe("DockerCloudSandboxBackend: factory selection", () => {
  it("selects DockerCloudSandboxBackend when EXECUTION_BACKEND=docker-cloud-sandbox", () => {
    const prev = process.env.EXECUTION_BACKEND;
    process.env.EXECUTION_BACKEND = "docker-cloud-sandbox";
    try {
      const client = new FakeCloudClient();
      const backend = selectExecutionBackend({ client, probes: allProbesPass() });
      assert.ok(backend instanceof DockerCloudSandboxBackend);
      assert.equal(backend.kind, "docker-cloud-sandbox");
    } finally {
      if (prev === undefined) delete process.env.EXECUTION_BACKEND;
      else process.env.EXECUTION_BACKEND = prev;
    }
  });

  it("createProductionExecutionBackend selects DockerCloudSandboxBackend with explicit kind", () => {
    const client = new FakeCloudClient();
    const backend = createProductionExecutionBackend("docker-cloud-sandbox", {
      client,
      probes: allProbesPass(),
    });
    assert.ok(backend instanceof DockerCloudSandboxBackend);
    assert.equal(backend.kind, "docker-cloud-sandbox");
  });

  it("defaults safely to createExecutionBackend (instabox-docker) otherwise", () => {
    const prev = process.env.EXECUTION_BACKEND;
    delete process.env.EXECUTION_BACKEND;
    try {
      const backend = selectExecutionBackend();
      assert.equal(backend.kind, "instabox-docker");
    } finally {
      if (prev !== undefined) process.env.EXECUTION_BACKEND = prev;
    }
  });

  it("throws when docker-cloud-sandbox is selected without a client adapter", () => {
    const prevUser = process.env.DOCKER_USERNAME;
    const prevPat = process.env.DOCKER_PAT;
    delete process.env.DOCKER_USERNAME;
    delete process.env.DOCKER_PAT;
    try {
      assert.throws(
        () => selectExecutionBackend("docker-cloud-sandbox", {}),
        /requires an injected DockerCloudClient/
      );
    } finally {
      if (prevUser === undefined) delete process.env.DOCKER_USERNAME;
      else process.env.DOCKER_USERNAME = prevUser;
      if (prevPat === undefined) delete process.env.DOCKER_PAT;
      else process.env.DOCKER_PAT = prevPat;
    }
  });
});
describe("Topology P-B enforcement", () => {
  it("rejects launching kiro-cli inside a cloud sandbox", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "k1", image: PINNED_IMAGE });
    await assert.rejects(
      () => backend.execWithIdempotency(box.id, { argv: ["kiro-cli", "run"] }),
      (err: unknown) => {
        assert.ok(err instanceof TopologyViolationError);
        assert.equal((err as TopologyViolationError).code, "TOPOLOGY_P_B_VIOLATION");
        return true;
      }
    );
  });

  it("rejects launching Necromancer inside a cloud sandbox", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "k2", image: PINNED_IMAGE });
    await assert.rejects(
      () => backend.execWithIdempotency(box.id, { argv: ["necromancer", "--serve"] }),
      (err: unknown) => err instanceof TopologyViolationError
    );
  });

  it("requires P10 and P11 recorded pass before a kiro-cli launch", async () => {
    const client = new FakeCloudClient();
    const probes: ProbeResultLookup = {
      P10: { id: "P10", passed: false },
      P11: { id: "P11", passed: true },
      P16: { id: "P16", passed: true },
    };
    const backend = makeBackend(client, probes);
    const box = await backend.create({ idempotencyKey: "k3", image: PINNED_IMAGE });
    await assert.rejects(
      () => backend.execWithIdempotency(box.id, { argv: ["kiro-cli", "run"] }),
      (err: unknown) => {
        assert.ok(err instanceof TopologyViolationError);
        assert.ok((err as TopologyViolationError).missingProbes.includes("P10"));
        return true;
      }
    );
  });

  it("runs a normal command even when probes are missing (only kiro-cli/Necromancer gated)", async () => {
    const client = new FakeCloudClient();
    const probes: ProbeResultLookup = {
      P10: { id: "P10", passed: false },
      P11: { id: "P11", passed: false },
    };
    const backend = makeBackend(client, probes);
    const box = await backend.create({ idempotencyKey: "k5", image: PINNED_IMAGE });
    const outcome = await backend.execWithIdempotency(box.id, { argv: ["echo", "hi"] });
    assert.equal(outcome.exitCode, 0);
  });

  it("runs a normal command once P10/P11 pass", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "k4", image: PINNED_IMAGE });
    const outcome = await backend.execWithIdempotency(box.id, { argv: ["echo", "hi"] });
    assert.equal(outcome.exitCode, 0);
  });
});
describe("Argv-array enforcement and UID 0 rejection", () => {
  it("rejects a shell string command", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "a1", image: PINNED_IMAGE });
    await assert.rejects(
      () =>
        backend.execWithIdempotency(box.id, {
          argv: "sh -c 'echo hi'",
        } as unknown as ExecRequest),
      (err: unknown) => err instanceof ArgvValidationError || err instanceof SpecValidationError
    );
  });

  it("rejects uid 0 in the exec request", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "a2", image: PINNED_IMAGE });
    await assert.rejects(
      () =>
        backend.execWithIdempotency(box.id, {
          argv: ["whoami"],
          user: 0,
        } as ExecRequest),
      (err: unknown) => err instanceof RootUserRejectedError
    );
  });

  it("rejects user root in the exec request", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "a3", image: PINNED_IMAGE });
    await assert.rejects(
      () =>
        backend.execWithIdempotency(box.id, {
          argv: ["whoami"],
          user: "root",
        } as ExecRequest),
      (err: unknown) => err instanceof RootUserRejectedError
    );
  });

  it("rejects uid 0 in the sandbox spec at create", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    await assert.rejects(
      () => backend.create({ idempotencyKey: "a4", image: PINNED_IMAGE, uid: 0 }),
      (err: unknown) => err instanceof RootUserRejectedError
    );
  });

  it("rejects an empty argv array", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "a5", image: PINNED_IMAGE });
    await assert.rejects(
      () => backend.execWithIdempotency(box.id, { argv: [] }),
      (err: unknown) => err instanceof ArgvValidationError
    );
  });
});
describe("Probe P16 separateStderr handling", () => {
  it("exposes separateStderr:false and a single merged stream when P16 not passed", async () => {
    const client = new FakeCloudClient((_id, argv) => ({
      exitCode: 0,
      timedOut: false,
      oomKilled: false,
      separateStderr: false,
      chunks: [
        { seq: 0, stream: "stdout", data: "out\n", at: 1 },
        { seq: 1, stream: "stderr", data: "err\n", at: 2 },
      ],
      stdoutTail: "out\n",
      stderrTail: "err\n",
      logRef: "log-p16",
    }));
    const probes: ProbeResultLookup = {
      P10: { id: "P10", passed: true },
      P11: { id: "P11", passed: true },
      P16: { id: "P16", passed: false },
    };
    const backend = makeBackend(client, probes);
    const box = await backend.create({ idempotencyKey: "p16-1", image: PINNED_IMAGE });
    const result = (await box.run({ argv: ["combined"] })) as unknown as {
      separateStderr: boolean;
    };
    assert.equal(result.separateStderr, false);

    const proc = await box.exec({ argv: ["combined"] });
    const chunks: Array<{ stream?: string }> = [];
    if (proc.output) {
      for await (const c of proc.output) {
        chunks.push({ stream: c.stream });
      }
    }
    assert.equal(chunks.length, 2);
    assert.ok(chunks.every((c) => c.stream === "merged"));
  });

  it("exposes separateStderr:true when P16 passed", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "p16-2", image: PINNED_IMAGE });
    const result = (await box.run({ argv: ["split"] })) as unknown as {
      separateStderr: boolean;
    };
    assert.equal(result.separateStderr, true);
  });
});

describe("normalizeKitArgv and DockerCloudSandbox kit python3 rewrite", () => {
  it("rewrites leading bare python to python3 on the default kit only", () => {
    const original = ["python", "-c", "ok"];
    assert.deepEqual(normalizeKitArgv(original, undefined), ["python3", "-c", "ok"]);
    assert.deepEqual(normalizeKitArgv(original, ""), ["python3", "-c", "ok"]);
    assert.deepEqual(normalizeKitArgv(original, "   "), ["python3", "-c", "ok"]);
    // Does not mutate caller's argv array.
    assert.deepEqual(original, ["python", "-c", "ok"]);

    // Untouched executables and paths on the default kit.
    assert.deepEqual(normalizeKitArgv(["python3", "-c", "ok"]), ["python3", "-c", "ok"]);
    assert.deepEqual(normalizeKitArgv(["python2", "-V"]), ["python2", "-V"]);
    assert.deepEqual(normalizeKitArgv(["python3.12", "-V"]), ["python3.12", "-V"]);
    assert.deepEqual(normalizeKitArgv(["/usr/bin/python", "-V"]), ["/usr/bin/python", "-V"]);
    assert.deepEqual(normalizeKitArgv(["pip", "install", "pytest"]), ["pip", "install", "pytest"]);

    // Untouched when an explicit custom image is set.
    assert.deepEqual(normalizeKitArgv(original, PINNED_IMAGE), ["python", "-c", "ok"]);
    assert.deepEqual(normalizeKitArgv(original, "python:3.12"), ["python", "-c", "ok"]);
  });

  it("DockerCloudSandbox rewrites python to python3 in both run() and exec() for the default kit and leaves custom images untouched", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());

    const kitBox = await backend.create({ idempotencyKey: "kit-py3" });
    await kitBox.run({ argv: ["python", "-c", "ok"] });
    const proc = await kitBox.exec({ argv: ["python", "-m", "pytest"] });
    await proc.wait();

    const customBox = await backend.create({
      idempotencyKey: "custom-py",
      image: PINNED_IMAGE,
    });
    await customBox.run({ argv: ["python", "-c", "ok"] });

    assert.deepEqual(
      client.execCalls.map((c) => c.argv),
      [
        ["python3", "-c", "ok"],
        ["python3", "-m", "pytest"],
        ["python", "-c", "ok"],
      ]
    );
  });
});
/** In-memory host worktree used as the authoritative edit source. */
class FakeHostWorktree implements HostWorktree {
  readonly root = "/host/worktree";
  readonly files = new Map<string, Uint8Array | string>();
  constructor(seed?: Record<string, string>) {
    if (seed) {
      for (const [k, v] of Object.entries(seed)) this.files.set(k, v);
    }
  }
  async listFiles(_root?: string): Promise<Array<{ path: string; size?: number; isSymlink?: boolean }>> {
    return [...this.files.entries()].map(([p, d]) => ({
      path: p,
      size: typeof d === "string" ? Buffer.byteLength(d) : d.length,
    }));
  }
  async readFile(relPath: string): Promise<Uint8Array | string> {
    const v = this.files.get(relPath);
    if (v === undefined) throw new Error(`missing ${relPath}`);
    return v;
  }
  async writeFile(relPath: string, data: Uint8Array | string): Promise<void> {
    this.files.set(relPath, data);
  }
}

/** In-memory sync transport backed by a file map. */
class FakeSyncTransport implements SyncTransport {
  readonly files = new Map<string, Uint8Array | string>();
  constructor(seed?: Record<string, string>) {
    if (seed) {
      for (const [k, v] of Object.entries(seed)) this.files.set(k, v);
    }
  }
  async readSandboxFile(path: string): Promise<Uint8Array | string> {
    const v = this.files.get(path);
    if (v === undefined) throw new Error(`missing ${path}`);
    return v;
  }
  async writeSandboxFile(path: string, data: Uint8Array | string): Promise<void> {
    this.files.set(path, data);
  }
  async listSandboxFiles(_root?: string): Promise<Array<{ path: string; size?: number; isSymlink?: boolean; type?: string }>> {
    return [...this.files.entries()].map(([p, d]) => ({
      path: p,
      size: typeof d === "string" ? Buffer.byteLength(d) : d.length,
    }));
  }
}
describe("Workspace sync: host worktree authority and syncOut security", () => {
  it("syncIn pushes host worktree files into the sandbox", async () => {
    const worktree = new FakeHostWorktree({ "src/a.ts": "export const a = 1;", "package.json": "{}" });
    const transport = new FakeSyncTransport();
    const result = await syncIn(worktree, transport);
    assert.equal(result.ok, true);
    assert.ok(result.transferred.includes("src/a.ts"));
    assert.equal(await transport.readSandboxFile("src/a.ts"), "export const a = 1;");
  });

  it("syncOut rejects absolute POSIX paths", async () => {
    const transport = new FakeSyncTransport({ "/etc/passwd": "root" });
    const worktree = new FakeHostWorktree();
    await assert.rejects(
      () => syncOut(transport, worktree),
      (err: unknown) => err instanceof SandboxSyncValidationError
    );
  });

  it("syncOut rejects Windows absolute paths", async () => {
    const transport = new FakeSyncTransport({ "C:\\Windows\\system32": "x" });
    const worktree = new FakeHostWorktree();
    await assert.rejects(() => syncOut(transport, worktree));
  });

  it("syncOut rejects .. parent traversal", async () => {
    const transport = new FakeSyncTransport({ "../escape.txt": "x" });
    const worktree = new FakeHostWorktree();
    await assert.rejects(() => syncOut(transport, worktree));
  });

  it("syncOut rejects paths under .git/", async () => {
    const transport = new FakeSyncTransport({ ".git/config": "[core]" });
    const worktree = new FakeHostWorktree();
    await assert.rejects(() => syncOut(transport, worktree));
  });

  it("syncOut rejects paths under .kiro/", async () => {
    const transport = new FakeSyncTransport({ ".kiro/steering.md": "x" });
    const worktree = new FakeHostWorktree();
    await assert.rejects(() => syncOut(transport, worktree));
  });

  it("syncOut rejects symlinks", async () => {
    const transport = new FakeSyncTransport();
    transport.files.set("link.ts", "target");
    // Override listSandboxFiles to report a symlink entry.
    (transport as unknown as { listSandboxFiles: () => Promise<unknown[]> }).listSandboxFiles = async () => [
      { path: "link.ts", isSymlink: true },
    ];
    const worktree = new FakeHostWorktree();
    await assert.rejects(
      () => syncOut(transport, worktree),
      (err: unknown) => err instanceof SandboxSyncValidationError
    );
  });

  it("syncOut rejects oversized files", async () => {
    const big = "a".repeat(MAX_SYNC_FILE_BYTES + 10);
    const transport = new FakeSyncTransport({ "big.txt": big });
    const worktree = new FakeHostWorktree();
    await assert.rejects(() => syncOut(transport, worktree));
  });

  it("syncOut excludes node_modules and dist but keeps sources and lock files", async () => {
    const transport = new FakeSyncTransport({
      "node_modules/pkg/index.js": "x",
      "dist/bundle.js": "y",
      "src/index.ts": "z",
      "package-lock.json": "{}",
      "package.json": "{}",
    });
    const worktree = new FakeHostWorktree();
    const result = await syncOut(transport, worktree);
    assert.equal(result.ok, true);
    assert.ok(result.skipped.includes("node_modules/pkg/index.js"));
    assert.ok(result.skipped.includes("dist/bundle.js"));
    assert.ok(result.transferred.includes("src/index.ts"));
    assert.ok(result.transferred.includes("package-lock.json"));
    assert.ok(result.transferred.includes("package.json"));
    assert.ok(worktree.files.has("src/index.ts"));
  });
});
describe("SandboxSpec security rejection and default-deny network", () => {
  it("rejects specs carrying secret values in env", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    await assert.rejects(
      () =>
        backend.create({
          idempotencyKey: "s1",
          image: PINNED_IMAGE,
          env: { GITHUB_TOKEN: "ghp_secretvalue" },
        }),
      /secret denylist|secret pattern/
    );
  });

  it("rejects non-empty secrets field", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    await assert.rejects(
      () => backend.create({ idempotencyKey: "s2", image: PINNED_IMAGE, secrets: { a: 1 } }),
      /secrets field/
    );
  });

  it("rejects non-empty ports field", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    await assert.rejects(
      () => backend.create({ idempotencyKey: "s3", image: PINNED_IMAGE, ports: [8080] }),
      /ports field/
    );
  });

  it("rejects denylisted env var names", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    await assert.rejects(
      () =>
        backend.create({
          idempotencyKey: "s4",
          image: PINNED_IMAGE,
          env: { KIRO_API_KEY: "anything" },
        }),
      /secret denylist/
    );
  });

  it("defaults network to deny with an explicit allowlist", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "s5", image: PINNED_IMAGE });
    assert.ok(box);
    assert.equal(client.created.length, 1);
    // The spec handed to the cloud client carries the resolved default-deny network.
    const sent = client.created[0] as SandboxSpec & { network?: { default?: string } };
    assert.equal(sent.network?.default, "deny");
  });
});

describe("Default sandbox environment (PEP 668)", () => {
  it("sets PIP_BREAK_SYSTEM_PACKAGES=1 by default when spec.env is omitted", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    await backend.create({ idempotencyKey: "env-1", image: PINNED_IMAGE });
    assert.equal(client.created.length, 1);
    assert.equal(client.created[0]?.env?.PIP_BREAK_SYSTEM_PACKAGES, "1");
  });

  it("merges caller env with DEFAULT_SANDBOX_ENV", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    await backend.create({
      idempotencyKey: "env-2",
      image: PINNED_IMAGE,
      env: { FOO: "bar" },
    });
    assert.equal(client.created.length, 1);
    assert.equal(client.created[0]?.env?.FOO, "bar");
    assert.equal(client.created[0]?.env?.PIP_BREAK_SYSTEM_PACKAGES, "1");
  });

  it("lets caller spec.env override DEFAULT_SANDBOX_ENV on key collision", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    await backend.create({
      idempotencyKey: "env-3",
      image: PINNED_IMAGE,
      env: { PIP_BREAK_SYSTEM_PACKAGES: "0" },
    });
    assert.equal(client.created.length, 1);
    assert.equal(client.created[0]?.env?.PIP_BREAK_SYSTEM_PACKAGES, "0");
  });

  it("exposes DEFAULT_SANDBOX_ENV as frozen", () => {
    assert.ok(Object.isFrozen(DEFAULT_SANDBOX_ENV));
    assert.throws(() => {
      (DEFAULT_SANDBOX_ENV as Record<string, string>).PIP_BREAK_SYSTEM_PACKAGES = "0";
    }, TypeError);
    assert.equal(DEFAULT_SANDBOX_ENV.PIP_BREAK_SYSTEM_PACKAGES, "1");
  });
});

describe("Re-attachment, idempotency and streaming", () => {
  it("re-attaches via get(id) after host restart", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "r1", image: PINNED_IMAGE });
    // Simulate a fresh backend sharing the same client (host restart).
    const backend2 = makeBackend(client, allProbesPass());
    const reattached = await backend2.get(box.id);
    assert.ok(reattached);
    assert.equal(reattached!.id, box.id);
  });

  it("re-attaches via label-filtered list(labels)", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    await backend.create({
      idempotencyKey: "r2",
      image: PINNED_IMAGE,
      labels: { "git-graveyard.run-id": "run-42" },
    });
    const backend2 = makeBackend(client, allProbesPass());
    const listed = await backend2.list({ "git-graveyard.run-id": "run-42" });
    assert.ok(listed.length >= 1);
  });

  it("deduplicates create by idempotency key", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const a = await backend.create({ idempotencyKey: "dup", image: PINNED_IMAGE });
    const b = await backend.create({ idempotencyKey: "dup", image: PINNED_IMAGE });
    assert.equal(a.id, b.id);
    assert.equal(client.created.length, 1);
  });

  it("deduplicates exec by idempotency key", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "r3", image: PINNED_IMAGE });
    const o1 = await backend.execWithIdempotency(box.id, {
      argv: ["echo", "x"],
      idempotencyKey: "exec-key",
    });
    const o2 = await backend.execWithIdempotency(box.id, {
      argv: ["echo", "x"],
      idempotencyKey: "exec-key",
    });
    assert.equal(o1, o2);
    assert.equal(client.execCalls.length, 1);
  });

  it("produces sequenced monotonic output chunks", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "r4", image: PINNED_IMAGE });
    const proc = await box.exec({ argv: ["seq"] });
    const seqs: number[] = [];
    if (proc.output) {
      for await (const c of proc.output) seqs.push(c.seq);
    }
    for (let i = 1; i < seqs.length; i++) {
      assert.ok(seqs[i] > seqs[i - 1]);
    }
  });
});
describe("Sandbox exec/run enforce the shared Topology P-B and env guard", () => {
  it("box.exec rejects kiro-cli without calling client.exec", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "g1", image: PINNED_IMAGE });
    await assert.rejects(
      () => box.exec({ argv: ["kiro-cli", "run"] }),
      (err: unknown) => err instanceof TopologyViolationError
    );
    assert.equal(client.execCalls.length, 0);
  });

  it("box.run rejects Necromancer argv without calling client.exec", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "g2", image: PINNED_IMAGE });
    await assert.rejects(
      () => box.run({ argv: ["necromancer", "--serve"] }),
      (err: unknown) => err instanceof TopologyViolationError
    );
    assert.equal(client.execCalls.length, 0);
  });

  it("box.exec rejects a denylisted env var name without calling client.exec", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "g3", image: PINNED_IMAGE });
    await assert.rejects(
      () => box.exec({ argv: ["echo", "hi"], env: { GITHUB_TOKEN: "anything" } }),
      (err: unknown) => err instanceof SpecValidationError
    );
    assert.equal(client.execCalls.length, 0);
  });

  it("box.run rejects a denylisted env var value without calling client.exec", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "g4", image: PINNED_IMAGE });
    await assert.rejects(
      () => box.run({ argv: ["echo", "hi"], env: { GREETING: "ghp_secretvalue" } }),
      (err: unknown) => err instanceof SpecValidationError
    );
    assert.equal(client.execCalls.length, 0);
  });
});

describe("create() idempotency and restart re-attachment", () => {
  it("two concurrent creates with one key call createSandbox once", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const [a, b] = await Promise.all([
      backend.create({ idempotencyKey: "cc", image: PINNED_IMAGE }),
      backend.create({ idempotencyKey: "cc", image: PINNED_IMAGE }),
    ]);
    assert.equal(a.id, b.id);
    assert.equal(client.created.length, 1);
  });

  it("a fresh backend over the same client re-attaches instead of creating", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "re", image: PINNED_IMAGE });
    const backend2 = makeBackend(client, allProbesPass());
    const again = await backend2.create({ idempotencyKey: "re", image: PINNED_IMAGE });
    assert.equal(again.id, box.id);
    assert.equal(client.created.length, 1);
  });

  it("never re-attaches another key's sandbox when the client ignores the label filter", async () => {
    class UnfilteredClient extends FakeCloudClient {
      override async listSandboxes(): Promise<Array<{ id: string; labels?: Record<string, string> }>> {
        return super.listSandboxes();
      }
    }
    const client = new UnfilteredClient();
    const backend = makeBackend(client, allProbesPass());
    const first = await backend.create({ idempotencyKey: "key-a", image: PINNED_IMAGE });
    const backend2 = makeBackend(client, allProbesPass());
    const second = await backend2.create({ idempotencyKey: "key-b", image: PINNED_IMAGE });
    assert.notEqual(second.id, first.id);
    assert.equal(client.created.length, 2);
  });
});

describe("exec idempotency cache", () => {
  it("keys by sandbox id so the same key on two sandboxes runs twice", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const b1 = await backend.create({ idempotencyKey: "e1", image: PINNED_IMAGE });
    const b2 = await backend.create({ idempotencyKey: "e2", image: PINNED_IMAGE });
    await backend.execWithIdempotency(b1.id, { argv: ["echo"], idempotencyKey: "same" });
    await backend.execWithIdempotency(b2.id, { argv: ["echo"], idempotencyKey: "same" });
    assert.equal(client.execCalls.length, 2);
  });

  it("concurrent same-key calls share one client.exec", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "e3", image: PINNED_IMAGE });
    const [o1, o2] = await Promise.all([
      backend.execWithIdempotency(box.id, { argv: ["echo"], idempotencyKey: "ck" }),
      backend.execWithIdempotency(box.id, { argv: ["echo"], idempotencyKey: "ck" }),
    ]);
    assert.equal(o1, o2);
    assert.equal(client.execCalls.length, 1);
  });

  it("clears a sandbox's entries on destroy", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "e4", image: PINNED_IMAGE });
    await backend.execWithIdempotency(box.id, { argv: ["echo"], idempotencyKey: "dk" });
    assert.equal(client.execCalls.length, 1);
    await backend.destroy(box.id);
    await backend.execWithIdempotency(box.id, { argv: ["echo"], idempotencyKey: "dk" });
    assert.equal(client.execCalls.length, 2);
  });
});

describe("Cloud lifecycle: pull failures and stale sweeps", () => {
  it("destroys the sandbox and frees the slot when syncOut fails", async () => {
    const lc = new CloudSandboxLifecycle();
    const boom = new Error("sync failed");
    let destroyed = false;
    lc.register(
      "box-1",
      "run-1",
      {
        async destroy() {
          destroyed = true;
        },
      },
      {
        async syncOut() {
          throw boom;
        },
      }
    );
    const result = await lc.pullAndDestroy("box-1");
    assert.equal(destroyed, true);
    assert.equal(result.destroyed, true);
    assert.equal(result.pullError, boom);
    assert.equal(lc.get("box-1")!.state, "destroyed");
    // Slot released, so a new run can register.
    lc.register("box-2", "run-2");
  });

  it("expireStale processes every stale record even when one fails", async () => {
    let now = 1_000_000;
    const lc = new CloudSandboxLifecycle({ now: () => now });
    const destroyed: string[] = [];
    lc.register(
      "box-1",
      "run-1",
      {
        async destroy() {
          destroyed.push("box-1");
        },
      },
      {
        async syncOut() {
          throw new Error("boom");
        },
      }
    );
    lc.register(
      "box-2",
      "run-2",
      {
        async destroy() {
          destroyed.push("box-2");
        },
      },
      {
        async syncOut() {
          return { ok: true, transferred: [], skipped: [], rejected: [] };
        },
      }
    );
    now += DEFAULT_SANDBOX_TTL_MS + 1;
    const expired = await lc.expireStale();
    assert.deepEqual(expired.sort(), ["box-1", "box-2"]);
    assert.deepEqual(destroyed.sort(), ["box-1", "box-2"]);
    assert.ok(lc.errors.has("box-1"));
    assert.equal(lc.get("box-1")!.state, "expired");
    assert.equal(lc.get("box-2")!.state, "expired");
  });
});

describe("Host configuration: strict KIRO_CLI_BIN validation", () => {
  it("rejects a KIRO_CLI_BIN that does not exist", () => {
    assert.throws(
      () =>
        loadProductionHostConfig({
          env: { KIRO_CLI_BIN: "/opt/missing/kiro-cli" } as unknown as NodeJS.ProcessEnv,
          exists: () => false,
        }),
      (err: unknown) => err instanceof HostConfigError
    );
  });

  it("rejects a relative KIRO_CLI_BIN path", () => {
    assert.throws(
      () =>
        loadProductionHostConfig({
          env: { KIRO_CLI_BIN: "bin/kiro-cli" } as unknown as NodeJS.ProcessEnv,
          exists: () => true,
        }),
      (err: unknown) => err instanceof HostConfigError
    );
  });

  it("rejects a KIRO_CLI_BIN that is a directory", () => {
    assert.throws(
      () =>
        loadProductionHostConfig({
          env: { KIRO_CLI_BIN: "/opt/kiro-cli" } as unknown as NodeJS.ProcessEnv,
          exists: () => true,
          stat: () => ({ isFile: () => false }),
        }),
      (err: unknown) => err instanceof HostConfigError
    );
  });
});

describe("Cloud lifecycle: TTL, concurrency, snapshot, pull-before-destroy", () => {
  it("uses a default 1h TTL and a 24h hard cap", () => {
    assert.equal(DEFAULT_SANDBOX_TTL_MS, 3_600_000);
    assert.equal(MAX_SANDBOX_TTL_MS, 86_400_000);
    const lc = new CloudSandboxLifecycle();
    const rec = lc.register("box-1", "run-1");
    assert.equal(rec.ttlMs, DEFAULT_SANDBOX_TTL_MS);
    assert.equal(rec.expiresAt, rec.createdAt + DEFAULT_SANDBOX_TTL_MS);
  });

  it("renews TTL but refuses renewal past the 24h hard cap", () => {
    const lc = new CloudSandboxLifecycle();
    const rec = lc.register("box-1", "run-1");
    // Renew within cap.
    lc.renew("box-1", 3_600_000);
    assert.ok((lc.get("box-1")!.ttlMs) <= MAX_SANDBOX_TTL_MS);
    // Attempt to exceed the 24h cap.
    assert.throws(
      () => lc.renew("box-1", MAX_SANDBOX_TTL_MS),
      (err: unknown) => err instanceof TtlCapExceededError
    );
    void rec;
  });

  it("enforces the 5-run concurrency limit", () => {
    const lc = new CloudSandboxLifecycle();
    assert.equal(MAX_CONCURRENT_RUNS, 5);
    for (let i = 0; i < 5; i++) {
      lc.register(`box-${i}`, `run-${i}`);
    }
    assert.throws(
      () => lc.register("box-6", "run-6"),
      (err: unknown) => err instanceof ConcurrencyQuotaExceededError
    );
  });

  it("prohibits snapshot creation", async () => {
    const lc = new CloudSandboxLifecycle();
    await assert.rejects(
      () => lc.snapshot("box-1"),
      (err: unknown) => err instanceof SnapshotProhibitedError
    );
  });

  it("pulls artifacts and logs before destroy", async () => {
    const lc = new CloudSandboxLifecycle();
    const events: string[] = [];
    let destroyed = false;
    lc.register(
      "box-1",
      "run-1",
      {
        async destroy() {
          destroyed = true;
          events.push("destroy");
        },
      },
      {
        async syncOut() {
          events.push("syncOut");
          return { ok: true, transferred: [], skipped: [], rejected: [] };
        },
        async exportLogs() {
          events.push("exportLogs");
        },
      }
    );
    await lc.pullAndDestroy("box-1");
    assert.deepEqual(events, ["syncOut", "exportLogs", "destroy"]);
    assert.equal(destroyed, true);
    assert.equal(lc.get("box-1")!.state, "destroyed");
  });

  it("expires stale sandboxes cleanly, pulling first", async () => {
    let now = 1_000_000;
    const lc = new CloudSandboxLifecycle({ now: () => now });
    const events: string[] = [];
    lc.register(
      "box-1",
      "run-1",
      { async destroy() { events.push("destroy"); } },
      {
        async syncOut() {
          events.push("syncOut");
          return { ok: true, transferred: [], skipped: [], rejected: [] };
        },
      }
    );
    now += DEFAULT_SANDBOX_TTL_MS + 1;
    const expired = await lc.expireStale();
    assert.deepEqual(expired, ["box-1"]);
    assert.deepEqual(events, ["syncOut", "destroy"]);
    assert.equal(lc.get("box-1")!.state, "expired");
    // Run slot released, so a new run can register.
    lc.register("box-2", "run-2");
  });
});

describe("Host configuration", () => {
  it("loads a validated production host config", () => {
    const cfg = loadProductionHostConfig({
      env: { HOME: "/home/prod", KIRO_CLI_BIN: "/home/prod/.local/bin/kiro-cli" } as unknown as NodeJS.ProcessEnv,
      exists: (p) => p === "/home/prod/.local/bin/kiro-cli",
    });
    assert.equal(cfg.topology, "P-B");
    assert.equal(cfg.ttlMs, DEFAULT_SANDBOX_TTL_MS);
    assert.equal(cfg.maxTtlMs, MAX_SANDBOX_TTL_MS);
    assert.equal(cfg.maxConcurrentRuns, MAX_CONCURRENT_RUNS);
    assert.ok(cfg.allowedEgressHosts.length > 0);
    assert.equal(cfg.kiroCliBinary, "/home/prod/.local/bin/kiro-cli");
  });

  it("strictly rejects missing kiro-cli binary", () => {
    assert.throws(
      () =>
        loadProductionHostConfig({
          env: { HOME: "/home/prod" } as unknown as NodeJS.ProcessEnv,
          exists: () => false,
        }),
      (err: unknown) => err instanceof HostConfigError
    );
  });

  it("rejects empty egress allowlist", () => {
    assert.throws(
      () =>
        loadProductionHostConfig({
          env: { KIRO_CLI_BIN: "/bin/kiro-cli" } as unknown as NodeJS.ProcessEnv,
          exists: (p) => p === "/bin/kiro-cli",
          allowedEgressHosts: [],
        }),
      (err: unknown) => err instanceof HostConfigError
    );
  });

  it("provides a daemon supervision descriptor confirming external Necromancer", () => {
    const d = daemonSupervisionDescriptor();
    assert.equal(d.daemon, "necromancer");
    assert.equal(d.runsOutsideCloudSandboxes, true);
    assert.equal(d.kiroCliRunsOnHost, true);
    assert.equal(d.topology, "P-B");
  });
});

describe("Remote sandbox labels reach the client", () => {
  it("persists merged labels so a fresh backend re-attaches from client storage", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({
      idempotencyKey: "lbl-1",
      image: PINNED_IMAGE,
      labels: { "git-graveyard.run-id": "run-9", custom: "v" },
    });
    // The spec handed to the client carries the merged labels, reserved last.
    const sent = client.created[0] as SandboxSpec & {
      labels?: Record<string, string>;
    };
    assert.equal(sent.labels?.["git-graveyard.managed"], "true");
    assert.equal(sent.labels?.["git-graveyard.idempotency-key"], "lbl-1");
    assert.equal(sent.labels?.["git-graveyard.run-id"], "run-9");
    assert.equal(sent.labels?.custom, "v");
    // The client stored exactly what it received.
    assert.deepEqual(client.labelsById.get(box.id), sent.labels);

    // A fresh backend re-attaches using only what the client stored.
    const backend2 = makeBackend(client, allProbesPass());
    const again = await backend2.create({ idempotencyKey: "lbl-1", image: PINNED_IMAGE });
    assert.equal(again.id, box.id);
    assert.equal(client.created.length, 1);
  });

  it("does not let spec.labels override the reserved labels", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({
      idempotencyKey: "lbl-2",
      image: PINNED_IMAGE,
      labels: {
        "git-graveyard.managed": "false",
        "git-graveyard.idempotency-key": "spoofed",
      },
    });
    const stored = client.labelsById.get(box.id);
    assert.equal(stored?.["git-graveyard.managed"], "true");
    assert.equal(stored?.["git-graveyard.idempotency-key"], "lbl-2");
  });

  it("lets a create's own labels override the backend default labels", async () => {
    const client = new FakeCloudClient();
    const backend = new DockerCloudSandboxBackend({
      client,
      probes: allProbesPass(),
      networkPolicy: buildRunNetworkPolicy("run-labels-order"),
      labels: { team: "default" },
    });
    const box = await backend.create({
      idempotencyKey: "lbl-3",
      image: PINNED_IMAGE,
      labels: { team: "run" },
    });
    assert.equal(client.labelsById.get(box.id)?.team, "run");
  });
});

describe("Sandbox destroyed while createSandbox is in flight", () => {
  it("is neither cached nor returned", async () => {
    let backend!: DockerCloudSandboxBackend;
    class DestroyingClient extends FakeCloudClient {
      override async createSandbox(spec: SandboxSpec): Promise<{ id: string }> {
        const created = await super.createSandbox(spec);
        // A concurrent caller destroys the new sandbox before create() resumes.
        await backend.destroy(created.id);
        return created;
      }
    }
    const client = new DestroyingClient();
    backend = makeBackend(client, allProbesPass());
    await assert.rejects(
      backend.create({ idempotencyKey: "gone", image: PINNED_IMAGE }),
      (err: unknown) =>
        err instanceof SandboxDestroyedDuringCreateError && err.sandboxId === "box-1"
    );
    assert.equal(await backend.get("box-1"), undefined);
  });

  it("is refused when its destroy has started but not finished", async () => {
    let backend!: DockerCloudSandboxBackend;
    let finishDestroy!: () => void;
    let destroyStarted!: Promise<void>;
    class SlowDestroyClient extends FakeCloudClient {
      override async destroySandbox(id: string): Promise<void> {
        await new Promise<void>((resolve) => {
          finishDestroy = resolve;
        });
        return super.destroySandbox(id);
      }
      override async createSandbox(spec: SandboxSpec): Promise<{ id: string }> {
        const created = await super.createSandbox(spec);
        // A concurrent caller starts destroying the new sandbox; the remote
        // destroy is still running when createSandbox returns.
        destroyStarted = backend.destroy(created.id);
        return created;
      }
    }
    const client = new SlowDestroyClient();
    backend = makeBackend(client, allProbesPass());
    await assert.rejects(
      backend.create({ idempotencyKey: "half-gone", image: PINNED_IMAGE }),
      (err: unknown) => err instanceof SandboxDestroyedDuringCreateError
    );
    finishDestroy();
    await destroyStarted;
    assert.equal(await backend.get("box-1"), undefined);
  });

  it("keeps the in-flight mark until every overlapping destroy has finished", async () => {
    let calls = 0;
    let finishFirst!: () => void;
    class OverlapClient extends FakeCloudClient {
      override async destroySandbox(id: string): Promise<void> {
        calls += 1;
        if (calls === 2) throw new Error("second destroy failed");
        await new Promise<void>((resolve) => {
          finishFirst = resolve;
        });
        return super.destroySandbox(id);
      }
    }
    const client = new OverlapClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({ idempotencyKey: "overlap", image: PINNED_IMAGE });
    // The first destroy waits on the remote; the overlapping second one fails.
    const first = backend.destroy(box.id);
    await assert.rejects(backend.destroy(box.id), /second destroy failed/);
    // The first destroy is still running: the sandbox must not be handed out.
    assert.equal(await backend.get(box.id), undefined);
    finishFirst();
    await first;
    assert.equal(await backend.get(box.id), undefined);
  });
});

describe("Destroyed sandbox is not re-cached during provision", () => {
  it("does not return or cache a sandbox destroyed while create() awaits the remote list", async () => {
    const client = new FakeCloudClient();
    // Pre-seed an existing remote sandbox S carrying the idempotency key.
    const S = "box-existing";
    client.files.set(S, new Map());
    client.labelsById.set(S, {
      "git-graveyard.managed": "true",
      "git-graveyard.idempotency-key": "K",
    });

    let releaseList!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const originalList = client.listSandboxes.bind(client);
    let listEntered = false;
    (
      client as unknown as {
        listSandboxes: (labels?: Record<string, string>) => Promise<
          Array<{ id: string; labels?: Record<string, string> }>
        >;
      }
    ).listSandboxes = async (labels?: Record<string, string>) => {
      listEntered = true;
      await gate;
      return originalList(labels);
    };

    const backend = makeBackend(client, allProbesPass());
    const createPromise = backend.create({ idempotencyKey: "K", image: PINNED_IMAGE });

    // Wait until provision has entered the delayed listSandboxes.
    while (!listEntered) {
      await new Promise((r) => setTimeout(r, 0));
    }

    // Attach S, then destroy it before the list resolves.
    const got = await backend.get(S);
    assert.equal(got?.id, S);
    await backend.destroy(S);

    releaseList();
    const result = await createPromise;

    // The destroyed S is neither returned nor cached; a new sandbox is created.
    assert.notEqual(result.id, S);
    assert.equal(client.created.length, 1);
    assert.equal(await backend.get(S), undefined);
  });
});

describe("Cloud lifecycle: log export after a failed sync", () => {
  it("exports logs even when syncOut fails, before destroy", async () => {
    const lc = new CloudSandboxLifecycle();
    const events: string[] = [];
    const syncErr = new Error("sync failed");
    const exportErr = new Error("export failed");
    lc.register(
      "box-1",
      "run-1",
      {
        async destroy() {
          events.push("destroy");
        },
      },
      {
        async syncOut() {
          events.push("syncOut");
          throw syncErr;
        },
        async exportLogs() {
          events.push("exportLogs");
          throw exportErr;
        },
      }
    );
    const result = await lc.pullAndDestroy("box-1");
    assert.deepEqual(events, ["syncOut", "exportLogs", "destroy"]);
    assert.equal(result.pullError, syncErr);
    assert.equal(result.exportError, exportErr);
    assert.equal(result.destroyed, true);
    assert.equal(lc.get("box-1")!.state, "destroyed");
  });
});

interface RecordedRun {
  argv: string[];
  options?: { workingDir?: string; env?: Record<string, string>; user?: string };
  call?: unknown;
}

/** In-memory sandbox handle as surfaced by the mocked SDK client. */
class MockSdkSandbox implements SdkSandbox {
  readonly name: string;
  readonly labels: Record<string, string>;
  readonly runs: RecordedRun[] = [];
  /**
   * Scripted stdout for the `WORKSPACE_DIR` startup probe. When set, the probe
   * argv short-circuits to this value with exit code 0; otherwise the default
   * `ok` output is returned (which is not an absolute path, so the caller keeps
   * its default workspace root).
   */
  workspaceDirProbe: string | null = null;
  /**
   * Number of initial `WORKSPACE_DIR` probes that should fail before the probe
   * starts succeeding. Models a transient probe failure (e.g. a flaky
   * transport) during lazy re-attach.
   */
  workspaceDirProbeFailures = 0;
  /**
   * When true, a scripted probe failure rejects (a transport/throw error);
   * otherwise the probe returns a non-zero exit code.
   */
  workspaceDirProbeThrows = false;
  private readonly stored = new Map<string, Uint8Array>();
  /**
   * Every `files.write` call, including the raw third `input` argument and the
   * total argument count, so tests can assert that an explicit `{ mode }` is
   * forwarded (and that a 2-argument call omits the input entirely).
   */
  readonly writes: Array<{
    path: string;
    content: Uint8Array | string;
    argCount: number;
    input?: unknown;
  }> = [];

  constructor(name: string, labels: Record<string, string>) {
    this.name = name;
    this.labels = labels;
  }

  /** Absolute paths currently persisted in this sandbox's filesystem. */
  storedPaths(): string[] {
    return [...this.stored.keys()];
  }

  get core(): { labels: Record<string, string> } {
    return { labels: this.labels };
  }

  readonly files = {
    read: async (filePath: string): Promise<Uint8Array> => {
      const value = this.stored.get(filePath);
      if (!value) {
        const err = new Error(`no such file: ${filePath}`);
        (err as { httpStatus?: number }).httpStatus = 404;
        throw err;
      }
      return value;
    },
    write: async (
      filePath: string,
      content: Uint8Array | string,
      ...rest: unknown[]
    ): Promise<void> => {
      this.writes.push({
        path: filePath,
        content,
        argCount: 2 + rest.length,
        input: rest[0],
      });
      this.stored.set(
        filePath,
        typeof content === "string" ? new TextEncoder().encode(content) : content
      );
    },
    mkdir: async (): Promise<void> => {
      // Directories are implied by stored file paths in this mock.
    },
    all: async (rootPath: string): Promise<SdkFileEntry[]> => {
      const out: SdkFileEntry[] = [];
      for (const [p, value] of this.stored.entries()) {
        if (rootPath && !p.startsWith(rootPath)) continue;
        out.push({ path: p, size: value.length, type: "regular" });
      }
      return out;
    },
  };

  async run(
    argv: string[],
    options?: { workingDir?: string; env?: Record<string, string>; user?: string },
    call?: unknown
  ): Promise<SdkRunResult> {
    this.runs.push({ argv: [...argv], options, call });
    if (
      this.workspaceDirProbe !== null &&
      argv[0] === "/bin/sh" &&
      argv[1] === "-c" &&
      typeof argv[2] === "string" &&
      argv[2].includes("WORKSPACE_DIR")
    ) {
      if (this.workspaceDirProbeFailures > 0) {
        this.workspaceDirProbeFailures -= 1;
        if (this.workspaceDirProbeThrows) {
          throw new Error("transient WORKSPACE_DIR probe failure");
        }
        return { exitCode: 1, stdout: "", stderr: "probe failed\n" };
      }
      return { exitCode: 0, stdout: this.workspaceDirProbe, stderr: "" };
    }
    if (argv[0] === "fail") {
      return { exitCode: 2, stdout: "", stderr: "boom\n" };
    }
    return { exitCode: 0, stdout: "ok\n", stderr: "" };
  }
}

/** Minimal in-memory mock of the @docker/sandboxes `Sandboxes` client. */
class MockSandboxesSdk implements SandboxesSdk {
  readonly sandboxes = new Map<string, MockSdkSandbox>();
  readonly created: Record<string, unknown>[] = [];
  readonly launched: Array<{ kit: string; input: Record<string, unknown> }> = [];
  private nextId = 1;
  /**
   * Scripted `WORKSPACE_DIR` startup-probe stdout applied to every sandbox this
   * mock provisions. `null` (the default) leaves the probe answer to
   * `MockSdkSandbox`'s default `ok` output.
   */
  workspaceDirProbe: string | null = null;

  private newSandbox(
    input: Record<string, unknown> | undefined
  ): MockSdkSandbox {
    const id = `box-${this.nextId++}`;
    const labels =
      (input?.labels as Record<string, string> | undefined) ?? {};
    const sandbox = new MockSdkSandbox(id, { ...labels });
    sandbox.workspaceDirProbe = this.workspaceDirProbe;
    this.sandboxes.set(id, sandbox);
    return sandbox;
  }

  readonly kits = {
    launchAndWait: async (
      name: string,
      input?: Record<string, unknown>
    ): Promise<SdkSandbox> => {
      this.launched.push({ kit: name, input: input ?? {} });
      return this.newSandbox(input);
    },
  };

  async create(input: Record<string, unknown>): Promise<SdkSandbox> {
    this.created.push(input);
    return this.newSandbox(input);
  }

  async get(name: string): Promise<SdkSandbox> {
    const sandbox = this.sandboxes.get(name);
    if (!sandbox) {
      const err = new Error(`sandbox '${name}' not found`);
      (err as { httpStatus?: number }).httpStatus = 404;
      throw err;
    }
    return sandbox;
  }

  async list(): Promise<SdkListPage> {
    return { items: [...this.sandboxes.values()] };
  }

  async deleteSandbox(input: { name: string }): Promise<void> {
    if (!this.sandboxes.has(input.name)) {
      const err = new Error(`sandbox '${input.name}' not found`);
      (err as { httpStatus?: number }).httpStatus = 404;
      throw err;
    }
    this.sandboxes.delete(input.name);
  }
}


describe("DockerSandboxesSdkClient: env credentials and offline lifecycle", () => {
  it("returns null from env when either credential is missing or blank", () => {
    assert.equal(
      createDockerSandboxesClientFromEnv({} as NodeJS.ProcessEnv),
      null
    );
    assert.equal(
      createDockerSandboxesClientFromEnv({
        DOCKER_USERNAME: "u",
      } as unknown as NodeJS.ProcessEnv),
      null
    );
    assert.equal(
      createDockerSandboxesClientFromEnv({
        DOCKER_PAT: "unit-test-pat",
      } as unknown as NodeJS.ProcessEnv),
      null
    );
    assert.equal(
      createDockerSandboxesClientFromEnv({
        DOCKER_USERNAME: "   ",
        DOCKER_PAT: "   ",
      } as unknown as NodeJS.ProcessEnv),
      null
    );
  });

  it("builds a configured client from env credentials", () => {
    const client = createDockerSandboxesClientFromEnv({
      DOCKER_USERNAME: "u",
      DOCKER_PAT: "unit-test-pat",
    } as unknown as NodeJS.ProcessEnv);
    assert.ok(client);
    assert.ok(client instanceof DockerSandboxesSdkClient);
  });

  it("runs the full lifecycle against a mock SDK", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "lc-1",
      labels: { "git-graveyard.idempotency-key": "lc-1", team: "alpha" },
      resources: { cpus: 2, memoryMiB: 1024 },
      network: { default: "deny", allow: [] },
    });

    // Default kit launches and CPU/memory are forwarded when no image is set.
    assert.equal(sdk.launched.length, 1);
    assert.equal(sdk.launched[0].kit, "shell");
    assert.deepEqual(
      (sdk.launched[0].input as { resources?: unknown }).resources,
      { cpus: 2, memoryMib: 1024 }
    );

    // The writable workspace root is ensured through safe argv execution.
    const sandbox = sdk.sandboxes.get(id)!;
    assert.ok(
      sandbox.runs.some(
        (r) => r.argv[0] === "mkdir" && r.argv.includes(SANDBOX_WORKSPACE_ROOT)
      )
    );

    // list with and without label filters.
    const all = await client.listSandboxes();
    assert.equal(all.length, 1);
    const filtered = await client.listSandboxes({ team: "alpha" });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, id);
    assert.equal((await client.listSandboxes({ team: "beta" })).length, 0);

    // get returns labels and undefined on not-found.
    const got = await client.getSandbox(id);
    assert.ok(got);
    assert.equal(got!.labels?.["git-graveyard.idempotency-key"], "lc-1");
    assert.equal(await client.getSandbox("missing"), undefined);

    // file write / read / list round-trip.
    await client.writeFile(id, "src/a.ts", "export const a = 1;");
    const bytes = await client.readFile(id, "src/a.ts");
    assert.equal(
      Buffer.from(bytes as Uint8Array).toString(),
      "export const a = 1;"
    );
    const files = await client.listFiles(id);
    assert.ok(files.some((f) => f.path === "src/a.ts"));

    // path validation rejects traversal before touching the transport.
    await assert.rejects(() => client.readFile(id, "../escape"));

    // exec maps stdout/stderr and never throws on a non-zero exit code.
    const ok = await client.exec(id, ["echo", "hi"]);
    assert.equal(ok.exitCode, 0);
    assert.ok(ok.chunks.some((c) => c.stream === "stdout"));
    const failed = await client.exec(id, ["fail"]);
    assert.equal(failed.exitCode, 2);
    assert.ok(failed.stderrTail.includes("boom"));

    // destroy is idempotent and clears the sandbox.
    await client.destroySandbox(id);
    assert.equal(await client.getSandbox(id), undefined);
    await client.destroySandbox(id);
  });


  it("launches from an OCI image ref via imageRef and preserves resources", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "img-1",
      image: PINNED_IMAGE,
      resources: { cpus: 2, memoryMiB: 1024 },
      network: { default: "deny", allow: [] },
    });
    assert.equal(sdk.created.length, 1);
    assert.equal(sdk.launched.length, 0);
    const created = sdk.created[0] as {
      image?: string;
      imageRef?: string;
      resources?: unknown;
    };
    assert.equal(created.imageRef, PINNED_IMAGE);
    assert.equal(created.image, undefined);
    // An OCI image ref keeps the requested resources.
    assert.deepEqual(created.resources, { cpus: 2, memoryMib: 1024 });
    assert.ok(sdk.sandboxes.get(id));
  });

  it("launches a server-managed image resource via image and omits resources", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "img-2",
      image: "images/custom-1",
      imageSource: "managed",
      resources: { cpus: 2, memoryMiB: 1024 },
      network: { default: "deny", allow: [] },
    });
    assert.equal(sdk.created.length, 1);
    assert.equal(sdk.launched.length, 0);
    const created = sdk.created[0] as {
      image?: string;
      imageRef?: string;
      resources?: unknown;
      network?: unknown;
    };
    assert.equal(created.image, "images/custom-1");
    assert.equal(created.imageRef, undefined);
    // A server-managed image resource id must not carry `resources`.
    assert.equal(created.resources, undefined);
    // The resolved default-deny network is still forwarded.
    assert.deepEqual(created.network, { policies: [{ mode: "denyAll" }] });
    assert.ok(sdk.sandboxes.get(id));
  });

  it("routes an OCI reference shaped like images/ via imageRef, preserving resources", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    // No `imageSource` (or an explicit "registry") means the value is an OCI
    // reference even when it starts with `images/`; it must go out as imageRef
    // with its resources intact, never as a server-managed image id.
    await client.createSandbox({
      idempotencyKey: "img-3",
      image: "images/foo",
      resources: { cpus: 2, memoryMiB: 1024 },
      network: { default: "deny", allow: [] },
    });
    assert.equal(sdk.created.length, 1);
    assert.equal(sdk.launched.length, 0);
    const created = sdk.created[0] as {
      image?: string;
      imageRef?: string;
      resources?: unknown;
    };
    assert.equal(created.imageRef, "images/foo");
    assert.equal(created.image, undefined);
    assert.deepEqual(created.resources, { cpus: 2, memoryMib: 1024 });
  });

  it("forwards a default-deny network policy with the allowed hosts", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    await client.createSandbox({
      idempotencyKey: "net-1",
      network: {
        default: "deny",
        allow: [
          { host: "registry.npmjs.org" },
          { host: "  pypi.org  " },
          { host: "registry.npmjs.org" },
        ],
      },
    });
    assert.equal(sdk.launched.length, 1);
    const network = (sdk.launched[0].input as { network?: unknown }).network;
    assert.deepEqual(network, {
      policies: [
        { mode: "denyAll", allowNetworks: ["registry.npmjs.org", "pypi.org"] },
      ],
    });
  });

  it("omits allowNetworks when no egress hosts are allowed", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    await client.createSandbox({
      idempotencyKey: "net-2",
      network: { default: "deny", allow: [] },
    });
    const network = (sdk.launched[0].input as { network?: unknown }).network;
    assert.deepEqual(network, { policies: [{ mode: "denyAll" }] });
  });

  it("rejects a missing or non-default-deny network policy", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    await assert.rejects(
      () => client.createSandbox({ idempotencyKey: "net-missing" }),
      (err: unknown) =>
        err instanceof SpecValidationError &&
        /default-deny network policy/.test(err.message)
    );
    await assert.rejects(
      () =>
        client.createSandbox({
          idempotencyKey: "net-allow",
          network: { default: "allow" } as unknown as SandboxSpec["network"],
        }),
      (err: unknown) => err instanceof SpecValidationError
    );
    assert.equal(sdk.created.length, 0);
    assert.equal(sdk.launched.length, 0);
  });

  it("rejects root users at create and forwards a non-root user to run", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    await assert.rejects(
      () =>
        client.createSandbox({
          idempotencyKey: "uid-root",
          network: { default: "deny", allow: [] },
          user: { uid: 0 },
        }),
      (err: unknown) => err instanceof SpecValidationError
    );
    await assert.rejects(
      () =>
        client.createSandbox({
          idempotencyKey: "user-root",
          network: { default: "deny", allow: [] },
          user: 0,
        } as unknown as SandboxSpec),
      (err: unknown) => err instanceof SpecValidationError
    );

    const { id } = await client.createSandbox({
      idempotencyKey: "uid-1000",
      network: { default: "deny", allow: [] },
      user: { uid: 1000 },
    });
    await client.exec(id, ["whoami"]);
    const sandbox = sdk.sandboxes.get(id)!;
    const run = sandbox.runs.find((r) => r.argv[0] === "whoami");
    assert.ok(run);
    assert.equal(run!.options?.user, "1000");
  });

  it("deletes an orphaned sandbox when waitUntilRunning fails", async () => {
    const sdk = new MockSandboxesSdk();
    const originalCreate = sdk.create.bind(sdk);
    sdk.create = async (input) => {
      const sandbox = await originalCreate(input);
      sandbox.waitUntilRunning = async () => {
        throw new Error("sandbox never started");
      };
      return sandbox;
    };
    const deleted: string[] = [];
    const originalDelete = sdk.deleteSandbox.bind(sdk);
    sdk.deleteSandbox = async (input) => {
      deleted.push(input.name);
      return originalDelete(input);
    };
    const client = new DockerSandboxesSdkClient({ sdk });
    await assert.rejects(
      () =>
        client.createSandbox({
          idempotencyKey: "orphan",
          image: PINNED_IMAGE,
          network: { default: "deny", allow: [] },
        }),
      /never started/
    );
    assert.deepEqual(deleted, ["box-1"]);
  });
});

describe("DockerSandboxesSdkClient: resources casing and timeout mapping", () => {
  it("forwards { cpus, memoryMib } (lowercase b) to the SDK when the spec sets memoryMiB", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    await client.createSandbox({
      idempotencyKey: "res-1",
      resources: { cpus: 4, memoryMiB: 2048 },
      network: { default: "deny", allow: [] },
    });

    assert.equal(sdk.launched.length, 1);
    const resources = (
      sdk.launched[0].input as { resources?: Record<string, unknown> }
    ).resources;
    assert.equal(resources?.memoryMib, 2048);
    assert.equal(resources?.memoryMiB, undefined);
    assert.deepEqual(resources, { cpus: 4, memoryMib: 2048 });
  });

  it("maps a TimeoutError thrown by sandbox.run to a timed-out outcome", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "to-1",
      network: { default: "deny", allow: [] },
    });

    const sandbox = sdk.sandboxes.get(id)!;
    sandbox.run = async () => {
      throw new TimeoutError("exec timed out");
    };

    const outcome = await client.exec(id, ["sleep", "999"], { timeoutMs: 5 });
    assert.equal(outcome.exitCode, null);
    assert.equal(outcome.timedOut, true);
    assert.equal(outcome.oomKilled, false);
    assert.equal(outcome.separateStderr, true);
    assert.deepEqual(outcome.chunks, []);
    assert.equal(outcome.stdoutTail, "");
    assert.equal(outcome.stderrTail, "");
    assert.equal(outcome.logRef, `${id}:exec`);
  });

  it("re-throws non-timeout errors from sandbox.run untouched", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "err-1",
      network: { default: "deny", allow: [] },
    });

    const sandbox = sdk.sandboxes.get(id)!;
    const boom = new Error("transport boom");
    sandbox.run = async () => {
      throw boom;
    };

    await assert.rejects(
      () => client.exec(id, ["echo", "hi"]),
      (err: unknown) => err === boom
    );
  });

  it("rethrows an invalidArgument error naming the command and working dir, preserving original message and cause", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "invalid-arg",
      network: { default: "deny", allow: [] },
    });

    const sandbox = sdk.sandboxes.get(id)!;
    const rejection = new Error("invalidArgument: binary python not found");
    sandbox.run = async () => {
      throw rejection;
    };

    await assert.rejects(
      () => client.exec(id, ["python", "-m", "pytest"]),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        const wrapped = err as Error;
        assert.match(wrapped.message, /"python"/);
        assert.match(wrapped.message, /invalidArgument/);
        assert.match(wrapped.message, /"\/home\/agent\/workspace"/);
        assert.match(
          wrapped.message,
          /\(original: invalidArgument: binary python not found\)/
        );
        assert.equal(wrapped.cause, rejection);
        // Not converted into a fake exit code: it stays a rejection.
        return true;
      }
    );
  });

  it("matches invalidArgument, INVALID_ARGUMENT, and invalid_argument in message or string code", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "invalid-code",
      network: { default: "deny", allow: [] },
    });

    const sandbox = sdk.sandboxes.get(id)!;
    const cases: Array<{ err: Error & { code?: string }; expectedOriginal: string }> = [
      {
        err: Object.assign(new Error("request failed"), { code: "invalidArgument" }),
        expectedOriginal: "request failed",
      },
      {
        err: Object.assign(new Error("rpc failed"), { code: "INVALID_ARGUMENT" }),
        expectedOriginal: "rpc failed",
      },
      {
        err: Object.assign(new Error("bad arg"), { code: "invalid_argument" }),
        expectedOriginal: "bad arg",
      },
      {
        err: new Error("INVALID_ARGUMENT: missing executable"),
        expectedOriginal: "INVALID_ARGUMENT: missing executable",
      },
      {
        err: new Error("invalid_argument: missing executable"),
        expectedOriginal: "invalid_argument: missing executable",
      },
    ];

    for (const { err: rejection, expectedOriginal } of cases) {
      sandbox.run = async () => {
        throw rejection;
      };
      await assert.rejects(
        () => client.exec(id, ["python", "-m", "pytest"]),
        (err: unknown) =>
          err instanceof Error &&
          /invalidArgument/.test(err.message) &&
          err.message.includes(`(original: ${expectedOriginal})`) &&
          (err as Error).cause === rejection
      );
    }
  });

  it("matches numeric or string status/statusCode 400 only when paired with an invalid-argument token", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "invalid-status-400",
      network: { default: "deny", allow: [] },
    });

    const sandbox = sdk.sandboxes.get(id)!;

    // 400 + token matches (both numeric and string status / statusCode).
    const matching: Array<Error & { status?: unknown; statusCode?: unknown; code?: string }> = [
      Object.assign(new Error("INVALID_ARGUMENT: no binary"), { status: 400 }),
      Object.assign(new Error("invalid_argument: no binary"), { status: "400" }),
      Object.assign(new Error("bad input"), { statusCode: 400, code: "INVALID_ARGUMENT" }),
      Object.assign(new Error("bad input"), { statusCode: "400", code: "invalidArgument" }),
    ];
    for (const rejection of matching) {
      sandbox.run = async () => {
        throw rejection;
      };
      await assert.rejects(
        () => client.exec(id, ["python", "-m", "pytest"]),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes(`(original: ${rejection.message})`) &&
          (err as Error).cause === rejection
      );
    }

    // Conservative: bare 400 without a token or non-400 status with a token must propagate unchanged.
    const nonMatching: Array<Error & { status?: unknown; statusCode?: unknown; code?: string }> = [
      Object.assign(new Error("Bad Request"), { status: 400 }),
      Object.assign(new Error("Bad Request"), { statusCode: "400" }),
      Object.assign(new Error("invalidArgument"), { status: 500 }),
      Object.assign(new Error("upstream error"), { statusCode: "502", code: "INVALID_ARGUMENT" }),
    ];
    for (const rejection of nonMatching) {
      sandbox.run = async () => {
        throw rejection;
      };
      await assert.rejects(
        () => client.exec(id, ["python", "-m", "pytest"]),
        (err: unknown) => err === rejection
      );
    }
  });
});

describe("DockerSandboxesSdkClient: exec timeout and truncation", () => {
  it("defaults timeoutMs to DEFAULT_CLOUD_EXEC_TIMEOUT_MS when omitted", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "to-default",
      network: { default: "deny", allow: [] },
    });
    await client.exec(id, ["echo", "hi"]);
    const sandbox = sdk.sandboxes.get(id)!;
    const last = sandbox.runs[sandbox.runs.length - 1];
    assert.deepEqual(last.call, { timeoutMs: DEFAULT_CLOUD_EXEC_TIMEOUT_MS });
  });

  it("honors a caller-supplied timeoutMs", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "to-explicit",
      network: { default: "deny", allow: [] },
    });
    await client.exec(id, ["echo", "hi"], { timeoutMs: 5_000 });
    const sandbox = sdk.sandboxes.get(id)!;
    const last = sandbox.runs[sandbox.runs.length - 1];
    assert.deepEqual(last.call, { timeoutMs: 5_000 });
  });

  it("marks truncated when maxOutputBytes cuts stdout", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "trunc-bytes",
      network: { default: "deny", allow: [] },
    });
    const sandbox = sdk.sandboxes.get(id)!;
    sandbox.run = async () => ({
      exitCode: 0,
      stdout: "a".repeat(64),
      stderr: "",
    });
    const outcome = await client.exec(id, ["big"], { maxOutputBytes: 8 });
    assert.equal(outcome.truncated, true);
    assert.equal(outcome.stdoutTail.length, 8);
  });

  it("marks truncated when the SDK reports an incomplete result", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "trunc-incomplete",
      network: { default: "deny", allow: [] },
    });
    const sandbox = sdk.sandboxes.get(id)!;
    sandbox.run = async () => ({
      exitCode: 0,
      stdout: "ok\n",
      stderr: "",
      incomplete: true,
    });
    const outcome = await client.exec(id, ["partial"]);
    assert.equal(outcome.truncated, true);
  });

  it("does not mark truncated for a complete, untruncated result", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "trunc-none",
      network: { default: "deny", allow: [] },
    });
    const outcome = await client.exec(id, ["echo", "hi"]);
    assert.equal(outcome.truncated, false);
  });
});

describe("DockerSandboxesSdkClient: workspace root and cwd mapping", () => {
  it("uses the writable /home/agent/workspace root", () => {
    assert.equal(SANDBOX_WORKSPACE_ROOT, "/home/agent/workspace");
  });

  it("maps legacy /workspace cwds onto the real workspace root", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "cwd-map",
      network: { default: "deny", allow: [] },
    });
    const sandbox = sdk.sandboxes.get(id)!;
    const lastWorkingDir = (): string | undefined =>
      sandbox.runs[sandbox.runs.length - 1].options?.workingDir;

    // Omitted cwd -> default writable workspace root.
    await client.exec(id, ["echo", "a"]);
    assert.equal(lastWorkingDir(), "/home/agent/workspace");

    // Exact /workspace -> writable workspace root.
    await client.exec(id, ["echo", "b"], { cwd: "/workspace" });
    assert.equal(lastWorkingDir(), "/home/agent/workspace");

    // /workspace/sub -> writable workspace root + sub.
    await client.exec(id, ["echo", "c"], { cwd: "/workspace/sub" });
    assert.equal(lastWorkingDir(), "/home/agent/workspace/sub");

    // An unrelated absolute path passes through unchanged.
    await client.exec(id, ["echo", "d"], { cwd: "/tmp" });
    assert.equal(lastWorkingDir(), "/tmp");
  });

  it("rejects a cwd that escapes the workspace root", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "cwd-escape",
      network: { default: "deny", allow: [] },
    });
    await assert.rejects(
      () => client.exec(id, ["echo", "x"], { cwd: "/workspace/../etc" }),
      (err: unknown) => err instanceof SpecValidationError
    );
  });

  it("resolveWorkingDir normalizes empty/blank and passthrough inputs", () => {
    assert.equal(resolveWorkingDir(), SANDBOX_WORKSPACE_ROOT);
    assert.equal(resolveWorkingDir("   "), SANDBOX_WORKSPACE_ROOT);
    assert.equal(resolveWorkingDir("/workspace"), SANDBOX_WORKSPACE_ROOT);
    assert.equal(resolveWorkingDir("/workspace/"), SANDBOX_WORKSPACE_ROOT);
    assert.equal(
      resolveWorkingDir("/workspace/sub"),
      "/home/agent/workspace/sub"
    );
    assert.equal(resolveWorkingDir("/tmp"), "/tmp");
  });

  it("resolveWorkingDir allows a dot-dot-prefixed directory name (no false escape)", () => {
    // `/workspace/..cache` normalizes to the relative member `..cache`, which is
    // a legitimate directory name — not parent traversal.
    assert.equal(
      resolveWorkingDir("/workspace/..cache"),
      "/home/agent/workspace/..cache"
    );
    assert.equal(
      resolveWorkingDir("/workspace/..config"),
      "/home/agent/workspace/..config"
    );
  });

  it("resolveWorkingDir rejects a non-absolute path and real parent traversal", () => {
    assert.throws(
      () => resolveWorkingDir("../../etc"),
      (err: unknown) =>
        err instanceof SpecValidationError &&
        /must be an absolute POSIX path/.test(err.message)
    );
    assert.throws(
      () => resolveWorkingDir("/workspace/../etc"),
      (err: unknown) =>
        err instanceof SpecValidationError &&
        /escapes workspace root/.test(err.message)
    );
  });

  it("resolveWorkingDir does not double-prefix a cwd already under workspaceRoot", () => {
    // A cwd that already targets the (custom) workspace root is normalized in
    // place rather than joined again.
    assert.equal(
      resolveWorkingDir("/workspace/project/src", "/workspace/project"),
      "/workspace/project/src"
    );
    assert.equal(
      resolveWorkingDir("/workspace/project", "/workspace/project"),
      "/workspace/project"
    );
    // Genuine traversal out of that custom root is still rejected.
    assert.throws(
      () => resolveWorkingDir("/workspace/project/../etc", "/workspace/project"),
      (err: unknown) => err instanceof SpecValidationError
    );
  });

  it("exec rejects a relative cwd with SpecValidationError", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "cwd-relative",
      network: { default: "deny", allow: [] },
    });
    await assert.rejects(
      () => client.exec(id, ["echo", "x"], { cwd: "../../etc" }),
      (err: unknown) => err instanceof SpecValidationError
    );
  });

  it("exec forwards argv unmodified (no workspace remapping)", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "argv-passthrough",
      network: { default: "deny", allow: [] },
    });
    // argv is passed through verbatim: legacy `/workspace/...` prefixes are NOT
    // rewritten (the prompt instructs the agent to use relative paths instead).
    await client.exec(id, ["grep", "-F", "/workspace/", "README.md"]);
    const sandbox = sdk.sandboxes.get(id)!;
    const last = sandbox.runs[sandbox.runs.length - 1];
    assert.deepEqual(last.argv, ["grep", "-F", "/workspace/", "README.md"]);
  });
});

describe("DockerSandboxesSdkClient: inline imageRef resource defaults", () => {
  it("fills default cpus/memoryMib for an inline imageRef when resources are omitted", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    await client.createSandbox({
      idempotencyKey: "img-default",
      image: "node:22-bookworm",
      network: { default: "deny", allow: [] },
    });
    assert.equal(sdk.created.length, 1);
    assert.equal(sdk.launched.length, 0);
    const created = sdk.created[0] as {
      imageRef?: string;
      resources?: unknown;
    };
    assert.equal(created.imageRef, "node:22-bookworm");
    assert.deepEqual(created.resources, { cpus: 2, memoryMib: 2048 });
  });

  it("preserves explicit resources for an inline imageRef", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    await client.createSandbox({
      idempotencyKey: "img-explicit",
      image: "node:22-bookworm",
      resources: { cpus: 4, memoryMiB: 4096 },
      network: { default: "deny", allow: [] },
    });
    const created = sdk.created[0] as { resources?: unknown };
    assert.deepEqual(created.resources, { cpus: 4, memoryMib: 4096 });
  });
});

describe("DockerSandboxesSdkClient: inline imageRef workspace root probing", () => {
  it("adopts a probed WORKSPACE_DIR and uses it across every operation", async () => {
    const sdk = new MockSandboxesSdk();
    // The custom image reports its writable root via the startup probe.
    sdk.workspaceDirProbe = "/app";
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "probe-root",
      image: "example.com/custom/agent:1",
      network: { default: "deny", allow: [] },
    });
    const sandbox = sdk.sandboxes.get(id)!;
    const cache = (client as unknown as {
      workspaceRootById: Map<string, string>;
    }).workspaceRootById;

    // The probe ran and the reported root was adopted verbatim.
    assert.ok(
      sandbox.runs.some(
        (r) =>
          r.argv[0] === "/bin/sh" &&
          typeof r.argv[2] === "string" &&
          r.argv[2].includes("WORKSPACE_DIR")
      )
    );
    assert.equal(cache.get(id), "/app");
    // The adopted root is created.
    assert.ok(
      sandbox.runs.some((r) => r.argv[0] === "mkdir" && r.argv.includes("/app"))
    );

    // writeFile resolves under /app.
    await client.writeFile(id, "notes.txt", "hello");
    assert.ok(sandbox.storedPaths().includes("/app/notes.txt"));

    // readFile reads back from /app.
    const bytes = await client.readFile(id, "notes.txt");
    assert.equal(Buffer.from(bytes as Uint8Array).toString(), "hello");

    // exec uses /app as the working dir and leaves argv untouched.
    await client.exec(id, ["node", "/workspace/scripts/check.js"]);
    const execRun = sandbox.runs[sandbox.runs.length - 1];
    assert.equal(execRun.options?.workingDir, "/app");
    assert.deepEqual(execRun.argv, ["node", "/workspace/scripts/check.js"]);

    // listFiles lists paths relative to /app.
    const listed = await client.listFiles(id);
    assert.ok(listed.some((f) => f.path === "notes.txt"));

    // removeFile targets /app (the mock has no filesystem remove(), so the `rm`
    // fallback runs — the recorded argv is the observable proof).
    await client.removeFile(id, "notes.txt");
    const rmRun = sandbox.runs.find((r) => r.argv[0] === "rm");
    assert.deepEqual(rmRun?.argv, ["rm", "-f", "/app/notes.txt"]);
    assert.equal(rmRun?.options?.workingDir, "/app");

    // destroySandbox clears the cached root.
    await client.destroySandbox(id);
    assert.equal(cache.has(id), false);
  });

  it("keeps the default root when the probe reports a non-absolute value", async () => {
    const sdk = new MockSandboxesSdk();
    sdk.workspaceDirProbe = "not-absolute";
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "probe-bad",
      image: "example.com/custom/agent:2",
      network: { default: "deny", allow: [] },
    });
    const cache = (client as unknown as {
      workspaceRootById: Map<string, string>;
    }).workspaceRootById;
    assert.equal(cache.get(id), SANDBOX_WORKSPACE_ROOT);
  });

  it("probes strictly with ${WORKSPACE_DIR:-} and never falls back to $PWD", async () => {
    const sdk = new MockSandboxesSdk();
    // WORKSPACE_DIR is unset (empty stdout), so a `$PWD` fallback would have
    // adopted the login dir. The strict probe must instead keep the default.
    sdk.workspaceDirProbe = "";
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "probe-strict",
      image: "example.com/custom/agent:4",
      network: { default: "deny", allow: [] },
    });
    const sandbox = sdk.sandboxes.get(id)!;
    const probeRun = sandbox.runs.find(
      (r) =>
        r.argv[0] === "/bin/sh" &&
        r.argv[1] === "-c" &&
        typeof r.argv[2] === "string" &&
        r.argv[2].includes("WORKSPACE_DIR")
    );
    assert.ok(probeRun);
    assert.equal(probeRun!.argv[2], 'printf "%s" "${WORKSPACE_DIR:-}"');
    assert.ok(!probeRun!.argv[2].includes("$PWD"));
    const cache = (client as unknown as {
      workspaceRootById: Map<string, string>;
    }).workspaceRootById;
    assert.equal(cache.get(id), SANDBOX_WORKSPACE_ROOT);
  });

  it("re-attaches from a fresh client and re-probes WORKSPACE_DIR via the persisted label", async () => {
    const sdk = new MockSandboxesSdk();
    sdk.workspaceDirProbe = "/app";
    const creator = new DockerSandboxesSdkClient({ sdk });
    const { id } = await creator.createSandbox({
      idempotencyKey: "reattach",
      image: "example.com/custom/agent:3",
      network: { default: "deny", allow: [] },
    });
    const sandbox = sdk.sandboxes.get(id)!;
    // The marker label is persisted on the sandbox itself...
    assert.equal(sandbox.labels["gg.imageRef"], "1");
    assert.equal(
      (sdk.created[0].labels as Record<string, string>)["gg.imageRef"],
      "1"
    );

    const countProbes = (): number =>
      sandbox.runs.filter(
        (r) =>
          r.argv[0] === "/bin/sh" &&
          typeof r.argv[2] === "string" &&
          r.argv[2].includes("WORKSPACE_DIR")
      ).length;
    const probesBefore = countProbes();

    // ...so a brand-new client with an empty cache knows to re-probe.
    const fresh = new DockerSandboxesSdkClient({ sdk });
    const freshCache = (fresh as unknown as {
      workspaceRootById: Map<string, string>;
    }).workspaceRootById;
    assert.equal(freshCache.has(id), false);

    // writeFile triggers a lazy re-probe and resolves the custom root.
    await fresh.writeFile(id, "notes.txt", "hi");
    assert.ok(sandbox.storedPaths().includes("/app/notes.txt"));
    assert.equal(freshCache.get(id), "/app");

    // readFile reads back from /app.
    const bytes = await fresh.readFile(id, "notes.txt");
    assert.equal(Buffer.from(bytes as Uint8Array).toString(), "hi");

    // exec runs in /app.
    await fresh.exec(id, ["ls"]);
    const execRun = sandbox.runs[sandbox.runs.length - 1];
    assert.equal(execRun.options?.workingDir, "/app");

    // listFiles lists relative to /app.
    const listed = await fresh.listFiles(id);
    assert.ok(listed.some((f) => f.path === "notes.txt"));

    // Exactly one re-probe happened on the fresh client (then cached).
    assert.equal(countProbes(), probesBefore + 1);
  });
});

describe("DockerSandboxesSdkClient: reserved label stripping and transient probe retry", () => {
  const countWorkspaceProbes = (sandbox: MockSdkSandbox): number =>
    sandbox.runs.filter(
      (r) =>
        r.argv[0] === "/bin/sh" &&
        typeof r.argv[2] === "string" &&
        r.argv[2].includes("WORKSPACE_DIR")
    ).length;

  it("strips a spoofed gg.imageRef label from a kit sandbox and never probes it", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "spoof-kit",
      // A caller tries to spoof the reserved marker to force a probe on a kit
      // sandbox that has no custom image root at all.
      labels: { "gg.imageRef": "1", team: "alpha" },
      network: { default: "deny", allow: [] },
    });
    const sandbox = sdk.sandboxes.get(id)!;
    // The reserved marker is stripped from the sandbox's persisted labels...
    assert.equal(sandbox.labels["gg.imageRef"], undefined);
    // ...and from the create input labels (the unrelated label survives).
    const sentLabels = (
      sdk.launched[0].input as { labels?: Record<string, string> }
    ).labels;
    assert.equal(sentLabels?.["gg.imageRef"], undefined);
    assert.equal(sentLabels?.team, "alpha");

    // A fresh client re-attaching must NOT probe WORKSPACE_DIR: the stripped
    // label means the sandbox keeps the default workspace root.
    const fresh = new DockerSandboxesSdkClient({ sdk });
    await fresh.writeFile(id, "notes.txt", "hi");
    assert.equal(countWorkspaceProbes(sandbox), 0);
    assert.ok(
      sandbox.storedPaths().includes(`${SANDBOX_WORKSPACE_ROOT}/notes.txt`)
    );
  });

  it("strips a spoofed gg.imageRef label from a managed-image sandbox and never probes it", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "spoof-managed",
      image: "images/custom-1",
      imageSource: "managed",
      labels: { "gg.imageRef": "1" },
      network: { default: "deny", allow: [] },
    });
    const sandbox = sdk.sandboxes.get(id)!;
    assert.equal(sandbox.labels["gg.imageRef"], undefined);
    const created = sdk.created[0] as { labels?: Record<string, string> };
    assert.equal(created.labels?.["gg.imageRef"], undefined);

    const fresh = new DockerSandboxesSdkClient({ sdk });
    await fresh.exec(id, ["echo", "hi"]);
    assert.equal(countWorkspaceProbes(sandbox), 0);
  });


  it("does not cache a transient (thrown) re-attach probe failure and retries cleanly", async () => {
    const sdk = new MockSandboxesSdk();
    sdk.workspaceDirProbe = "/app";
    const creator = new DockerSandboxesSdkClient({ sdk });
    const { id } = await creator.createSandbox({
      idempotencyKey: "retry-probe-throw",
      image: "example.com/custom/agent:9",
      network: { default: "deny", allow: [] },
    });
    const sandbox = sdk.sandboxes.get(id)!;
    assert.equal(sandbox.labels["gg.imageRef"], "1");

    const fresh = new DockerSandboxesSdkClient({ sdk });
    const freshCache = (
      fresh as unknown as { workspaceRootById: Map<string, string> }
    ).workspaceRootById;
    assert.equal(freshCache.has(id), false);

    // Script the next probes to reject transiently (a flaky transport); each
    // of the three operations below triggers its own failing probe.
    sandbox.workspaceDirProbeThrows = true;
    sandbox.workspaceDirProbeFailures = 3;

    await assert.rejects(() => fresh.readFile(id, "notes.txt"));
    // The failure must not have poisoned the cache with a fallback root...
    assert.equal(freshCache.has(id), false);
    await assert.rejects(() => fresh.writeFile(id, "notes.txt", "x"));
    assert.equal(freshCache.has(id), false);
    await assert.rejects(() => fresh.exec(id, ["ls"]));
    assert.equal(freshCache.has(id), false);

    // The transient error clears; the very next call re-probes and caches /app.
    sandbox.workspaceDirProbeThrows = false;
    sandbox.workspaceDirProbeFailures = 0;
    const probesBefore = countWorkspaceProbes(sandbox);
    await fresh.writeFile(id, "notes.txt", "hello");
    assert.equal(countWorkspaceProbes(sandbox), probesBefore + 1);
    assert.equal(freshCache.get(id), "/app");
    assert.ok(sandbox.storedPaths().includes("/app/notes.txt"));

    const bytes = await fresh.readFile(id, "notes.txt");
    assert.equal(Buffer.from(bytes as Uint8Array).toString(), "hello");
    // The root is now cached, so no further probes run for readFile.
    assert.equal(countWorkspaceProbes(sandbox), probesBefore + 1);
  });

  it("does not cache a transient (non-zero exit) re-attach probe failure and retries cleanly", async () => {
    const sdk = new MockSandboxesSdk();
    sdk.workspaceDirProbe = "/app";
    const creator = new DockerSandboxesSdkClient({ sdk });
    const { id } = await creator.createSandbox({
      idempotencyKey: "retry-probe-exit",
      image: "example.com/custom/agent:10",
      network: { default: "deny", allow: [] },
    });
    const sandbox = sdk.sandboxes.get(id)!;

    const fresh = new DockerSandboxesSdkClient({ sdk });
    const freshCache = (
      fresh as unknown as { workspaceRootById: Map<string, string> }
    ).workspaceRootById;

    // Script the next probe to fail with a non-zero exit code.
    sandbox.workspaceDirProbeThrows = false;
    sandbox.workspaceDirProbeFailures = 1;

    await assert.rejects(() => fresh.exec(id, ["ls"]));
    assert.equal(freshCache.has(id), false);

    // The transient error clears; the next call re-probes and reads /app.
    sandbox.workspaceDirProbeFailures = 0;
    const probesBefore = countWorkspaceProbes(sandbox);
    await fresh.writeFile(id, "notes.txt", "hello");
    assert.equal(freshCache.get(id), "/app");
    assert.equal(countWorkspaceProbes(sandbox), probesBefore + 1);
    const bytes = await fresh.readFile(id, "notes.txt");
    assert.equal(Buffer.from(bytes as Uint8Array).toString(), "hello");
  });
});


describe("cloud sandbox image digest-pinning validation", () => {
  const PINNED = PINNED_IMAGE;

  const resolveOrchestrator = (
    options: { boxImage?: string },
    backend: unknown
  ): string => {
    const fn = (
      RunOrchestrator.prototype as unknown as {
        resolveBoxImage: (b: unknown) => string;
      }
    ).resolveBoxImage;
    return fn.call({ options }, backend);
  };

  const resolveDispatcher = (
    options: { boxImage?: string },
    backend: unknown
  ): string => {
    const fn = (
      TaskDispatcher.prototype as unknown as {
        resolveBoxImage: () => string;
      }
    ).resolveBoxImage;
    return fn.call({ host: { backend }, options });
  };

  const cloud = { kind: "docker-cloud-sandbox" };

  it("returns '' for the default shell kit and rejects an unpinned explicit image", () => {
    const prev = process.env.DOCKER_SANDBOX_IMAGE;
    delete process.env.DOCKER_SANDBOX_IMAGE;
    try {
      // No explicit image -> "" so the default `shell` kit launches.
      assert.equal(resolveOrchestrator({}, cloud), "");
      assert.equal(resolveDispatcher({}, cloud), "");

      // An unpinned tag is refused outright.
      const unpinnedPattern = /must be digest-pinned/;
      assert.throws(
        () => resolveOrchestrator({ boxImage: "node:22-bookworm" }, cloud),
        unpinnedPattern
      );
      assert.throws(
        () => resolveDispatcher({ boxImage: "node:22-bookworm" }, cloud),
        unpinnedPattern
      );

      // A digest-pinned reference passes through unchanged.
      assert.equal(resolveOrchestrator({ boxImage: PINNED }, cloud), PINNED);
      assert.equal(resolveDispatcher({ boxImage: PINNED }, cloud), PINNED);
    } finally {
      if (prev === undefined) delete process.env.DOCKER_SANDBOX_IMAGE;
      else process.env.DOCKER_SANDBOX_IMAGE = prev;
    }
  });

  it("validates DOCKER_SANDBOX_IMAGE the same way as options.boxImage", () => {
    const prev = process.env.DOCKER_SANDBOX_IMAGE;
    try {
      process.env.DOCKER_SANDBOX_IMAGE = "node:22-bookworm";
      assert.throws(
        () => resolveOrchestrator({}, cloud),
        /must be digest-pinned/
      );
      assert.throws(() => resolveDispatcher({}, cloud), /must be digest-pinned/);

      process.env.DOCKER_SANDBOX_IMAGE = PINNED;
      assert.equal(resolveOrchestrator({}, cloud), PINNED);
      assert.equal(resolveDispatcher({}, cloud), PINNED);
    } finally {
      if (prev === undefined) delete process.env.DOCKER_SANDBOX_IMAGE;
      else process.env.DOCKER_SANDBOX_IMAGE = prev;
    }
  });

  it("leaves non-cloud backends unchanged", () => {
    // A non-cloud backend keeps an unpinned tag verbatim and never throws.
    assert.equal(
      resolveOrchestrator({ boxImage: "node:22-bookworm" }, { kind: "local" }),
      "node:22-bookworm"
    );
    assert.equal(
      resolveDispatcher({ boxImage: "node:22-bookworm" }, { kind: "local" }),
      "node:22-bookworm"
    );
  });
});
describe("cloud sandbox server-managed image ids (images/tmpl_<id>)", () => {
  const PTN = PINNED_IMAGE;
  const resolveOrchestrator = (
    options: { boxImage?: string },
    backend: unknown
  ): string => {
    const fn = (
      RunOrchestrator.prototype as unknown as {
        resolveBoxImage: (b: unknown) => string;
      }
    ).resolveBoxImage;
    return fn.call({ options }, backend);
  };
  const cloud = { kind: "docker-cloud-sandbox" };

  it("accepts a server-managed image id but still rejects mutable tags", () => {
    const prev = process.env.DOCKER_SANDBOX_IMAGE;
    delete process.env.DOCKER_SANDBOX_IMAGE;
    try {
      assert.equal(
        resolveOrchestrator({ boxImage: "images/tmpl_abc123" }, cloud),
        "images/tmpl_abc123"
      );
      // A mutable tag and an OCI-shaped `images/foo` reference are still refused.
      assert.throws(
        () => resolveOrchestrator({ boxImage: "node:22-bookworm" }, cloud),
        /must be digest-pinned/
      );
      assert.throws(
        () => resolveOrchestrator({ boxImage: "images/foo" }, cloud),
        /must be digest-pinned/
      );
      // A digest-pinned reference still passes through unchanged.
      assert.equal(resolveOrchestrator({ boxImage: PTN }, cloud), PTN);
    } finally {
      if (prev === undefined) delete process.env.DOCKER_SANDBOX_IMAGE;
      else process.env.DOCKER_SANDBOX_IMAGE = prev;
    }
  });

  it("validates a server-managed image id from DOCKER_SANDBOX_IMAGE too", () => {
    const prev = process.env.DOCKER_SANDBOX_IMAGE;
    try {
      process.env.DOCKER_SANDBOX_IMAGE = "images/tmpl_deadbeef12";
      assert.equal(resolveOrchestrator({}, cloud), "images/tmpl_deadbeef12");
      process.env.DOCKER_SANDBOX_IMAGE = "images/foo";
      assert.throws(() => resolveOrchestrator({}, cloud), /must be digest-pinned/);
    } finally {
      if (prev === undefined) delete process.env.DOCKER_SANDBOX_IMAGE;
      else process.env.DOCKER_SANDBOX_IMAGE = prev;
    }
  });

  it("forwards imageSource: 'managed' from provision for a server-managed image id", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    await backend.create({ idempotencyKey: "managed-1", image: "images/tmpl_abc123" });
    const sent = client.created[0] as SandboxSpec & { imageSource?: string };
    assert.equal(sent.image, "images/tmpl_abc123");
    assert.equal(sent.imageSource, "managed");

    // A non-template `images/...` reference keeps the default registry
    // interpretation so the existing OCI `images/foo` behaviour is preserved.
    const client2 = new FakeCloudClient();
    const backend2 = makeBackend(client2, allProbesPass());
    await backend2.create({ idempotencyKey: "managed-2", image: "images/foo" });
    const sent2 = client2.created[0] as SandboxSpec & { imageSource?: string };
    assert.equal(sent2.image, "images/foo");
    assert.equal(sent2.imageSource, undefined);

    // An explicit caller `imageSource` is always honoured, never overridden.
    const client3 = new FakeCloudClient();
    const backend3 = makeBackend(client3, allProbesPass());
    const spec3: SandboxSpec & { imageSource: "managed" } = {
      idempotencyKey: "managed-3",
      image: "images/custom-1",
      imageSource: "managed",
    };
    await backend3.create(spec3);
    const sent3 = client3.created[0] as SandboxSpec & { imageSource?: string };
    assert.equal(sent3.imageSource, "managed");
  });
});



describe("backend-factory: env-driven docker-cloud-sandbox selection", () => {
  it("uses DOCKER_USERNAME/DOCKER_PAT when no client is injected", () => {
    const prevUser = process.env.DOCKER_USERNAME;
    const prevPat = process.env.DOCKER_PAT;
    process.env.DOCKER_USERNAME = "u";
    process.env.DOCKER_PAT = "unit-test-pat";
    try {
      const backend = selectExecutionBackend("docker-cloud-sandbox", {});
      assert.ok(backend instanceof DockerCloudSandboxBackend);
      assert.equal(backend.kind, "docker-cloud-sandbox");
    } finally {
      if (prevUser === undefined) delete process.env.DOCKER_USERNAME;
      else process.env.DOCKER_USERNAME = prevUser;
      if (prevPat === undefined) delete process.env.DOCKER_PAT;
      else process.env.DOCKER_PAT = prevPat;
    }
  });
});

describe("DockerCloudSandboxBackend: automatic host worktree sync", () => {
  it("mirrors an existing host directory on create and before run", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-host-sync-"));
    try {
      fs.mkdirSync(path.join(hostDir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(hostDir, "src", "a.ts"),
        "export const a = 1;"
      );
      fs.mkdirSync(path.join(hostDir, "node_modules", "pkg"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(hostDir, "node_modules", "pkg", "index.js"),
        "excluded"
      );

      const client = new FakeCloudClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "host-sync",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });

      const stored = client.files.get(box.id)!;
      assert.ok(stored.has("src/a.ts"));
      assert.equal(
        Buffer.from(stored.get("src/a.ts") as string).toString(),
        "export const a = 1;"
      );
      assert.ok(!stored.has("node_modules/pkg/index.js"));

      // A host edit after create is mirrored before the next run.
      fs.writeFileSync(
        path.join(hostDir, "src", "b.ts"),
        "export const b = 2;"
      );
      await box.run({ argv: ["true"] });
      assert.ok(client.files.get(box.id)!.has("src/b.ts"));
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });

  it("ignores a non-existent synthetic hostPath without error", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const box = await backend.create({
      idempotencyKey: "host-missing",
      image: PINNED_IMAGE,
      workspace: {
        mode: "bind",
        hostPath: "/host/worktree",
        mountAt: "/workspace",
      },
    });
    assert.ok(box);
    assert.equal(client.files.get(box.id)!.size, 0);
    await box.run({ argv: ["true"] });
    assert.equal(client.files.get(box.id)!.size, 0);
  });
});

describe("FsHostWorktree: secret filtering and nested build preservation", () => {
  it("excludes secret files while keeping nested source build dirs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-host-filter-"));
    try {
      fs.mkdirSync(path.join(dir, "certs"), { recursive: true });
      fs.mkdirSync(path.join(dir, ".ssh"), { recursive: true });
      fs.mkdirSync(path.join(dir, "src", "build"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".env"), "A=1");
      fs.writeFileSync(path.join(dir, ".env.local"), "B=2");
      fs.writeFileSync(path.join(dir, ".npmrc"), "//registry");
      fs.writeFileSync(path.join(dir, "certs", "server.pem"), "KEY");
      fs.writeFileSync(path.join(dir, ".ssh", "id_rsa"), "PRIVATE");
      fs.writeFileSync(path.join(dir, "src", "build", "helper.ts"), "export {};");
      fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const x = 1;");

      const worktree = new FsHostWorktree(dir);
      const entries = await worktree.listFiles();
      const paths = entries.map((f) => f.path).sort();

      assert.ok(!paths.includes(".env"));
      assert.ok(!paths.includes(".env.local"));
      assert.ok(!paths.includes(".npmrc"));
      assert.ok(!paths.includes("certs/server.pem"));
      assert.ok(!paths.includes(".ssh/id_rsa"));
      assert.ok(paths.includes("src/build/helper.ts"));
      assert.ok(paths.includes("src/app.ts"));

      // Walked entries carry size and mtime metadata for incremental sync.
      const entry = entries.find((f) => f.path === "src/app.ts");
      assert.equal(typeof entry?.size, "number");
      assert.equal(typeof entry?.mtimeMs, "number");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("DockerCloudSandboxBackend: incremental, serialized, fail-loud host sync", () => {
  it("uploads once, then skips unchanged files and removes deleted host files", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-incr-"));
    try {
      fs.mkdirSync(path.join(hostDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(hostDir, "src", "a.ts"), "export const a = 1;");

      const client = new FakeCloudClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "incr",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });
      assert.deepEqual(client.writtenPaths, ["src/a.ts"]);

      // A run with no host change re-uploads nothing.
      await box.run({ argv: ["true"] });
      assert.deepEqual(client.writtenPaths, ["src/a.ts"]);

      // A host deletion removes the stale sandbox copy; a new file uploads.
      fs.rmSync(path.join(hostDir, "src", "a.ts"));
      fs.writeFileSync(path.join(hostDir, "src", "b.ts"), "export const b = 2;");
      await box.run({ argv: ["true"] });
      assert.ok(client.writtenPaths.includes("src/b.ts"));
      assert.ok(
        client.removedFiles.some((r) => r.id === box.id && r.path === "src/a.ts")
      );
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});

describe("DockerCloudSandboxBackend: serialized host sync", () => {
  it("serializes concurrent syncs for a single sandbox", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-serial-"));
    try {
      fs.mkdirSync(path.join(hostDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(hostDir, "src", "a.ts"), "export const a = 1;");

      class SerialClient extends FakeCloudClient {
        blockWrites = false;
        inFlight = 0;
        maxInFlight = 0;
        private release!: () => void;
        private gate: Promise<void> = Promise.resolve();

        arm(): void {
          this.gate = new Promise<void>((resolve) => {
            this.release = resolve;
          });
          this.blockWrites = true;
        }

        open(): void {
          this.blockWrites = false;
          this.release();
        }

        override async writeFile(
          id: string,
          p: string,
          data: Uint8Array | string
        ): Promise<void> {
          if (this.blockWrites) {
            this.inFlight += 1;
            this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
            await this.gate;
            this.inFlight -= 1;
          }
          return super.writeFile(id, p, data);
        }
      }

      const client = new SerialClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "serial",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });

      // A new host file forces the first sync to upload.
      fs.writeFileSync(path.join(hostDir, "src", "c.ts"), "export const c = 3;");
      client.arm();

      const first = box.run({ argv: ["true"] });
      let spins = 0;
      while (client.inFlight === 0 && spins < 500) {
        await new Promise((r) => setTimeout(r, 1));
        spins += 1;
      }
      assert.ok(client.inFlight >= 1, "first sync should be uploading");

      const second = box.run({ argv: ["true"] });
      // A non-serialized implementation would overlap its upload here.
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(client.maxInFlight, 1);

      client.open();
      await Promise.all([first, second]);
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});

describe("DockerCloudSandboxBackend: fail-loud host sync", () => {
  it("rejects the run when syncIn rejects a disallowed upload", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-reject-"));
    try {
      class RejectingClient extends FakeCloudClient {
        override async writeFile(_id: string, p: string): Promise<void> {
          throw new SandboxSyncValidationError("Symbolic links are forbidden", p);
        }
      }
      const client = new RejectingClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "reject-1",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });
      fs.mkdirSync(path.join(hostDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(hostDir, "src", "a.ts"), "export const a = 1;");
      await assert.rejects(
        () => box.run({ argv: ["true"] }),
        /Host worktree sync rejected 1 path\(s\): src\/a\.ts: Symbolic links are forbidden/
      );
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });

  it("propagates a transport failure from syncIn", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-boom-"));
    try {
      class BoomClient extends FakeCloudClient {
        override async writeFile(): Promise<void> {
          throw new Error("transport boom");
        }
      }
      const client = new BoomClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "boom-1",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });
      fs.mkdirSync(path.join(hostDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(hostDir, "src", "a.ts"), "export const a = 1;");
      await assert.rejects(() => box.run({ argv: ["true"] }), /transport boom/);
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});

describe("DockerSandboxesSdkClient: per-port allowlist rejection", () => {
  it("rejects an allow entry that specifies non-empty ports", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    await assert.rejects(
      () =>
        client.createSandbox({
          idempotencyKey: "ports-1",
          network: {
            default: "deny",
            allow: [{ host: "registry.npmjs.org", ports: [443] }],
          } as unknown as SandboxSpec["network"],
        }),
      (err: unknown) =>
        err instanceof SpecValidationError && /ports/.test(err.message)
    );
    assert.equal(sdk.launched.length, 0);
    assert.equal(sdk.created.length, 0);

    // Entries without ports still extract the host cleanly.
    await client.createSandbox({
      idempotencyKey: "ports-2",
      network: {
        default: "deny",
        allow: [{ host: "registry.npmjs.org" }],
      },
    });
    const network = (sdk.launched[0].input as { network?: unknown }).network;
    assert.deepEqual(network, {
      policies: [{ mode: "denyAll", allowNetworks: ["registry.npmjs.org"] }],
    });
  });

  it("rejects an allow entry whose ports array is empty", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    // `ports: []` allows ZERO ports locally, so it must never be widened to all
    // ports on Docker Cloud; it is rejected just like a non-empty ports array.
    await assert.rejects(
      () =>
        client.createSandbox({
          idempotencyKey: "ports-3",
          network: {
            default: "deny",
            allow: [{ host: "pypi.org", ports: [] }],
          } as unknown as SandboxSpec["network"],
        }),
      (err: unknown) =>
        err instanceof SpecValidationError && /ports/.test(err.message)
    );
    assert.equal(sdk.launched.length, 0);
    assert.equal(sdk.created.length, 0);
  });

  it("rejects an allow entry with an explicit ports: null", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    // Any explicit `ports` field, including `null`, is refused: only an omitted
    // (`undefined`) field can be safely widened to host-level egress.
    await assert.rejects(
      () =>
        client.createSandbox({
          idempotencyKey: "ports-4",
          network: {
            default: "deny",
            allow: [{ host: "crates.io", ports: null }],
          } as unknown as SandboxSpec["network"],
        }),
      (err: unknown) =>
        err instanceof SpecValidationError && /ports/.test(err.message)
    );
    assert.equal(sdk.launched.length, 0);
    assert.equal(sdk.created.length, 0);
  });
});

describe("DockerSandboxesSdkClient: non-root user cache lifecycle", () => {
  it("forwards a cached non-root user on the removeFile fallback and clears it on destroy", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "rm-user",
      network: { default: "deny", allow: [] },
      user: { uid: 1000 },
    });

    const internal = client as unknown as {
      nonRootUserById: Map<string, string>;
      labelsById: Map<string, Record<string, string>>;
    };
    assert.equal(internal.nonRootUserById.get(id), "1000");

    // The mock sandbox has no filesystem remove(); the fallback must forward the
    // cached non-root user to `rm`.
    await client.removeFile(id, "src/gone.ts");
    const sandbox = sdk.sandboxes.get(id)!;
    const rm = sandbox.runs.find((r) => r.argv[0] === "rm");
    assert.ok(rm);
    assert.equal(rm!.options?.workingDir, SANDBOX_WORKSPACE_ROOT);
    assert.equal(rm!.options?.user, "1000");

    await client.destroySandbox(id);
    assert.equal(internal.nonRootUserById.has(id), false);
    assert.equal(internal.labelsById.has(id), false);
  });

  it("retains the cached non-root user when a remote delete fails with a non-404 error", async () => {
    class FailingDeleteSdk extends MockSandboxesSdk {
      override async deleteSandbox(_input: { name: string }): Promise<void> {
        const err = new Error("delete failed: internal error");
        (err as { httpStatus?: number }).httpStatus = 500;
        throw err;
      }
    }
    const sdk = new FailingDeleteSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "rm-user-500",
      network: { default: "deny", allow: [] },
      user: { uid: 1000 },
    });
    const internal = client as unknown as {
      nonRootUserById: Map<string, string>;
      labelsById: Map<string, Record<string, string>>;
    };
    assert.equal(internal.nonRootUserById.get(id), "1000");

    await assert.rejects(() => client.destroySandbox(id), /delete failed/);
    // The sandbox may still be alive, so its cached non-root user and labels
    // must be preserved for subsequent commands.
    assert.equal(internal.nonRootUserById.get(id), "1000");
    assert.equal(internal.labelsById.has(id), true);
  });

  it("clears both caches on a 404 from an already-removed sandbox", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "rm-user-404",
      network: { default: "deny", allow: [] },
      user: { uid: 1000 },
    });
    const internal = client as unknown as {
      nonRootUserById: Map<string, string>;
      labelsById: Map<string, Record<string, string>>;
    };
    assert.equal(internal.nonRootUserById.get(id), "1000");
    assert.equal(internal.labelsById.has(id), true);

    // Remove the sandbox directly on the mock SDK so the next delete reports a
    // genuine 404, independently exercising the already-deleted branch.
    sdk.sandboxes.delete(id);
    await client.destroySandbox(id);

    assert.equal(internal.nonRootUserById.has(id), false);
    assert.equal(internal.labelsById.has(id), false);
  });

  it("re-throws a 500 whose message mentions 'not found' without clearing caches", async () => {
    class NotFoundMessage500Sdk extends MockSandboxesSdk {
      override async deleteSandbox(_input: { name: string }): Promise<void> {
        const err = new Error("upstream said not found while deleting");
        (err as { httpStatus?: number }).httpStatus = 500;
        throw err;
      }
    }
    const sdk = new NotFoundMessage500Sdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "rm-user-500-nf",
      network: { default: "deny", allow: [] },
      user: { uid: 1000 },
    });
    const internal = client as unknown as {
      nonRootUserById: Map<string, string>;
      labelsById: Map<string, Record<string, string>>;
    };
    assert.equal(internal.nonRootUserById.get(id), "1000");

    await assert.rejects(() => client.destroySandbox(id), /not found/);
    // An explicit 500 is authoritative: a "not found" message must not make it
    // look like a 404, so the sandbox may still be alive and its caches stay.
    assert.equal(internal.nonRootUserById.get(id), "1000");
    assert.equal(internal.labelsById.has(id), true);
  });

  it("throws when the removeFile fallback reports a non-zero exit code", async () => {
    const fakeSandbox: SdkSandbox = {
      name: "box-rm",
      core: { labels: {} },
      files: {
        read: async () => new Uint8Array(),
        write: async () => undefined,
        all: async () => [],
      },
      run: async (argv) => {
        if (argv[0] === "rm") {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "rm: cannot remove: Permission denied\n",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const sdk: SandboxesSdk = {
      create: async () => fakeSandbox,
      get: async () => fakeSandbox,
      list: async () => ({ items: [] }),
      deleteSandbox: async () => undefined,
      kits: { launchAndWait: async () => fakeSandbox },
    };
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "rm-fail",
      network: { default: "deny", allow: [] },
      user: { uid: 1000 },
    });
    // A non-zero `rm` exit code must reject rather than look like a successful
    // removal (e.g. EACCES on a locked file).
    await assert.rejects(
      () => client.removeFile(id, "src/locked.ts"),
      /Permission denied/
    );
  });

  it("still throws when the rm fallback exits non-zero and stderr mentions 'not found'", async () => {
    const fakeSandbox: SdkSandbox = {
      name: "box-rm-nf",
      core: { labels: {} },
      files: {
        read: async () => new Uint8Array(),
        write: async () => undefined,
        all: async () => [],
      },
      run: async (argv) => {
        if (argv[0] === "rm") {
          return {
            exitCode: 1,
            stdout: "",
            // The stderr text names a path containing "not found"; a naive
            // not-found heuristic could swallow this and report success.
            stderr: "rm: cannot remove '/workspace/not found.txt': Operation not permitted\n",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const sdk: SandboxesSdk = {
      create: async () => fakeSandbox,
      get: async () => fakeSandbox,
      list: async () => ({ items: [] }),
      deleteSandbox: async () => undefined,
      kits: { launchAndWait: async () => fakeSandbox },
    };
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "rm-fail-nf",
      network: { default: "deny", allow: [] },
    });
    await assert.rejects(
      () => client.removeFile(id, "nested/not found.txt"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal((err as Error & { code?: string }).code, "REMOVE_FILE_FAILED");
        return /Operation not permitted|not found/.test((err as Error).message);
      }
    );
  });
});

describe("FsHostWorktree: narrowed secret/credential denylist", () => {
  it("blocks credential/key files while allowing source files under secret-like names", () => {
    // Broad word-segment matching must still catch real secret/credential/keys.
    for (const name of [
      "secrets.env",
      "aws-credentials.json",
      "github-credentials.json",
      "id_rsa.bak",
      "private_key.txt",
      "id_rsa",
      "credentials.json",
      ".env",
      ".env.production",
      "server.pem",
      "client.key",
    ]) {
      assert.equal(isSensitiveSyncEntry(name), true, `${name} must be blocked`);
    }

    // Legitimate source/doc files and source directories are spared.
    for (const name of [
      "credentials.ts",
      "secrets.py",
      "private-key.ts",
      "secrets.md",
    ]) {
      assert.equal(isSensitiveSyncEntry(name), false, `${name} must be allowed`);
    }
    // A bare `secrets`/`credentials` *directory* is traversable source.
    assert.equal(isSensitiveSyncEntry("secrets", true), false);
    assert.equal(isSensitiveSyncEntry("credentials", true), false);
    // Exact sensitive directory names stay blocked even as directories.
    assert.equal(isSensitiveSyncEntry(".ssh", true), true);
    // Credential/key-named directories other than secrets/credentials stay
    // blocked so nested key material can never leak.
    assert.equal(isSensitiveSyncEntry("id_rsa", true), true);
    assert.equal(isSensitiveSyncEntry("private-key", true), true);
  });

  it("keeps source files under secret-like names while excluding real secrets", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-narrow-secrets-"));
    try {
      fs.mkdirSync(path.join(dir, "src", "secrets"), { recursive: true });
      fs.mkdirSync(path.join(dir, "certs"), { recursive: true });
      fs.mkdirSync(path.join(dir, ".ssh"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "src", "secrets", "helper.ts"),
        "export {};"
      );
      fs.writeFileSync(path.join(dir, "credentials.ts"), "export {};");
      fs.writeFileSync(path.join(dir, "private-key.ts"), "export {};");
      fs.writeFileSync(path.join(dir, "secrets.py"), "x = 1");
      fs.writeFileSync(path.join(dir, "credentials.json"), "{}");
      fs.writeFileSync(path.join(dir, "secrets.env"), "TOKEN=abc");
      fs.writeFileSync(path.join(dir, "aws-credentials.json"), "{}");
      fs.writeFileSync(path.join(dir, "github-credentials.json"), "{}");
      fs.writeFileSync(path.join(dir, "id_rsa.bak"), "PRIVATE");
      fs.writeFileSync(path.join(dir, ".env.local"), "B=2");
      fs.writeFileSync(path.join(dir, "certs", "server.pem"), "KEY");
      fs.writeFileSync(path.join(dir, ".ssh", "id_rsa"), "PRIVATE");

      const worktree = new FsHostWorktree(dir);
      const paths = (await worktree.listFiles()).map((f) => f.path).sort();

      // Normal source files and folders are never skipped.
      assert.ok(paths.includes("src/secrets/helper.ts"));
      assert.ok(paths.includes("credentials.ts"));
      assert.ok(paths.includes("private-key.ts"));
      assert.ok(paths.includes("secrets.py"));
      // True secret/credential config and key files are still blocked.
      assert.ok(!paths.includes("credentials.json"));
      assert.ok(!paths.includes("secrets.env"));
      assert.ok(!paths.includes("aws-credentials.json"));
      assert.ok(!paths.includes("github-credentials.json"));
      assert.ok(!paths.includes("id_rsa.bak"));
      assert.ok(!paths.includes(".env.local"));
      assert.ok(!paths.includes("certs/server.pem"));
      assert.ok(!paths.includes(".ssh/id_rsa"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("DockerCloudSandboxBackend: create() initial sync failure cleanup", () => {
  it("destroys a newly provisioned sandbox and clears the idempotency cache when the initial sync fails", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-init-fail-"));
    try {
      fs.writeFileSync(path.join(hostDir, "a.ts"), "export const a = 1;");

      let failSync = true;
      class FlakySyncClient extends FakeCloudClient {
        override async writeFile(
          id: string,
          p: string,
          data: Uint8Array | string
        ): Promise<void> {
          if (failSync) throw new Error("sync boom");
          return super.writeFile(id, p, data);
        }

        override async destroySandbox(id: string): Promise<void> {
          await super.destroySandbox(id);
          // A real destroy removes the remote sandbox.
          this.files.delete(id);
          this.labelsById.delete(id);
        }
      }

      const client = new FlakySyncClient();
      const backend = makeBackend(client, allProbesPass());

      await assert.rejects(
        () =>
          backend.create({
            idempotencyKey: "init-fail",
            image: PINNED_IMAGE,
            workspace: {
              mode: "bind",
              hostPath: hostDir,
              mountAt: "/workspace",
            },
          }),
        /sync boom/
      );

      // The freshly provisioned sandbox was destroyed, not cached or leaked.
      assert.deepEqual(client.destroyed, ["box-1"]);
      assert.equal(await backend.get("box-1"), undefined);

      // The idempotency cache was cleared, so a retry provisions a fresh
      // sandbox.
      failSync = false;
      const box = await backend.create({
        idempotencyKey: "init-fail",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });
      assert.equal(client.created.length, 2);
      assert.notEqual(box.id, "box-1");
      assert.ok(client.files.get(box.id)?.has("a.ts"));
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });

  it("does not destroy a re-attached pre-existing sandbox when the initial sync fails", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-reattach-fail-"));
    try {
      fs.writeFileSync(path.join(hostDir, "a.ts"), "export const a = 1;");

      class BoomSyncClient extends FakeCloudClient {
        override async writeFile(): Promise<void> {
          throw new Error("sync boom");
        }
      }

      const client = new BoomSyncClient();
      // Pre-seed a remote sandbox already carrying this idempotency key.
      client.files.set("box-existing", new Map());
      client.labelsById.set("box-existing", {
        "git-graveyard.managed": "true",
        "git-graveyard.idempotency-key": "re-fail",
      });

      const backend = makeBackend(client, allProbesPass());
      await assert.rejects(
        () =>
          backend.create({
            idempotencyKey: "re-fail",
            image: PINNED_IMAGE,
            workspace: {
              mode: "bind",
              hostPath: hostDir,
              mountAt: "/workspace",
            },
          }),
        /sync boom/
      );

      // A re-attached pre-existing sandbox is never destroyed and no new
      // sandbox is provisioned.
      assert.equal(client.created.length, 0);
      assert.equal(client.destroyed.length, 0);
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});

describe("DockerCloudSandboxBackend: sync timeout keeps a serialized barrier", () => {
  it("keeps a subsequent sync serialized until the stalled step settles", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-timeout-"));
    try {
      class StallingClient extends FakeCloudClient {
        private stall = false;
        inFlight = 0;
        maxInFlight = 0;
        private release!: () => void;
        private gate: Promise<void> = Promise.resolve();

        arm(): void {
          this.gate = new Promise<void>((resolve) => {
            this.release = resolve;
          });
          this.stall = true;
        }

        open(): void {
          this.stall = false;
          this.release();
        }

        override async writeFile(
          id: string,
          p: string,
          data: Uint8Array | string
        ): Promise<void> {
          if (this.stall) {
            this.inFlight += 1;
            this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
            await this.gate;
            this.inFlight -= 1;
          }
          return super.writeFile(id, p, data);
        }
      }

      const client = new StallingClient();
      const backend = new DockerCloudSandboxBackend({
        client,
        probes: allProbesPass(),
        networkPolicy: buildRunNetworkPolicy("run-timeout"),
        // Use a tiny timeout so the test finishes in ~20ms rather than 60s.
        syncTimeoutMs: 20,
      });

      // Create with an empty host dir so the initial sync completes untouched.
      const box = await backend.create({
        idempotencyKey: "timeout",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });

      // A new host file forces the next sync to upload; stall it past the
      // timeout.
      fs.writeFileSync(path.join(hostDir, "a.ts"), "export const a = 1;");
      client.arm();
      assert.equal(client.execCalls.length, 0);
      const first = box.run({ argv: ["true"] });
      // Attach a handler immediately so the rejection is never unhandled.
      const firstOutcome = first.then(
        () => ({ ok: true as const, err: undefined }),
        (err: unknown) => ({ ok: false as const, err })
      );
      let spins = 0;
      while (client.inFlight === 0 && spins < 500) {
        await new Promise((r) => setTimeout(r, 1));
        spins += 1;
      }
      assert.ok(client.inFlight >= 1, "first sync should be uploading");

      // The sync-timeout timer is unref'd, so a ref'd wait keeps the event loop
      // alive long enough for the timeout to reject the caller.
      await new Promise((r) => setTimeout(r, 60));
      const outcome = await firstOutcome;
      assert.equal(outcome.ok, false);
      assert.match(String((outcome.err as Error).message), /timed out/);

      // A second run queued behind the still-stalled barrier must ALSO reject at
      // the timeout instead of blocking forever, without ever starting an
      // overlapping sync or reaching client.exec.
      const second = box.run({ argv: ["true"] });
      const secondOutcome = second.then(
        () => ({ ok: true as const, err: undefined }),
        (err: unknown) => ({ ok: false as const, err })
      );
      await new Promise((r) => setTimeout(r, 60));
      const secondRes = await secondOutcome;
      assert.equal(secondRes.ok, false);
      assert.match(String((secondRes.err as Error).message), /timed out/);
      assert.equal(client.maxInFlight, 1);
      assert.equal(client.execCalls.length, 0);

      // Once the stalled step is released the barrier clears, so a subsequent
      // run executes cleanly and reaches client.exec exactly once.
      client.open();
      await new Promise((r) => setTimeout(r, 20));
      await box.run({ argv: ["true"] });
      assert.equal(client.execCalls.length, 1);
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});


describe("DockerCloudSandboxBackend: content-hash and conflict-aware host sync", () => {
  it("re-uploads a file whose content changed even when size and mtime are preserved", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-hash-"));
    try {
      const filePath = path.join(hostDir, "a.ts");
      const mtime = new Date(1_700_000_000_000);
      // Same byte length on both writes, and the mtime is forced to the exact
      // same value, so only the content hash can reveal the change.
      fs.writeFileSync(filePath, "export const a = 1;");
      fs.utimesSync(filePath, mtime, mtime);

      const client = new FakeCloudClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "hash",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });
      const before = client.files.get(box.id)!.get("a.ts");
      assert.equal(
        Buffer.from(before as Uint8Array).toString(),
        "export const a = 1;"
      );

      fs.writeFileSync(filePath, "export const a = 2;");
      fs.utimesSync(filePath, mtime, mtime);
      assert.equal(fs.statSync(filePath).size, "export const a = 1;".length);

      await box.run({ argv: ["true"] });
      const after = client.files.get(box.id)!.get("a.ts");
      assert.equal(
        Buffer.from(after as Uint8Array).toString(),
        "export const a = 2;"
      );
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });

  it("removes a previously synced file before uploading nested files that replace it", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-filetodir-"));
    try {
      // `src` starts life as a plain file.
      fs.writeFileSync(path.join(hostDir, "src"), "legacy file");

      const events: string[] = [];
      class OrderedClient extends FakeCloudClient {
        override async removeFile(id: string, p: string): Promise<void> {
          events.push(`remove:${p}`);
          return super.removeFile(id, p);
        }
        override async writeFile(
          id: string,
          p: string,
          data: Uint8Array | string
        ): Promise<void> {
          events.push(`write:${p}`);
          return super.writeFile(id, p, data);
        }
      }

      const client = new OrderedClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "file-to-dir",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });
      assert.ok(client.writtenPaths.includes("src"));

      // Replace the `src` file with a `src/` directory holding a nested file.
      fs.rmSync(path.join(hostDir, "src"));
      fs.mkdirSync(path.join(hostDir, "src"));
      fs.writeFileSync(
        path.join(hostDir, "src", "main.ts"),
        "export const m = 1;"
      );

      events.length = 0;
      await box.run({ argv: ["true"] });

      const removeIdx = events.indexOf("remove:src");
      const writeIdx = events.indexOf("write:src/main.ts");
      assert.ok(removeIdx >= 0, "the conflicting parent file must be removed");
      assert.ok(writeIdx >= 0, "the nested file must be uploaded");
      assert.ok(removeIdx < writeIdx, "removal must precede the upload");
      // The parent is removed exactly once, not again in the deletions loop.
      assert.equal(events.filter((e) => e === "remove:src").length, 1);
      assert.ok(client.writtenPaths.includes("src/main.ts"));
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
  it("re-uploads a restored host file after a partial delete failure", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-partial-"));
    try {
      fs.writeFileSync(path.join(hostDir, "a.ts"), "export const a = 1;");
      fs.writeFileSync(path.join(hostDir, "b.ts"), "export const b = 2;");

      class PartialDeleteClient extends FakeCloudClient {
        private removeCalls = 0;
        override async removeFile(id: string, p: string): Promise<void> {
          this.removeCalls += 1;
          // The first delete succeeds, the second fails: the sync aborts with a
          // partially mirrored (half-deleted) sandbox.
          if (this.removeCalls === 2) throw new Error("delete failed");
          return super.removeFile(id, p);
        }
      }

      const client = new PartialDeleteClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "partial",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });
      assert.ok(client.files.get(box.id)!.has("a.ts"));
      assert.ok(client.files.get(box.id)!.has("b.ts"));

      // Delete both host files; one removal succeeds before the other fails.
      fs.rmSync(path.join(hostDir, "a.ts"));
      fs.rmSync(path.join(hostDir, "b.ts"));
      await assert.rejects(() => box.run({ argv: ["true"] }), /delete failed/);

      // Restore one of the deleted files; a retry must re-upload it because a
      // partial step may have already dropped its sandbox copy.
      fs.writeFileSync(path.join(hostDir, "a.ts"), "export const a = 1;");
      const before = client.writtenPaths.filter((p) => p === "a.ts").length;
      await box.run({ argv: ["true"] });
      const after = client.writtenPaths.filter((p) => p === "a.ts").length;
      assert.ok(after > before, "the restored file must be re-uploaded");
      assert.ok(client.files.get(box.id)!.has("a.ts"));
      assert.ok(!client.files.get(box.id)!.has("b.ts"));
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });

  it("throws SandboxDestroyedDuringCreateError when destroyed during the initial sync", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-destroy-inflight-"));
    try {
      fs.writeFileSync(path.join(hostDir, "a.ts"), "export const a = 1;");

      class SlowWriteClient extends FakeCloudClient {
        started = false;
        private release!: () => void;
        private gate: Promise<void> = Promise.resolve();
        private blockFirstSync = false;

        arm(): void {
          this.gate = new Promise<void>((resolve) => {
            this.release = resolve;
          });
          this.blockFirstSync = true;
        }

        open(): void {
          this.release();
        }

        override async writeFile(
          id: string,
          p: string,
          data: Uint8Array | string
        ): Promise<void> {
          if (this.blockFirstSync) {
            this.started = true;
            await this.gate;
          }
          return super.writeFile(id, p, data);
        }
      }

      const client = new SlowWriteClient();
      const backend = makeBackend(client, allProbesPass());
      client.arm();
      const createPromise = backend.create({
        idempotencyKey: "destroy-inflight",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });
      const outcome = createPromise.then(
        (value) => ({ ok: true as const, value }),
        (err: unknown) => ({ ok: false as const, err })
      );

      // Wait until the initial sync upload is genuinely in flight.
      let spins = 0;
      while (!client.started && spins < 500) {
        await new Promise((r) => setTimeout(r, 1));
        spins += 1;
      }
      assert.ok(client.started, "initial sync should have started uploading");

      // The freshly created sandbox is destroyed while its initial sync stalls.
      await backend.destroy("box-1");
      client.open();

      const result = await outcome;
      assert.equal(result.ok, false);
      assert.ok(result.err instanceof SandboxDestroyedDuringCreateError);
      assert.equal(
        (result.err as SandboxDestroyedDuringCreateError).sandboxId,
        "box-1"
      );
      // The destroyed sandbox is never cached nor handed back.
      assert.equal(await backend.get("box-1"), undefined);
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});



describe("DockerCloudSandboxBackend: synchronous queue registration", () => {
  it("registers the sync barrier synchronously so two simultaneous runs never overlap uploads", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-sync-reg-"));
    try {
      fs.writeFileSync(path.join(hostDir, "a.ts"), "export const a = 1;");

      class GatedClient extends FakeCloudClient {
        inFlight = 0;
        maxInFlight = 0;
        private release!: () => void;
        private gate: Promise<void> = Promise.resolve();

        arm(): void {
          this.gate = new Promise<void>((resolve) => {
            this.release = resolve;
          });
        }

        open(): void {
          this.release();
        }

        override async writeFile(
          id: string,
          p: string,
          data: Uint8Array | string
        ): Promise<void> {
          this.inFlight += 1;
          this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
          await this.gate;
          this.inFlight -= 1;
          return super.writeFile(id, p, data);
        }
      }

      const client = new GatedClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "sync-reg",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });
      // Ignore the create-time initial sync; measure only the concurrent runs.
      client.maxInFlight = 0;

      // A new host file forces the next sync to upload.
      fs.writeFileSync(path.join(hostDir, "b.ts"), "export const b = 2;");
      client.arm();

      // Launch BOTH runs synchronously, before either can await, so the first
      // must register its barrier before the second reads `previous`.
      const first = box.run({ argv: ["true"] });
      const second = box.run({ argv: ["true"] });

      let spins = 0;
      while (client.inFlight === 0 && spins < 500) {
        await new Promise((r) => setTimeout(r, 1));
        spins += 1;
      }
      assert.ok(client.inFlight >= 1, "first sync should be uploading");

      // A racy registration would let the second sync overlap its upload here.
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(client.maxInFlight, 1);

      client.open();
      await Promise.all([first, second]);
      assert.equal(client.maxInFlight, 1);
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });

  it("timed-out waiters reject cleanly without clearing the barrier", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-sync-reg-timeout-"));
    try {
      class StallingClient extends FakeCloudClient {
        inFlight = 0;
        maxInFlight = 0;
        private stall = false;
        private release!: () => void;
        private gate: Promise<void> = Promise.resolve();

        arm(): void {
          this.gate = new Promise<void>((resolve) => {
            this.release = resolve;
          });
          this.stall = true;
        }

        open(): void {
          this.stall = false;
          this.release();
        }

        override async writeFile(
          id: string,
          p: string,
          data: Uint8Array | string
        ): Promise<void> {
          if (this.stall) {
            this.inFlight += 1;
            this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
            await this.gate;
            this.inFlight -= 1;
          }
          return super.writeFile(id, p, data);
        }
      }

      const client = new StallingClient();
      const backend = new DockerCloudSandboxBackend({
        client,
        probes: allProbesPass(),
        networkPolicy: buildRunNetworkPolicy("run-sync-reg-timeout"),
        syncTimeoutMs: 20,
      });
      const box = await backend.create({
        idempotencyKey: "sync-reg-timeout",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });

      fs.writeFileSync(path.join(hostDir, "a.ts"), "export const a = 1;");
      client.arm();

      const first = box.run({ argv: ["true"] });
      const firstOutcome = first.then(
        () => ({ ok: true as const, err: undefined }),
        (err: unknown) => ({ ok: false as const, err })
      );
      let spins = 0;
      while (client.inFlight === 0 && spins < 500) {
        await new Promise((r) => setTimeout(r, 1));
        spins += 1;
      }
      assert.ok(client.inFlight >= 1, "first sync should be uploading");

      // A second run queued synchronously behind the stalled barrier must also
      // time out cleanly rather than block forever.
      const second = box.run({ argv: ["true"] });
      const secondOutcome = second.then(
        () => ({ ok: true as const, err: undefined }),
        (err: unknown) => ({ ok: false as const, err })
      );

      await new Promise((r) => setTimeout(r, 80));
      const firstRes = await firstOutcome;
      const secondRes = await secondOutcome;
      assert.equal(firstRes.ok, false);
      assert.match(String((firstRes.err as Error).message), /timed out/);
      assert.equal(secondRes.ok, false);
      assert.match(String((secondRes.err as Error).message), /timed out/);
      assert.equal(client.maxInFlight, 1);

      // Neither timed-out waiter may clear the barrier early: it is still held
      // by the stalled step.
      const internal = backend as unknown as {
        syncChains: Map<string, Promise<void>>;
      };
      assert.equal(internal.syncChains.has(box.id), true);

      // Releasing the stalled step clears the chain so a later run proceeds and
      // reaches the transport exactly once.
      client.open();
      await new Promise((r) => setTimeout(r, 30));
      await box.run({ argv: ["true"] });
      assert.equal(client.execCalls.length, 1);
      assert.equal(internal.syncChains.has(box.id), false);
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});


describe("DockerCloudSandboxBackend: disappeared host worktree root blocks run", () => {
  it("throws on run when the registered root is removed, then succeeds once restored", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-root-gone-"));
    try {
      fs.writeFileSync(path.join(hostDir, "a.ts"), "export const a = 1;");
      const client = new FakeCloudClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "root-gone",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });
      assert.ok(client.files.get(box.id)!.has("a.ts"));

      // The registered root disappears mid-run: the run must fail loud rather
      // than silently skipping the mirror.
      fs.rmSync(hostDir, { recursive: true, force: true });
      await assert.rejects(() => box.run({ argv: ["true"] }));
      assert.equal(client.execCalls.length, 0);

      // Restoring the root lets a subsequent run sync and exec again.
      fs.mkdirSync(hostDir, { recursive: true });
      fs.writeFileSync(path.join(hostDir, "a.ts"), "export const a = 1;");
      const result = await box.run({ argv: ["true"] });
      assert.equal(result.exitCode, 0);
      assert.equal(client.execCalls.length, 1);
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});


describe("FsHostWorktree: symlink-safe readFile and byte cap", () => {
  it("rejects a symlink swapped in after enumeration", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-readlink-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-outside-"));
    try {
      fs.writeFileSync(path.join(dir, "real.ts"), "export const a = 1;");
      const worktree = new FsHostWorktree(dir);
      const entries = await worktree.listFiles();
      assert.ok(entries.some((e) => e.path === "real.ts"));

      // Swap the regular file for a symlink pointing outside the worktree root.
      fs.rmSync(path.join(dir, "real.ts"));
      fs.writeFileSync(path.join(outsideDir, "secret.txt"), "secret");
      try {
        fs.symlinkSync(
          path.join(outsideDir, "secret.txt"),
          path.join(dir, "real.ts")
        );

        await assert.rejects(
          () => worktree.readFile("real.ts"),
          (err: unknown) => err instanceof SandboxSyncValidationError
        );
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EPERM" && code !== "ENOTSUP") {
          throw err;
        }

        // Unprivileged Windows cannot create file symlinks, so fall back to an
        // escaped directory junction; this still exercises the realpathSync
        // escape guard instead of skipping the case.
        const linkSub = path.join(dir, "sub");
        fs.symlinkSync(outsideDir, linkSub, "junction");
        await assert.rejects(
          () => worktree.readFile("sub/secret.txt"),
          (err: unknown) => err instanceof SandboxSyncValidationError
        );
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("rejects a file larger than MAX_SYNC_FILE_BYTES", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-readbig-"));
    try {
      const worktree = new FsHostWorktree(dir);
      fs.writeFileSync(
        path.join(dir, "big.txt"),
        "a".repeat(MAX_SYNC_FILE_BYTES + 1)
      );
      await assert.rejects(
        () => worktree.readFile("big.txt"),
        (err: unknown) =>
          err instanceof SandboxSyncValidationError &&
          /exceeds maximum limit/.test(err.message)
      );

      // A small explicit cap rejects an over-cap file without a huge write, and
      // a file within the cap reads back exactly.
      fs.writeFileSync(path.join(dir, "small.txt"), "0123456789");
      await assert.rejects(
        () => worktree.readFile("small.txt", 4),
        (err: unknown) => err instanceof SandboxSyncValidationError
      );
      const ok = await worktree.readFile("small.txt");
      assert.equal(Buffer.from(ok).toString(), "0123456789");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("DockerCloudSandboxBackend: single-read hash consistency", () => {
  it("records a hash that matches the exact bytes uploaded even when a file changes mid-sync", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-single-read-"));
    try {
      fs.writeFileSync(path.join(hostDir, "a.ts"), "export const a = 1;");
      fs.writeFileSync(path.join(hostDir, "b.ts"), "export const b = 1;");

      class MutationClient extends FakeCloudClient {
        override async writeFile(
          id: string,
          p: string,
          data: Uint8Array | string
        ): Promise<void> {
          await super.writeFile(id, p, data);
          // Mutate b.ts on disk while a.ts is uploaded, i.e. after a.ts has been
          // read but while other files may still be pending.
          if (p === "a.ts") {
            fs.writeFileSync(path.join(hostDir, "b.ts"), "export const b = 2;");
          }
        }
      }

      const client = new MutationClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "single-read",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });

      // Streaming reads each file once and uploads those exact bytes, so the
      // recorded SHA-256 must always describe the bytes actually written into
      // the sandbox, never a later disk re-read.
      const internal = backend as unknown as {
        syncedFileStates: Map<string, Map<string, { hash: string }>>;
      };
      const states = internal.syncedFileStates.get(box.id)!;
      for (const relPath of ["a.ts", "b.ts"]) {
        const stored = client.files.get(box.id)!.get(relPath);
        const recorded = states.get(relPath)!.hash;
        const expected = crypto
          .createHash("sha256")
          .update(Buffer.from(stored as Uint8Array))
          .digest("hex");
        assert.equal(recorded, expected, `${relPath}: hash must match uploaded bytes`);
      }
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});

describe("FsHostWorktree: dot-dot-prefixed root entries and parent escapes", () => {
  it("reads and lists a root file named ..foo while rejecting ../ escapes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-dotdot-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "gg-dotdot-out-"));
    try {
      fs.writeFileSync(path.join(dir, "..foo"), "inside root");
      fs.writeFileSync(path.join(outside, "secret.txt"), "secret");

      const worktree = new FsHostWorktree(dir);
      // `..foo` is a legitimate root entry, not a `..` traversal.
      const bytes = await worktree.readFile("..foo");
      assert.equal(Buffer.from(bytes).toString(), "inside root");
      const entries = await worktree.listFiles();
      assert.ok(entries.some((e) => e.path === "..foo"));

      // A genuine parent escape is still rejected.
      const escape = `../${path.basename(outside)}/secret.txt`;
      await assert.rejects(
        () => worktree.readFile(escape),
        (err: unknown) => err instanceof SandboxSyncValidationError
      );
      await assert.rejects(
        () => worktree.readFile(".."),
        (err: unknown) => err instanceof SandboxSyncValidationError
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("mirrors a root file named ..foo into the sandbox", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-dotdot-sync-"));
    try {
      fs.writeFileSync(path.join(hostDir, "..foo"), "root dot-dot file");
      const client = new FakeCloudClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "dotdot-sync",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });
      const stored = client.files.get(box.id)!;
      assert.ok(stored.has("..foo"));
      assert.equal(
        Buffer.from(stored.get("..foo") as Uint8Array).toString(),
        "root dot-dot file"
      );
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });

  it("rejects a POSIX filename containing a backslash during the walk", async () => {
    if (process.platform === "win32") return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-backslash-"));
    try {
      fs.writeFileSync(path.join(dir, "weird\\name.txt"), "x");
      const worktree = new FsHostWorktree(dir);
      await assert.rejects(
        () => worktree.listFiles(),
        (err: unknown) =>
          err instanceof SandboxSyncValidationError &&
          /Backslashes are forbidden in POSIX filenames/.test(err.message)
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FsHostWorktree: O_NONBLOCK guard for non-regular files", () => {
  it("rejects a FIFO without blocking the event loop on open", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-fifo-"));
    try {
      const fifo = path.join(dir, "pipe");
      if (process.platform === "win32") {
        // FIFOs are POSIX-only; a directory exercises the same non-regular
        // entry rejection path without silently skipping the assertions.
        fs.mkdirSync(fifo);
        await assert.rejects(
          () => new FsHostWorktree(dir).readFile("pipe"),
          (err: unknown) => err instanceof SandboxSyncValidationError
        );
        return;
      }
      execFileSync("mkfifo", [fifo]);
      const worktree = new FsHostWorktree(dir);
      // A blocking open would hang forever on a writer-less FIFO; O_NONBLOCK
      // lets the read reject as a non-regular file instead.
      const outcome = await Promise.race([
        worktree.readFile("pipe").then(
          () => ({ ok: true as const, err: undefined }),
          (err: unknown) => ({ ok: false as const, err })
        ),
        new Promise<{ ok: false; err: Error }>((resolve) =>
          setTimeout(
            () => resolve({ ok: false, err: new Error("read blocked") }),
            2000
          )
        ),
      ]);
      assert.equal(outcome.ok, false);
      assert.ok(outcome.err instanceof SandboxSyncValidationError);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a directory passed to readFile as a non-regular file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-dir-read-"));
    try {
      fs.mkdirSync(path.join(dir, "adir"));
      const worktree = new FsHostWorktree(dir);
      await assert.rejects(
        () => worktree.readFile("adir"),
        (err: unknown) => err instanceof SandboxSyncValidationError
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe("DockerCloudSandboxBackend: normalized sandbox path collision", () => {
  it("rejects synthetic HostWorktree entries that collapse to one sandbox path", () => {
    assert.throws(
      () =>
        assertNoSandboxPathCollision([
          { path: "src\\main.ts" },
          { path: "src/main.ts" },
        ]),
      (err: unknown) =>
        err instanceof SandboxSyncValidationError &&
        /Normalized sandbox path collision/.test(err.message)
    );
    // A lone backslash entry is not, by itself, a collision.
    assert.doesNotThrow(() =>
      assertNoSandboxPathCollision([{ path: "src\\main.ts" }])
    );
  });
});

describe("DockerCloudSandboxBackend: case-insensitive build-output exclusion during host sync", () => {
  it("skips an oversized Dist/bundle.bin before size validation", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-dist-skip-"));
    try {
      fs.mkdirSync(path.join(hostDir, "Dist"));
      fs.writeFileSync(
        path.join(hostDir, "Dist", "bundle.bin"),
        Buffer.alloc(MAX_SYNC_FILE_BYTES + 1)
      );
      fs.writeFileSync(path.join(hostDir, "app.ts"), "export const app = 1;");

      const client = new FakeCloudClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "dist-skip",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });

      const stored = client.files.get(box.id)!;
      assert.ok(stored.has("app.ts"));
      assert.ok(!stored.has("Dist/bundle.bin"));
      // A later run must also succeed without the ignored artifact.
      await box.run({ argv: ["true"] });
      assert.ok(client.files.get(box.id)!.has("app.ts"));
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});

describe("DockerCloudSandboxBackend: concurrent re-attach awaits the initial sync", () => {
  it("fails both callers together without publishing or destroying the existing sandbox", async () => {
    const hostDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "gg-reattach-concurrent-")
    );
    try {
      fs.writeFileSync(path.join(hostDir, "a.ts"), "export const a = 1;");

      class BoomSyncClient extends FakeCloudClient {
        override async writeFile(): Promise<void> {
          throw new Error("sync boom");
        }
      }

      const client = new BoomSyncClient();
      // Pre-seed a remote sandbox already carrying this idempotency key.
      client.files.set("box-existing", new Map());
      client.labelsById.set("box-existing", {
        "git-graveyard.managed": "true",
        "git-graveyard.idempotency-key": "re-concurrent",
      });

      const backend = makeBackend(client, allProbesPass());
      const spec: SandboxSpec = {
        idempotencyKey: "re-concurrent",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      };

      const [a, b] = await Promise.all([
        backend
          .create(spec)
          .then(
            (v) => ({ ok: true as const, v }),
            (err: unknown) => ({ ok: false as const, err })
          ),
        backend
          .create(spec)
          .then(
            (v) => ({ ok: true as const, v }),
            (err: unknown) => ({ ok: false as const, err })
          ),
      ]);

      // Both concurrent callers reject with the same initial-sync failure.
      assert.equal(a.ok, false);
      assert.equal(b.ok, false);
      assert.match(String((a.err as Error).message), /sync boom/);
      assert.match(String((b.err as Error).message), /sync boom/);
      // The pre-existing sandbox is never destroyed and no new one is created.
      assert.equal(client.created.length, 0);
      assert.equal(client.destroyed.length, 0);
      // The prematurely unpublished wrapper never leaked into the cache.
      const internal = backend as unknown as {
        sandboxesById: Map<string, unknown>;
        sandboxesByIdempotencyKey: Map<string, unknown>;
      };
      assert.equal(internal.sandboxesById.has("box-existing"), false);
      assert.equal(
        internal.sandboxesByIdempotencyKey.has("re-concurrent"),
        false
      );
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});

describe("DockerCloudSandboxBackend: destroy during upload does not commit sync state", () => {
  it("skips committing syncedFileStates and dirtyPaths when the sandbox is destroyed mid-upload", async () => {
    const hostDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "gg-destroy-upload-")
    );
    try {
      fs.writeFileSync(path.join(hostDir, "a.ts"), "export const a = 1;");

      class GatedClient extends FakeCloudClient {
        inFlight = 0;
        private release!: () => void;
        private gate: Promise<void> = Promise.resolve();
        private block = false;

        arm(): void {
          this.gate = new Promise<void>((resolve) => {
            this.release = resolve;
          });
          this.block = true;
        }

        open(): void {
          this.block = false;
          this.release();
        }

        override async writeFile(
          id: string,
          p: string,
          data: Uint8Array | string
        ): Promise<void> {
          if (this.block) {
            this.inFlight += 1;
            await this.gate;
            this.inFlight -= 1;
          }
          return super.writeFile(id, p, data);
        }
      }

      const client = new GatedClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "destroy-upload",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });

      const internal = backend as unknown as {
        syncedFileStates: Map<string, Map<string, { hash: string }>>;
        dirtyPaths: Map<string, Set<string>>;
      };
      // The create-time initial sync committed its state.
      assert.ok(internal.syncedFileStates.has(box.id));

      // A new host file forces the next sync to upload; block it in flight.
      fs.writeFileSync(path.join(hostDir, "b.ts"), "export const b = 2;");
      client.arm();
      const runOutcome = box.run({ argv: ["true"] }).then(
        (v) => ({ ok: true as const, v }),
        (err: unknown) => ({ ok: false as const, err })
      );
      let spins = 0;
      while (client.inFlight === 0 && spins < 500) {
        await new Promise((r) => setTimeout(r, 1));
        spins += 1;
      }
      assert.ok(client.inFlight >= 1, "sync upload should be in flight");

      // Destroy the sandbox while the upload is stalled, then let it finish.
      await backend.destroy(box.id);
      client.open();
      await runOutcome;

      // The destroyed sandbox's sync state must never be re-committed.
      assert.equal(internal.syncedFileStates.has(box.id), false);
      assert.equal(internal.dirtyPaths.has(box.id), false);
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});

describe("DockerCloudSandboxBackend: post-timeout background sync", () => {
  it("re-offers a path the background step touched only after the timeout rejected", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-post-timeout-"));
    try {
      fs.writeFileSync(path.join(hostDir, "a.ts"), "v1");
      fs.writeFileSync(path.join(hostDir, "b.ts"), "v1");

      class PausingClient extends FakeCloudClient {
        inFlight = 0;
        maxInFlight = 0;
        private stall = false;
        private release!: () => void;
        private gate: Promise<void> = Promise.resolve();

        arm(): void {
          this.gate = new Promise<void>((resolve) => {
            this.release = resolve;
          });
          this.stall = true;
        }

        open(): void {
          this.stall = false;
          this.release();
        }

        override async writeFile(
          id: string,
          p: string,
          data: Uint8Array | string
        ): Promise<void> {
          // Pause only the first upload (a.ts) past the sync timeout; the
          // background step reaches b.ts only after the timeout already
          // rejected the caller.
          if (this.stall && p === "a.ts") {
            this.inFlight += 1;
            this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
            await this.gate;
            this.inFlight -= 1;
          }
          return super.writeFile(id, p, data);
        }
      }

      const client = new PausingClient();
      const backend = new DockerCloudSandboxBackend({
        client,
        probes: allProbesPass(),
        networkPolicy: buildRunNetworkPolicy("run-post-timeout"),
        // A tiny timeout and sequential concurrency so a.ts stalls past 25ms
        // before b.ts is reached in the background.
        syncTimeoutMs: 25,
        syncConcurrency: 1,
      });

      const box = await backend.create({
        idempotencyKey: "post-timeout",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });

      const internal = backend as unknown as {
        syncedFileStates: Map<string, Map<string, { hash: string }>>;
        dirtyPaths: Map<string, Set<string>>;
      };

      // The create-time sync committed v1 hashes for both files.
      const states = internal.syncedFileStates.get(box.id)!;
      assert.ok(states.has("a.ts"));
      assert.ok(states.has("b.ts"));

      // Both files change; the a.ts upload stalls so the sync times out while
      // the background step is still in flight.
      fs.writeFileSync(path.join(hostDir, "a.ts"), "v2");
      fs.writeFileSync(path.join(hostDir, "b.ts"), "v2");
      client.arm();

      const first = box.run({ argv: ["true"] });
      // Attach a handler immediately so the rejection is never unhandled.
      const firstOutcome = first.then(
        () => ({ ok: true as const, err: undefined }),
        (err: unknown) => ({ ok: false as const, err })
      );
      let spins = 0;
      while (client.inFlight === 0 && spins < 500) {
        await new Promise((r) => setTimeout(r, 1));
        spins += 1;
      }
      assert.ok(client.inFlight >= 1, "a.ts upload should be in flight");

      // The sync-timeout timer is unref'd, so a ref'd wait keeps the event loop
      // alive long enough for the timeout to reject the caller.
      await new Promise((r) => setTimeout(r, 80));
      const outcome = await firstOutcome;
      assert.equal(outcome.ok, false);
      assert.match(String((outcome.err as Error).message), /timed out/);
      assert.equal(client.maxInFlight, 1);

      // Immediately after the timeout only the paused path is known dirty; b.ts
      // has not been reached by the still-running background step yet.
      assert.ok(internal.dirtyPaths.get(box.id)?.has("a.ts"));
      assert.equal(internal.dirtyPaths.get(box.id)?.has("b.ts"), false);

      // Release the paused upload: the background step now uploads a.ts, then
      // b.ts, then settles — flushing b.ts into dirtyPaths before the barrier is
      // released for the next queued sync.
      client.open();
      let flushes = 0;
      while (!internal.dirtyPaths.get(box.id)?.has("b.ts") && flushes < 600) {
        await new Promise((r) => setTimeout(r, 5));
        flushes += 1;
      }
      assert.ok(
        internal.dirtyPaths.get(box.id)?.has("b.ts"),
        "b.ts must be merged into dirtyPaths after the background step settles"
      );
      // The background step genuinely uploaded b.ts to "v2".
      assert.equal(
        Buffer.from(
          client.files.get(box.id)!.get("b.ts") as Uint8Array
        ).toString(),
        "v2"
      );

      // Revert both files to the create-time v1 content, matching the committed
      // syncedFileStates hash. Without the post-timeout merge only a.ts would be
      // re-offered, so a re-upload of b.ts proves it was made dirty too.
      fs.writeFileSync(path.join(hostDir, "a.ts"), "v1");
      fs.writeFileSync(path.join(hostDir, "b.ts"), "v1");

      const before = client.writtenPaths.length;
      await box.run({ argv: ["true"] });
      const reuploaded = client.writtenPaths.slice(before);
      assert.ok(reuploaded.includes("a.ts"), "a.ts must be re-uploaded");
      assert.ok(reuploaded.includes("b.ts"), "b.ts must be re-uploaded");
      // The next sync converges: both files now report v1 hashes.
      assert.equal(
        Buffer.from(
          client.files.get(box.id)!.get("b.ts") as Uint8Array
        ).toString(),
        "v1"
      );
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});

describe("DockerSandboxesSdkClient: locally-rejected sandbox names are idempotent", () => {
  /**
   * Mirrors the real SDK, which validates the id against `sandboxes/*` locally
   * and throws before any HTTP request (no numeric httpStatus).
   */
  class InvalidSandboxNameSdk extends MockSandboxesSdk {
    override async get(name: string): Promise<SdkSandbox> {
      throw new Error(
        `invalid sandbox name '${name}': name must match sandboxes/*`
      );
    }
    override async deleteSandbox(_input: { name: string }): Promise<void> {
      throw new Error("name must match sandboxes/*");
    }
  }

  it("returns undefined from getSandbox when the SDK rejects the id locally", async () => {
    const sdk = new InvalidSandboxNameSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    assert.equal(await client.getSandbox("runbox-123"), undefined);
  });

  it("resolves destroySandbox without throwing and drops any cached entries", async () => {
    const sdk = new InvalidSandboxNameSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const internal = client as unknown as {
      labelsById: Map<string, Record<string, string>>;
      nonRootUserById: Map<string, string>;
      workspaceRootById: Map<string, string>;
    };
    // Seed caches for the bogus id; a name rejection must drop them.
    internal.labelsById.set("runbox-123", { "git-graveyard.managed": "true" });
    internal.nonRootUserById.set("runbox-123", "1000");
    internal.workspaceRootById.set("runbox-123", SANDBOX_WORKSPACE_ROOT);

    await client.destroySandbox("runbox-123");

    assert.equal(internal.labelsById.has("runbox-123"), false);
    assert.equal(internal.nonRootUserById.has("runbox-123"), false);
    assert.equal(internal.workspaceRootById.has("runbox-123"), false);
  });

  it("still re-throws a genuine (non-name) destroy failure", async () => {
    class FailingDeleteSdk extends MockSandboxesSdk {
      override async deleteSandbox(_input: { name: string }): Promise<void> {
        const err = new Error("delete failed: internal error");
        (err as { httpStatus?: number }).httpStatus = 500;
        throw err;
      }
    }
    const sdk = new FailingDeleteSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    await assert.rejects(
      () => client.destroySandbox("sandboxes/live"),
      /delete failed/
    );
  });
});

describe("teardownBoxes: cloud-sandbox backends skip synthetic local names", () => {
  type TeardownBackend = Parameters<typeof teardownBoxes>[0];

  it("does not destroy synthetic runbox-/auditbox- IDs when list({ runId }) is empty", async () => {
    const destroyed: string[] = [];
    const listCalls: Array<{ runId?: string }> = [];
    const backend = {
      kind: "docker-cloud-sandbox",
      async list(opts: { runId?: string }) {
        listCalls.push(opts);
        return [];
      },
      async destroy(id: string) {
        destroyed.push(id);
      },
    } as unknown as TeardownBackend;

    const result = await teardownBoxes(backend, "run-cloud");

    assert.deepEqual(listCalls, [{ runId: "run-cloud" }]);
    assert.deepEqual(destroyed, []);
    assert.deepEqual(result, []);
  });

  it("destroys real sandboxes/ IDs returned by list({ runId })", async () => {
    const destroyed: string[] = [];
    const backend = {
      kind: "docker-cloud-sandbox",
      async list() {
        return [{ id: "sandboxes/abc" }, { id: "sandboxes/def" }];
      },
      async destroy(id: string) {
        destroyed.push(id);
      },
    } as unknown as TeardownBackend;

    const result = await teardownBoxes(backend, "run-cloud");

    assert.deepEqual([...destroyed].sort(), ["sandboxes/abc", "sandboxes/def"]);
    assert.deepEqual([...result].sort(), ["sandboxes/abc", "sandboxes/def"]);
  });

  it("still destroys synthetic IDs on non-cloud backends when nothing is listed", async () => {
    const destroyed: string[] = [];
    const backend = {
      kind: "instabox-docker",
      async destroyBox(id: string) {
        destroyed.push(id);
      },
    } as unknown as TeardownBackend;

    const result = await teardownBoxes(backend, "run-local");

    assert.deepEqual([...result].sort(), [
      "auditbox-run-local",
      "runbox-run-local",
    ]);
    assert.deepEqual([...destroyed].sort(), [
      "auditbox-run-local",
      "runbox-run-local",
    ]);
  });
});

describe("teardownBoxes: real DockerCloudSandboxBackend list failure propagation", () => {
  it("rejects instead of silently returning [] when the cloud backend's listSandboxes throws", async () => {
    class FailingListClient extends FakeCloudClient {
      override async listSandboxes(): Promise<
        Array<{ id: string; labels?: Record<string, string> }>
      > {
        throw new Error("cloud list unavailable");
      }
    }
    const client = new FailingListClient();
    const backend = new DockerCloudSandboxBackend({
      client,
      probes: allProbesPass(),
      networkPolicy: buildRunNetworkPolicy("run-list-err"),
    });

    await assert.rejects(
      () => teardownBoxes(backend, "run-list-err"),
      (err: unknown) =>
        err instanceof Error && /cloud list unavailable/.test(err.message)
    );
    // The failing list must not fall through to any synthetic teardown.
    assert.deepEqual(client.destroyed, []);
  });

  it("destroys explicit boxIds before rejecting when the cloud list throws", async () => {
    class FailingListClient extends FakeCloudClient {
      override async listSandboxes(): Promise<
        Array<{ id: string; labels?: Record<string, string> }>
      > {
        throw new Error("cloud list unavailable");
      }
    }
    const client = new FailingListClient();
    const backend = new DockerCloudSandboxBackend({
      client,
      probes: allProbesPass(),
      networkPolicy: buildRunNetworkPolicy("run-list-err-explicit"),
    });

    await assert.rejects(
      () =>
        teardownBoxes(backend, "run-list-err-explicit", ["sandboxes/explicit-1"]),
      (err: unknown) =>
        err instanceof Error && /cloud list unavailable/.test(err.message)
    );
    // The explicit box must be destroyed even though listing the cloud failed.
    assert.ok(client.destroyed.includes("sandboxes/explicit-1"));
  });

  it("resolves to [] without destroying synthetic names when listSandboxes is empty", async () => {
    const client = new FakeCloudClient();
    const backend = new DockerCloudSandboxBackend({
      client,
      probes: allProbesPass(),
      networkPolicy: buildRunNetworkPolicy("run-empty"),
    });

    const result = await teardownBoxes(backend, "run-empty");

    assert.deepEqual(result, []);
    assert.ok(!client.destroyed.includes("runbox-run-empty"));
    assert.ok(!client.destroyed.includes("auditbox-run-empty"));
    assert.deepEqual(client.destroyed, []);
  });
});


describe("DockerCloudSandboxBackend: host worktree cwd mapping", () => {
  it("maps the bound host worktree cwd onto /workspace and passes others through", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-cwd-map-"));
    try {
      const client = new FakeCloudClient();
      const backend = makeBackend(client, allProbesPass());
      // A sandbox bound to hostDir mirrors the host directory at /workspace.
      const box = await backend.create({
        idempotencyKey: "cwd-map",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });

      // The host worktree root maps onto the sandbox mount root.
      await box.run({ argv: ["node", "--version"], cwd: hostDir });
      assert.equal(client.execCalls.at(-1)?.options?.cwd, "/workspace");

      // A host subdirectory maps onto the matching sandbox subpath.
      await box.run({
        argv: ["npm", "test"],
        cwd: path.join(hostDir, "packages", "app"),
      });
      assert.equal(
        client.execCalls.at(-1)?.options?.cwd,
        "/workspace/packages/app"
      );

      // A cwd already inside /workspace is forwarded unchanged.
      await box.run({ argv: ["ls"], cwd: "/workspace/sub" });
      assert.equal(client.execCalls.at(-1)?.options?.cwd, "/workspace/sub");

      // A cwd outside the bound host worktree is forwarded unchanged.
      await box.run({ argv: ["pwd"], cwd: "/tmp" });
      assert.equal(client.execCalls.at(-1)?.options?.cwd, "/tmp");
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });

  it("mirrors host edits before client.exec and maps a bound cwd onto /workspace", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-cwd-sync-"));
    let filesAtExec: Map<string, Uint8Array | string> | undefined;
    let cwdAtExec: string | undefined;
    try {
      fs.writeFileSync(path.join(hostDir, "app.js"), "export const v = 1;\n");
      // The handler captures the sandbox file state at the exact moment
      // client.exec runs, so the assertion proves the host edit was mirrored
      // BEFORE exec rather than merely uploaded at some later point.
      const client = new FakeCloudClient((id, _argv, options) => {
        filesAtExec = new Map(client.files.get(id) ?? new Map());
        cwdAtExec = options?.cwd;
        return {
          exitCode: 0,
          timedOut: false,
          oomKilled: false,
          separateStderr: true,
          chunks: [{ seq: 0, stream: "stdout", data: "ok\n", at: 1 }],
          stdoutTail: "ok\n",
          stderrTail: "",
          logRef: `log-${id}`,
        };
      });
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "cwd-sync",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });

      // A host edit made after create must be mirrored into the sandbox before
      // the next exec observes it.
      fs.writeFileSync(path.join(hostDir, "app.js"), "export const v = 22;\n");
      fs.writeFileSync(
        path.join(hostDir, "added.js"),
        "export const added = true;\n"
      );

      await backend.execWithIdempotency(box.id, {
        argv: ["npm", "test"],
        cwd: hostDir,
        idempotencyKey: "run-1",
      });

      // The bound host worktree root maps onto the sandbox mount root.
      assert.equal(cwdAtExec, "/workspace");
      assert.ok(filesAtExec, "client.exec must have run");
      const modified = filesAtExec!.get("app.js");
      assert.ok(modified !== undefined, "modified host file synced before exec");
      assert.equal(
        typeof modified === "string"
          ? modified
          : Buffer.from(modified as Uint8Array).toString("utf8"),
        "export const v = 22;\n"
      );
      assert.ok(
        filesAtExec!.has("added.js"),
        "added host file synced before exec"
      );
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });

  it("maps a host root that itself lives under /workspace ahead of the passthrough", () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());
    const id = "box-workspace-hostroot";
    // Register a host root under /workspace WITHOUT requiring it to exist on
    // disk (a real /workspace/hostroot would make the sync fail loud), by
    // seeding the private host-worktree map directly. This exercises the pure
    // cwd mapping that runs before any sync/exec.
    (
      backend as unknown as { hostWorktrees: Map<string, string> }
    ).hostWorktrees.set(id, "/workspace/hostroot");
    const map = (
      backend as unknown as {
        mapHostCwdToSandbox(id: string, cwd?: string): string | undefined;
      }
    ).mapHostCwdToSandbox.bind(backend);

    // The host root maps onto the sandbox mount root even though the raw path
    // already lies under /workspace.
    assert.equal(map(id, "/workspace/hostroot"), "/workspace");
    // A subdirectory of the host root maps onto the matching sandbox subpath.
    assert.equal(map(id, "/workspace/hostroot/sub"), "/workspace/sub");
    // A cwd under /workspace but NOT under the bound host root falls through
    // unchanged.
    assert.equal(map(id, "/workspace/other"), "/workspace/other");
  });
});

describe("WSM: POSIX file mode preservation (host -> sandbox)", () => {
  it("DockerSandboxesSdkClient.writeFile forwards { mode } to sandbox.files.write", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "wsm-forward",
      network: { default: "deny", allow: [] },
    });

    await client.writeFile(id, "bin/gnomon", "#!/bin/sh\necho hi\n", {
      mode: 0o755,
    });

    const sandbox = sdk.sandboxes.get(id)!;
    const call = sandbox.writes.at(-1)!;
    assert.equal(call.argCount, 3);
    assert.deepEqual(call.input, { mode: 0o755 });
  });

  it("DockerSandboxesSdkClient.writeFile masks upper mode bits", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "wsm-mask",
      network: { default: "deny", allow: [] },
    });

    await client.writeFile(id, "bin/gnomon", "#!/bin/sh\n", { mode: 0o100755 });

    const sandbox = sdk.sandboxes.get(id)!;
    const call = sandbox.writes.at(-1)!;
    assert.equal(call.argCount, 3);
    assert.deepEqual(call.input, { mode: 0o755 });
  });

  it("DockerSandboxesSdkClient.writeFile omits the input argument when mode is absent", async () => {
    const sdk = new MockSandboxesSdk();
    const client = new DockerSandboxesSdkClient({ sdk });
    const { id } = await client.createSandbox({
      idempotencyKey: "wsm-absent",
      network: { default: "deny", allow: [] },
    });

    await client.writeFile(id, "src/a.ts", "export const a = 1;");

    const sandbox = sdk.sandboxes.get(id)!;
    const call = sandbox.writes.at(-1)!;
    assert.equal(call.argCount, 2);
    assert.equal(call.input, undefined);
  });

  it("syncIn forwards mode through the SyncTransport for an executable file", async () => {
    const worktree: HostWorktree = {
      root: "/host/worktree",
      listFiles: async () => [{ path: "bin/gnomon", size: 12, mode: 0o755 }],
      readFile: async () => "#!/bin/sh\n",
      writeFile: async () => {},
    };
    const seen: Array<{
      path: string;
      options?: { mode?: number };
      argCount: number;
    }> = [];
    const transport: SyncTransport = {
      readSandboxFile: async () => "",
      writeSandboxFile: async (
        p: string,
        _data: Uint8Array | string,
        ...rest: unknown[]
      ) => {
        seen.push({
          path: p,
          options: rest[0] as { mode?: number } | undefined,
          argCount: 2 + rest.length,
        });
      },
      listSandboxFiles: async () => [],
    };

    const result = await syncIn(worktree, transport);

    assert.equal(result.ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].argCount, 3);
    assert.deepEqual(seen[0].options, { mode: 0o755 });
  });

  it("syncIn preserves the 2-argument writeSandboxFile call when no mode is present", async () => {
    const worktree: HostWorktree = {
      root: "/host/worktree",
      listFiles: async () => [{ path: "src/a.ts", size: 3 }],
      readFile: async () => "abc",
      writeFile: async () => {},
    };
    const seen: Array<{
      path: string;
      options?: { mode?: number };
      argCount: number;
    }> = [];
    const transport: SyncTransport = {
      readSandboxFile: async () => "",
      writeSandboxFile: async (
        p: string,
        _data: Uint8Array | string,
        ...rest: unknown[]
      ) => {
        seen.push({
          path: p,
          options: rest[0] as { mode?: number } | undefined,
          argCount: 2 + rest.length,
        });
      },
      listSandboxFiles: async () => [],
    };

    await syncIn(worktree, transport);

    assert.equal(seen.length, 1);
    assert.equal(seen[0].argCount, 2);
    assert.equal(seen[0].options, undefined);
  });

  it("FsHostWorktree.walk lists a POSIX mode for each file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-wsm-walk-"));
    try {
      fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
      const tool = path.join(dir, "bin", "gnomon");
      fs.writeFileSync(tool, "#!/bin/sh\n");
      fs.chmodSync(tool, 0o755);

      const worktree = new FsHostWorktree(dir);
      const entries = await worktree.listFiles();
      const entry = entries.find((e) => e.path === "bin/gnomon");
      const expectedMode = fs.lstatSync(tool).mode & 0o777;
      assert.equal(entry?.mode, expectedMode);
      if (process.platform !== "win32") assert.equal(entry?.mode, 0o755);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-uploads a host file when its permissions change even though the bytes are identical", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-wsm-sync-"));
    const tool = path.join(hostDir, "bin", "gnomon");
    try {
      fs.mkdirSync(path.join(hostDir, "bin"), { recursive: true });
      fs.writeFileSync(tool, "#!/bin/sh\necho hi\n");
      fs.chmodSync(tool, 0o444);
      const initialMode = fs.lstatSync(tool).mode & 0o777;

      const client = new FakeCloudClient();
      const backend = makeBackend(client, allProbesPass());
      const box = await backend.create({
        idempotencyKey: "wsm-sync",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });

      const writes = (): Array<{ options?: { mode?: number } }> =>
        client.writeCalls.filter((c) => c.path === "bin/gnomon");

      // Initial create mirrors the file with its initial mode.
      assert.equal(writes().length, 1);
      assert.deepEqual(writes()[0].options, { mode: initialMode });

      // An unchanged run re-uploads nothing.
      await box.run({ argv: ["true"] });
      assert.equal(writes().length, 1);

      // chmod +x changes only the mode, not the bytes: it must re-upload.
      fs.chmodSync(tool, 0o755);
      const nextMode = fs.lstatSync(tool).mode & 0o777;
      assert.notEqual(nextMode, initialMode);
      await box.run({ argv: ["true"] });
      assert.equal(writes().length, 2);
      assert.deepEqual(writes()[1].options, { mode: nextMode });
      if (process.platform !== "win32") assert.equal(nextMode, 0o755);

      // Changing the mode back re-uploads yet again with the reverted mode.
      fs.chmodSync(tool, 0o444);
      await box.run({ argv: ["true"] });
      assert.equal(writes().length, 3);
      assert.deepEqual(writes()[2].options, { mode: initialMode });
    } finally {
      try {
        fs.chmodSync(tool, 0o755);
      } catch {}
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});

describe("DockerCloudSandboxBackend: final_check and Warden auditbox routing", () => {
  const createdTempDirs: string[] = [];
  const createdRunIds: string[] = [];
  const createdHosts: RuntimeHost[] = [];

  afterEach(async () => {
    for (const h of createdHosts.splice(0)) {
      try {
        await h.stop({ closeStores: true });
      } catch {}
    }
    for (const runId of createdRunIds.splice(0)) {
      try {
        releaseRunNetworkPolicy(runId);
      } catch {}
    }
    try {
      await resetRuntimeHost();
    } catch {}
    for (const dir of createdTempDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  const NODE_PKG_JSON = JSON.stringify({
    name: "cloud-repo",
    version: "1.0.0",
    scripts: { test: "node test.js" },
  });

  function makeSuiteTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    createdTempDirs.push(dir);
    return dir;
  }

  function initRepoWithGraveyardBranch(
    baseDir: string,
    runId: string,
    files: Record<string, string>
  ): {
    gitDir: string;
    runsDir: string;
    runDir: string;
    worktreeDir: string;
    baseSha: string;
  } {
    const runsDir = path.join(baseDir, "runs");
    const runDir = path.join(runsDir, runId);
    const gitDir = path.join(runDir, "git");
    const worktreeDir = path.join(runDir, "worktree");
    fs.mkdirSync(gitDir, { recursive: true });
    fs.mkdirSync(worktreeDir, { recursive: true });

    for (const [relPath, content] of Object.entries(files)) {
      for (const root of [gitDir, worktreeDir]) {
        const fullPath = path.join(root, relPath);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content, "utf-8");
      }
    }

    const runGit = (args: string[]): string =>
      execFileSync("git", args, {
        cwd: gitDir,
        encoding: "utf-8",
        env: {
          PATH: process.env.PATH,
          LANG: "C.UTF-8",
          HOME: baseDir,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
        } as unknown as NodeJS.ProcessEnv,
      }).trim();

    runGit(["init", "--initial-branch=main", "."]);
    runGit(["config", "user.name", "Test Runner"]);
    runGit(["config", "user.email", "runner@example.test"]);
    runGit(["add", "--all"]);
    runGit(["commit", "--allow-empty", "-m", "initial commit"]);
    const baseSha = runGit(["rev-parse", "HEAD"]);
    runGit(["branch", `graveyard/${runId}`, baseSha]);

    return { gitDir, runsDir, runDir, worktreeDir, baseSha };
  }

  function makeCloudCandidate() {
    const diff = [
      "diff --git a/package.json b/package.json",
      "--- a/package.json",
      "+++ b/package.json",
      "@@ -1 +1 @@",
      '-{"name":"cloud-repo"}',
      '+{"name":"cloud-repo","version":"1.0.0"}',
      "",
    ].join("\n");
    return {
      candidateSha: "a".repeat(40),
      candidateSha256: candidateSha256FromDiff(diff),
      diff,
      tree: "b".repeat(40),
    };
  }

  it("defaultFinalCheckRunner runs npm install --ignore-scripts and npm test inside an auditbox for a docker-cloud-sandbox backend", async () => {
    const tmp = makeSuiteTempDir("dcs-fc-");
    const runId = "run-dcs-final-check";
    const { gitDir, runsDir, baseSha } = initRepoWithGraveyardBranch(tmp, runId, {
      "package.json": NODE_PKG_JSON,
    });

    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());

    const runStore = new RunStore({ path: ":memory:" });
    const eventStore = new EventStore({ path: ":memory:" });
    const logStore = new LogStore({ dir: path.join(tmp, "logs") });
    const host = new RuntimeHost({
      runStore,
      eventStore,
      logStore,
      backend,
      skipReconcile: true,
    });
    createdHosts.push(host);
    createdRunIds.push(runId);

    runStore.createRun({
      runId,
      url: "https://github.com/example/cloud-repo",
      sha: baseSha,
      phase: "final_check",
    });

    const gitService = new GitService({ runsDir });
    const orchestrator = new RunOrchestrator({ host, runsDir, gitService });

    const prevImage = process.env.DOCKER_SANDBOX_IMAGE;
    delete process.env.DOCKER_SANDBOX_IMAGE;
    let res: any;
    try {
      res = await (orchestrator as any).defaultFinalCheckRunner({
        runId,
        runDir: path.join(runsDir, runId),
        gitDir,
        baseSha,
        backend,
        gitService: new GitService({ runsDir }),
      });
    } finally {
      if (prevImage === undefined) delete process.env.DOCKER_SANDBOX_IMAGE;
      else process.env.DOCKER_SANDBOX_IMAGE = prevImage;
    }

    // Exactly one independent auditbox was spun up over the cloud backend...
    assert.equal(client.created.length, 1);
    // ...and torn down afterwards.
    assert.equal(client.destroyed.length, 1);

    const installCall = client.execCalls.find(
      (c) => c.argv.join(" ") === "npm install --ignore-scripts"
    );
    const testCall = client.execCalls.find((c) => c.argv.join(" ") === "npm test");
    assert.ok(installCall, "npm install --ignore-scripts must run in the auditbox");
    assert.ok(testCall, "npm test must run in the auditbox");
    assert.equal(installCall!.options?.cwd, "/workspace");
    assert.equal(testCall!.options?.cwd, "/workspace");

    // The sandboxed final_check now reports a real pass instead of the prior
    // skip (installPassed/testsPassed null) for docker-cloud-sandbox runs.
    assert.equal(res.ok, true);
    assert.equal(res.passed, true);
    assert.equal(res.installPassed, true);
    assert.equal(res.testsPassed, true);
  });


  it("defaultWardenReview verifies a docker-cloud-sandbox candidate in an independent auditbox and approves it", async () => {
    const tmp = makeSuiteTempDir("dcs-warden-");
    const runId = "run-dcs-warden";
    const { gitDir, runsDir, runDir, worktreeDir, baseSha } =
      initRepoWithGraveyardBranch(tmp, runId, {
        "package.json": NODE_PKG_JSON,
      });

    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());

    const runStore = new RunStore({ path: ":memory:" });
    const eventStore = new EventStore({ path: ":memory:" });
    const logStore = new LogStore({ dir: path.join(tmp, "logs") });
    const host = new RuntimeHost({
      runStore,
      eventStore,
      logStore,
      backend,
      skipReconcile: true,
    });
    createdHosts.push(host);
    createdRunIds.push(runId);

    runStore.createRun({
      runId,
      url: "https://github.com/example/cloud-repo",
      sha: baseSha,
      phase: "legion",
    });

    const pactText = `
- [ ] T1. Fix package
  - role: bonesetter
  - depends:
  - files: package.json
  - accept: npm test
  - hard: no
  - rules: M1
`;
    const parsed = parsePact(pactText);
    assert.equal(parsed.ok, true);
    const task = parsed.ok ? parsed.tasks[0] : undefined;
    assert.ok(task);

    const scheduler = new Scheduler({
      pact: pactText,
      runId,
      approvedTaskIds: ["T1"],
      pactApproved: true,
      runParallelCap: 1,
    });
    const gitService = new GitService({ runsDir });
    const dispatcher = new TaskDispatcher({
      runId,
      scheduler,
      gitService,
      host,
      runDir,
      gitDir,
      baseSha,
    });

    const candidate = makeCloudCandidate();

    const prevImage = process.env.DOCKER_SANDBOX_IMAGE;
    delete process.env.DOCKER_SANDBOX_IMAGE;
    let verdict: any;
    try {
      verdict = await (dispatcher as any).defaultWardenReview(
        task,
        candidate,
        "npm test",
        worktreeDir
      );
    } finally {
      if (prevImage === undefined) delete process.env.DOCKER_SANDBOX_IMAGE;
      else process.env.DOCKER_SANDBOX_IMAGE = prevImage;
    }

    // The clean-room auditbox was created and destroyed without any local
    // Docker CLI / network policy setup (which is instabox-docker-only).
    assert.equal(client.created.length, 1);
    assert.equal(client.destroyed.length, 1);

    const installCall = client.execCalls.find(
      (c) => c.argv.join(" ") === "npm install --ignore-scripts"
    );
    const testCall = client.execCalls.find((c) => c.argv.join(" ") === "npm test");
    assert.ok(installCall, "npm install --ignore-scripts must run in the auditbox");
    assert.ok(testCall, "npm test must run in the auditbox");
    assert.equal(installCall!.options?.cwd, "/workspace");
    assert.equal(testCall!.options?.cwd, "/workspace");

    assert.equal(verdict.verdict, "approve");
    assert.equal(verdict.approved, true);
    assert.equal(verdict.candidateSha256, candidate.candidateSha256);
  });
});

describe("DockerCloudSandboxBackend.get() attach preserves custom-image python argv", () => {
  it("does not rewrite bare python to python3 after get(id) when gg.imageRef === '1'", async () => {
    const client = new FakeCloudClient();
    const backend = makeBackend(client, allProbesPass());

    const customCreated = await client.createSandbox({
      idempotencyKey: "custom-img-key",
      image: "ghcr.io/example/custom:3.11",
      labels: { "gg.imageRef": "1", "git-graveyard.idempotency-key": "custom-img-key" },
    });
    const customBox = await backend.get(customCreated.id);
    assert.ok(customBox, "backend.get() attaches custom-image sandbox");
    await customBox!.exec({ argv: ["python", "-V"] });
    const customCall = client.execCalls.find((c) => c.id === customCreated.id);
    assert.deepEqual(customCall?.argv, ["python", "-V"]);

    const kitCreated = await client.createSandbox({
      idempotencyKey: "kit-img-key",
      labels: { "git-graveyard.idempotency-key": "kit-img-key" },
    });
    const kitBox = await backend.get(kitCreated.id);
    assert.ok(kitBox, "backend.get() attaches default kit sandbox");
    await kitBox!.exec({ argv: ["python", "-V"] });
    const kitCall = client.execCalls.find((c) => c.id === kitCreated.id);
    assert.deepEqual(kitCall?.argv, ["python3", "-V"]);
  });
});

describe("DockerCloudSandboxBackend: bounded concurrent host worktree sync", () => {
  it("uploads nested and root files concurrently within MAX_HOST_SYNC_CONCURRENCY without concurrent mkdir races", async () => {
    assert.equal(DEFAULT_HOST_SYNC_TIMEOUT_MS, 180_000);
    assert.equal(DEFAULT_HOST_SYNC_CONCURRENCY, 8);
    assert.equal(MAX_HOST_SYNC_CONCURRENCY, 32);

    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-sync-conc-"));
    try {
      const totalRootFiles = 36;
      for (let i = 0; i < totalRootFiles; i += 1) {
        fs.writeFileSync(path.join(hostDir, `file-${i}.txt`), `payload-${i}`);
      }
      fs.mkdirSync(path.join(hostDir, "pkg", "sub"), { recursive: true });
      for (let i = 0; i < 8; i += 1) {
        fs.writeFileSync(path.join(hostDir, "pkg", `mod-${i}.py`), `mod-${i}`);
      }
      for (let i = 0; i < 4; i += 1) {
        fs.writeFileSync(path.join(hostDir, "pkg", "sub", `leaf-${i}.py`), `leaf-${i}`);
      }

      class MeasuringClient extends FakeCloudClient {
        inFlight = 0;
        maxInFlight = 0;
        createdDirs = new Set<string>();
        inFlightFirstMkdirs = new Set<string>();
        concurrentMkdirCollision: string | null = null;

        override async writeFile(
          id: string,
          p: string,
          data: Uint8Array | string,
          options?: { mode?: number }
        ): Promise<void> {
          this.inFlight += 1;
          this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
          const parent = path.posix.dirname(p.replace(/\\/g, "/"));
          let claimedFirstDir = false;
          if (parent && parent !== "." && !this.createdDirs.has(parent)) {
            if (this.inFlightFirstMkdirs.has(parent)) {
              this.concurrentMkdirCollision = parent;
            }
            this.inFlightFirstMkdirs.add(parent);
            claimedFirstDir = true;
          }
          await new Promise((r) => setTimeout(r, 15));
          try {
            const res = await super.writeFile(id, p, data, options);
            if (parent && parent !== ".") {
              this.createdDirs.add(parent);
            }
            return res;
          } finally {
            if (claimedFirstDir) {
              this.inFlightFirstMkdirs.delete(parent);
            }
            this.inFlight -= 1;
          }
        }
      }

      const client = new MeasuringClient();
      const backend = new DockerCloudSandboxBackend({
        client,
        probes: allProbesPass(),
        networkPolicy: buildRunNetworkPolicy("run-concurrent-sync"),
        syncConcurrency: 500,
      });

      // Oversized syncConcurrency must be clamped to MAX_HOST_SYNC_CONCURRENCY (32),
      // while still uploading all 48 nested/root files concurrently without
      // concurrent same-directory collisions before the first file lands.
      const box = await backend.create({
        idempotencyKey: "concurrent-sync",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });

      assert.equal(client.concurrentMkdirCollision, null);
      assert.ok(
        client.maxInFlight > DEFAULT_HOST_SYNC_CONCURRENCY,
        `expected clamped upload concurrency > ${DEFAULT_HOST_SYNC_CONCURRENCY}, saw maxInFlight=${client.maxInFlight}`
      );
      assert.ok(
        client.maxInFlight <= MAX_HOST_SYNC_CONCURRENCY,
        `expected maxInFlight <= ${MAX_HOST_SYNC_CONCURRENCY}, got ${client.maxInFlight}`
      );

      // Default (omitted) syncConcurrency must also run concurrently while
      // staying bounded within DEFAULT_HOST_SYNC_CONCURRENCY (8).
      const defaultClient = new MeasuringClient();
      const defaultBackend = new DockerCloudSandboxBackend({
        client: defaultClient,
        probes: allProbesPass(),
        networkPolicy: buildRunNetworkPolicy("run-concurrent-default"),
      });
      await defaultBackend.create({
        idempotencyKey: "concurrent-sync-default",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });
      assert.equal(defaultClient.concurrentMkdirCollision, null);
      assert.ok(
        defaultClient.maxInFlight > 1,
        `expected default concurrent uploads, saw maxInFlight=${defaultClient.maxInFlight}`
      );
      assert.ok(
        defaultClient.maxInFlight <= DEFAULT_HOST_SYNC_CONCURRENCY,
        `expected default maxInFlight <= ${DEFAULT_HOST_SYNC_CONCURRENCY}, got ${defaultClient.maxInFlight}`
      );
      const uploaded = client.files.get(box.id)!;
      for (let i = 0; i < totalRootFiles; i += 1) {
        assert.equal(
          Buffer.from(uploaded.get(`file-${i}.txt`) ?? []).toString(),
          `payload-${i}`
        );
      }
      for (let i = 0; i < 8; i += 1) {
        assert.equal(
          Buffer.from(uploaded.get(`pkg/mod-${i}.py`) ?? []).toString(),
          `mod-${i}`
        );
      }
      for (let i = 0; i < 4; i += 1) {
        assert.equal(
          Buffer.from(uploaded.get(`pkg/sub/leaf-${i}.py`) ?? []).toString(),
          `leaf-${i}`
        );
      }
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });

  it("stops unclaimed worker pulls on upload error, waits for in-flight uploads, and retries cleanly", async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "gg-sync-conc-err-"));
    try {
      const totalFiles = 12;
      for (let i = 0; i < totalFiles; i += 1) {
        fs.writeFileSync(path.join(hostDir, `f${i}.txt`), `v1-${i}`);
      }

      const deferred = (): { promise: Promise<void>; resolve: () => void } => {
        let resolve!: () => void;
        const promise = new Promise<void>((res) => {
          resolve = res;
        });
        return { promise, resolve };
      };

      class FlakyDeferredClient extends FakeCloudClient {
        failOnCallIndex: number | null = null;
        failedPath: string | null = null;
        deferReads = false;
        startedPaths: string[] = [];
        failGate = deferred();
        peerGate = deferred();

        override async writeFile(
          id: string,
          p: string,
          data: Uint8Array | string,
          options?: { mode?: number }
        ): Promise<void> {
          this.startedPaths.push(p);
          if (this.deferReads) {
            if (
              this.failOnCallIndex !== null &&
              this.startedPaths.length === this.failOnCallIndex
            ) {
              this.failedPath = p;
              await this.failGate.promise;
              throw new Error(`simulated upload failure on ${p}`);
            }
            await this.peerGate.promise;
          }
          return super.writeFile(id, p, data, options);
        }
      }

      const client = new FlakyDeferredClient();
      const backend = new DockerCloudSandboxBackend({
        client,
        probes: allProbesPass(),
        networkPolicy: buildRunNetworkPolicy("run-conc-err"),
        syncConcurrency: 3,
      });

      const box = await backend.create({
        idempotencyKey: "conc-err",
        image: PINNED_IMAGE,
        workspace: { mode: "bind", hostPath: hostDir, mountAt: "/workspace" },
      });

      // Modify all 12 files, reset write tracking, and block the first 3
      // concurrent uploads so we can verify both unclaimed-pull halting and
      // waiting for in-flight peer uploads before rejecting.
      for (let i = 0; i < totalFiles; i += 1) {
        fs.writeFileSync(path.join(hostDir, `f${i}.txt`), `v2-${i}`);
      }
      client.startedPaths.length = 0;
      client.writtenPaths.length = 0;
      client.failOnCallIndex = 2;
      client.deferReads = true;

      let settled = false;
      const runPromise = box.run({ argv: ["true"] });
      void runPromise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );

      // Wait until all 3 workers enter writeFile.
      const deadline = Date.now() + 2_000;
      while (client.startedPaths.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(client.startedPaths.length, 3);
      assert.ok(client.failedPath !== null);

      // Fail the 2nd upload while the other 2 in-flight uploads remain blocked.
      client.failGate.resolve();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(client.startedPaths.length, 3, "no unclaimed worker should pull after error");
      assert.equal(settled, false, "box.run must wait for remaining in-flight uploads before rejecting");

      // Release remaining in-flight uploads; rejection now settles cleanly.
      client.peerGate.resolve();
      await assert.rejects(runPromise, /simulated upload failure on /);
      assert.ok(client.writtenPaths.length < totalFiles);

      // Heal the failure and run again; every touched/uncommitted file must converge.
      client.failOnCallIndex = null;
      client.deferReads = false;
      await box.run({ argv: ["true"] });
      const uploaded = client.files.get(box.id)!;
      for (let i = 0; i < totalFiles; i += 1) {
        assert.equal(Buffer.from(uploaded.get(`f${i}.txt`) ?? []).toString(), `v2-${i}`);
      }
    } finally {
      fs.rmSync(hostDir, { recursive: true, force: true });
    }
  });
});

