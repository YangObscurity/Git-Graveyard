// DockerCloudSandboxBackend: production execution backend under Topology P-B.
// Conforms strictly to ExecutionBackend (lib/backend/types.ts) with
// kind = "docker-cloud-sandbox". A transport/client adapter (DockerCloudClient)
// is injected so offline tests run deterministically without real Docker Cloud
// credentials or network calls.

import type {
  BackendKind,
  ExecChunk,
  ExecProcess,
  ExecRequest,
  ExecResult,
  ExecutionBackend,
  Sandbox,
  SandboxSpec,
} from "../backend/types";
import {
  SpecValidationError,
  validateExecRequest,
  validateSandboxSpec,
} from "../backend/spec-validator";
import {
  buildSandboxNetworkSpec,
  type RunNetworkPolicy,
} from "../backend/network-policy";
import {
  isForbiddenEnvName,
  isForbiddenEnvValue,
  isRootUser,
} from "../backend/docker-exec-stream";
import {
  MAX_SYNC_FILE_BYTES,
  SandboxSyncValidationError,
  isBuildOutputExcluded,
  validateSyncFileOrThrow,
  validateSyncOutOrThrow,
  validateSyncPathOrThrow,
  type SyncFileEntry,
} from "./sync-validator";
import {
  syncIn,
  type HostWorktree,
  type SyncTransport,
} from "./sandbox-sync";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";

/**
 * Directory names skipped when mirroring a host worktree into a sandbox.
 * VCS/metadata trees and package caches are never uploaded. Root `build/`
 * output is still filtered by the shared build-output exclusion in `syncIn`,
 * while nested source directories (e.g. `src/build/`) are preserved.
 */
const HOST_SYNC_EXCLUDED_DIRS = new Set([
  ".git",
  ".kiro",
  "node_modules",
  ".next",
  "dist",
  "__pycache__",
]);

/**
 * Upper bound on a single host -> sandbox mirror step. A stalled remote
 * filesystem must not hang a run indefinitely.
 */
export const DEFAULT_HOST_SYNC_TIMEOUT_MS = 180_000;
/**
 * Default maximum number of concurrent file uploads during a single host ->
 * sandbox mirror step. Multi-file repositories (e.g. >200 files) make two
 * remote calls per file (`mkdir` + `write`), so bounding concurrency to 8 cuts
 * wall-clock sync time sharply without flooding the client transport.
 */
export const DEFAULT_HOST_SYNC_CONCURRENCY = 8;
/**
 * Hard ceiling on `syncConcurrency`. Bounding worker count prevents excessive
 * in-flight file buffers in memory when callers pass large overrides.
 */
export const MAX_HOST_SYNC_CONCURRENCY = 32;

/**
 * Default environment variables merged into every created cloud sandbox spec.
 * Production uses the default Docker Cloud `shell` kit (Debian-managed Python
 * 3.14 with PEP 668 `EXTERNALLY-MANAGED`, running as non-root `agent`). Setting
 * `PIP_BREAK_SYSTEM_PACKAGES=1` lets `pip` install packages into the user site
 * instead of failing every Python repository with `externally-managed-environment`.
 */
export const DEFAULT_SANDBOX_ENV: Readonly<Record<string, string>> = Object.freeze({
  PIP_BREAK_SYSTEM_PACKAGES: "1",
});

/** Exact entry names that must never leave the host. */
const SENSITIVE_SYNC_NAMES = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".docker",
]);

/** Dotenv files (`.env`, `.env.local`, `.env.production`, ...). */
const DOTENV_SYNC_PATTERN = /^\.env(?:$|\.)/i;

/** Cryptographic key / certificate material by extension. */
const SENSITIVE_KEY_EXTENSION_PATTERN = /\.(?:pem|key|p12|pfx|jks|ppk)$/i;

/**
 * Broad word-segment pattern for credential/key material. Matches a segment
 * anywhere in the name delimited by a boundary, so `secrets.env`,
 * `aws-credentials.json` and `id_rsa.bak` are all caught.
 */
const CREDENTIAL_WORD_SEGMENT_PATTERN =
  /(?:^|[-_.])(?:credentials|secrets|private[-_.]?key|id_(?:rsa|ed25519|ecdsa|dsa))(?:$|[-_.])/i;

/**
 * Directory names built from a `secrets`/`credentials` word segment that are
 * treated as traversable source folders (e.g. `src/secrets/`). Credential
 * config files inside them are still filtered individually at file level.
 */
const SOURCE_SECRET_DIR_SEGMENT_PATTERN =
  /(?:^|[-_.])(?:credentials|secrets)(?:$|[-_.])/i;

/**
 * Common source/documentation code extensions. A credential-like *name* with
 * one of these extensions (e.g. `credentials.ts`, `secrets.py`,
 * `private-key.ts`) is legitimate source code, never a bare secret file.
 */
const SOURCE_DOC_EXTENSION_PATTERN =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|go|rs|java|kt|rb|php|cs|cpp|cc|c|h|hpp|md|mdx)$/i;

/**
 * True when a file or directory name matches the secret/credential denylist and
 * must not be mirrored into a sandbox.
 *
 * `isDirectory` lets a directory whose name is a `secrets`/`credentials` word
 * segment (e.g. `src/secrets/`) be traversed as source, while credential
 * *config* files inside it are still filtered per file at listing time. Other
 * credential/key-named directories remain blocked.
 */
export function isSensitiveSyncEntry(name: string, isDirectory = false): boolean {
  if (typeof name !== "string" || name.length === 0) return false;
  // Exact sensitive names and always-dangerous patterns apply to files and
  // directories alike.
  if (SENSITIVE_SYNC_NAMES.has(name)) return true;
  if (DOTENV_SYNC_PATTERN.test(name)) return true;
  if (SENSITIVE_KEY_EXTENSION_PATTERN.test(name)) return true;
  if (CREDENTIAL_WORD_SEGMENT_PATTERN.test(name)) {
    // Only `secrets`/`credentials` directories are traversable source folders;
    // their credential config files are still filtered individually. Other
    // credential/key-named directories (e.g. `id_rsa`, `private-key`) are
    // blocked outright so nested key material can never leak.
    if (isDirectory) return !SOURCE_SECRET_DIR_SEGMENT_PATTERN.test(name);
    // Source/doc files carrying a secret-like name are legitimate code.
    if (SOURCE_DOC_EXTENSION_PATTERN.test(name)) return false;
    return true;
  }
  return false;
}

/**
 * `O_NOFOLLOW` refuses to open a path whose final component is a symlink. It is
 * absent on some platforms, in which case `0` degrades to a plain read that the
 * descriptor realpath check still guards.
 */
const O_NOFOLLOW_FLAG =
  typeof (fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW === "number"
    ? (fs.constants as { O_NOFOLLOW: number }).O_NOFOLLOW
    : 0;

/**
 * `O_NONBLOCK` keeps `open` from blocking on a FIFO swapped in after listing,
 * so `fstatSync` can reject the non-regular file instead of hanging the event
 * loop forever. It is absent on some platforms, in which case `0` degrades to a
 * blocking open that the descriptor `fstatSync` check still guards.
 */
const O_NONBLOCK_FLAG =
  typeof (fs.constants as { O_NONBLOCK?: number }).O_NONBLOCK === "number"
    ? (fs.constants as { O_NONBLOCK: number }).O_NONBLOCK
    : 0;

/**
 * True when a path computed relative to the host worktree root escapes it.
 * Only an exact `..` segment, a `../` prefix, or an absolute path counts as an
 * escape: a legitimate root entry may start with two dots (e.g. `..foo`).
 */
function escapesBase(rel: string): boolean {
  return (
    rel === ".." ||
    rel.startsWith(".." + path.sep) ||
    rel.startsWith("../") ||
    path.isAbsolute(rel)
  );
}

/**
 * Rejects a listing whose entries collapse to the same sandbox path once
 * backslashes are normalized to `/`. Two distinct `entry.path` values that map
 * to one normalized path would silently overwrite each other in the sandbox, so
 * the collision fails the mirror loud. Exposed so the rule can be exercised
 * offline without a platform that allows backslashes in filenames.
 */
export function assertNoSandboxPathCollision(
  entries: Iterable<SyncFileEntry>
): void {
  const seen = new Map<string, string>();
  for (const entry of entries) {
    const norm = entry.path.replace(/\\/g, "/");
    const earlier = seen.get(norm);
    if (earlier !== undefined && earlier !== entry.path) {
      throw new SandboxSyncValidationError(
        "Normalized sandbox path collision",
        entry.path
      );
    }
    seen.set(norm, entry.path);
  }
}

/**
 * Host filesystem adapter for `syncIn`. It walks the host worktree rooted at
 * `root`, skipping symlinks and excluded build directories, and reads or writes
 * individual files by workspace-relative path. All path validation is delegated
 * to `syncIn`/`syncOut` so the security rules live in one place.
 */
export class FsHostWorktree implements HostWorktree {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  async listFiles(root?: string): Promise<SyncFileEntry[]> {
    const base = root ? path.resolve(this.root, root) : this.root;
    const entries: SyncFileEntry[] = [];
    this.walk(base, "", entries);
    return entries;
  }

  private walk(dir: string, relDir: string, out: SyncFileEntry[]): void {
    // Inside an already-validated existing worktree root, filesystem scan errors
    // must propagate cleanly: silently swallowing a failed readdir/lstat on an
    // unreadable subdirectory would make its files look deleted on the next
    // sync and wipe them from the sandbox.
    const dirents = fs.readdirSync(dir, { withFileTypes: true });
    for (const dirent of dirents) {
      const name = dirent.name;
      if (HOST_SYNC_EXCLUDED_DIRS.has(name)) continue;
      if (isSensitiveSyncEntry(name, dirent.isDirectory())) continue;
      const childRel = relDir ? `${relDir}/${name}` : name;
      // On POSIX a backslash is a legal filename character that the sandbox
      // path normalization would rewrite to `/`, silently colliding with a
      // different file. Reject it during the walk so such an entry never
      // reaches the mirror.
      if (process.platform !== "win32" && name.includes("\\")) {
        throw new SandboxSyncValidationError(
          "Backslashes are forbidden in POSIX filenames",
          childRel
        );
      }
      const abs = path.join(dir, name);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        this.walk(abs, childRel, out);
        continue;
      }
      if (!stat.isFile()) continue;
      out.push({
        path: childRel,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        mode: stat.mode & 0o777,
      });
    }
  }

  async readFile(
    relPath: string,
    maxBytes = MAX_SYNC_FILE_BYTES
  ): Promise<Uint8Array> {
    const realRoot = fs.realpathSync(this.root);
    const fullPath = path.resolve(this.root, relPath);
    // Lexical containment check first: a `..` clause must never escape the root.
    const lexicalRel = path.relative(this.root, fullPath);
    if (escapesBase(lexicalRel)) {
      throw new SandboxSyncValidationError(
        "Read path escapes the host worktree root",
        relPath
      );
    }

    let fd: number;
    try {
      fd = fs.openSync(
        fullPath,
        fs.constants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP" || code === "EMLINK") {
        // `O_NOFOLLOW` refused to traverse a symlink swapped in after listing.
        throw new SandboxSyncValidationError(
          "Symbolic links are forbidden",
          relPath
        );
      }
      throw err;
    }

    try {
      const fdStat = fs.fstatSync(fd);
      // Reject symlinks/non-regular files: only a real file may be uploaded.
      if (!fdStat.isFile()) {
        throw new SandboxSyncValidationError(
          "Symbolic links and non-regular files are forbidden",
          relPath
        );
      }

      // Confirm the opened descriptor really lives inside the worktree root.
      // Prefer the descriptor's real path; fall back to comparing device/inode
      // plus the resolved path. On any mismatch reject outright (never fall back
      // to a path-based read).
      let insideRoot = false;
      try {
        const fdReal = fs.realpathSync(`/proc/self/fd/${fd}`);
        const fdRel = path.relative(realRoot, fdReal);
        insideRoot = !escapesBase(fdRel);
      } catch {
        const pathStat = fs.lstatSync(fullPath);
        const realFull = fs.realpathSync(fullPath);
        const realRel = path.relative(realRoot, realFull);
        insideRoot =
          fdStat.dev === pathStat.dev &&
          fdStat.ino === pathStat.ino &&
          !escapesBase(realRel);
      }
      if (!insideRoot) {
        throw new SandboxSyncValidationError(
          "Read path escapes the host worktree root",
          relPath
        );
      }

      // Reject an oversized file BEFORE allocating its full buffer.
      if (fdStat.size > maxBytes) {
        throw new SandboxSyncValidationError(
          `File size ${fdStat.size} bytes exceeds maximum limit of ${maxBytes} bytes`,
          relPath
        );
      }

      // Read in chunks up to `maxBytes + 1` so growth after the stat is caught
      // instead of silently uploading more bytes than allowed.
      const limit = maxBytes + 1;
      const bufSize = Math.min(64 * 1024, limit);
      const buf = Buffer.allocUnsafe(bufSize);
      const chunks: Buffer[] = [];
      let total = 0;
      while (total < limit) {
        const want = Math.min(bufSize, limit - total);
        const read = fs.readSync(fd, buf, 0, want, null);
        if (read <= 0) break;
        chunks.push(Buffer.from(buf.subarray(0, read)));
        total += read;
      }
      if (total > maxBytes) {
        throw new SandboxSyncValidationError(
          `File size exceeds maximum limit of ${maxBytes} bytes`,
          relPath
        );
      }
      return new Uint8Array(Buffer.concat(chunks, total));
    } finally {
      fs.closeSync(fd);
    }
  }

  async writeFile(relPath: string, data: Uint8Array | string): Promise<void> {
    const abs = path.resolve(this.root, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
  }
}

/**
 * Recorded probe result used for Topology P-B enforcement. A probe "passes"
 * only when its outcome is a recognized pass token.
 */
export interface ProbeRecord {
  readonly id: string;
  readonly passed?: unknown;
  readonly outcome?: unknown;
  readonly raw?: unknown;
}

export type ProbeResultLookup =
  | Record<string, unknown>
  | Map<string, unknown>
  | Array<{ id: string; [key: string]: unknown }>;

const PASS_TOKENS = new Set(["pass", "passed", "ok", "success", "true"]);

function valuePassed(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    return PASS_TOKENS.has(val.trim().toLowerCase());
  }
  if (typeof val === "object") {
    const rec = val as Record<string, unknown>;
    if ("passed" in rec) return valuePassed(rec.passed);
    if ("outcome" in rec) return valuePassed(rec.outcome);
  }
  return false;
}

function lookupProbe(results: ProbeResultLookup | undefined, id: string): unknown {
  if (!results) return undefined;
  if (results instanceof Map) {
    return results.get(id) ?? results.get(id.toUpperCase()) ?? results.get(id.toLowerCase());
  }
  if (Array.isArray(results)) {
    return results.find(
      (e) => e && typeof e === "object" && String(e.id).toUpperCase() === id.toUpperCase()
    );
  }
  const rec = results as Record<string, unknown>;
  return rec[id] ?? rec[id.toUpperCase()] ?? rec[id.toLowerCase()];
}

/**
 * Error thrown when Topology P-B is violated: kiro-cli or Necromancer may not
 * run inside a cloud sandbox, and P10/P11 must have a recorded pass.
 */
/** Thrown when the sandbox a create returned was destroyed while the create was in flight. */
export class SandboxDestroyedDuringCreateError extends Error {
  readonly ok = false as const;
  readonly code = "SANDBOX_DESTROYED_DURING_CREATE" as const;
  readonly sandboxId: string;

  constructor(sandboxId: string) {
    super(`Sandbox '${sandboxId}' was destroyed while it was being created; create it again`);
    this.name = "SandboxDestroyedDuringCreateError";
    this.sandboxId = sandboxId;
    Object.setPrototypeOf(this, SandboxDestroyedDuringCreateError.prototype);
  }
}

export class TopologyViolationError extends Error {
  readonly ok = false as const;
  readonly code = "TOPOLOGY_P_B_VIOLATION" as const;
  readonly missingProbes: string[];

  constructor(message: string, missingProbes: string[] = []) {
    super(message);
    this.name = "TopologyViolationError";
    this.missingProbes = missingProbes;
    Object.setPrototypeOf(this, TopologyViolationError.prototype);
  }
}

/** Error thrown when a command is not a non-empty argv array. */
export class ArgvValidationError extends Error {
  readonly ok = false as const;
  readonly code = "ARGV_VALIDATION_ERROR" as const;

  constructor(message: string) {
    super(message);
    this.name = "ArgvValidationError";
    Object.setPrototypeOf(this, ArgvValidationError.prototype);
  }
}

/** Error thrown when a root/uid 0 user is requested. */
export class RootUserRejectedError extends Error {
  readonly ok = false as const;
  readonly code = "ROOT_USER_REJECTED" as const;

  constructor(message = "User ID 0 (root) is forbidden") {
    super(message);
    this.name = "RootUserRejectedError";
    Object.setPrototypeOf(this, RootUserRejectedError.prototype);
  }
}

/**
 * A single sequenced output chunk produced by an exec.
 */
export interface CloudExecChunk {
  readonly seq: number;
  readonly stream: "stdout" | "stderr" | "merged";
  readonly data: string;
  readonly at: number;
}

/** Result of a cloud exec, including the P16 separateStderr flag. */
export interface CloudExecOutcome {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly oomKilled: boolean;
  readonly separateStderr: boolean;
  readonly chunks: CloudExecChunk[];
  readonly stdoutTail: string;
  readonly stderrTail: string;
  readonly logRef: string;
  /** True when stdout/stderr were truncated or the run was incomplete. */
  readonly truncated?: boolean;
}

/**
 * Shared pre-exec guard. Enforces Topology P-B (no kiro-cli / Necromancer
 * inside a cloud sandbox) and the secret env denylist. Passed into every
 * DockerCloudSandbox so exec, run and execWithIdempotency all enforce it
 * before touching the transport.
 */
export type ExecGuard = (req: ExecRequest) => void;

/**
 * Transport/client adapter for Docker Cloud. Injected so offline tests never
 * touch the network or real credentials.
 */
export interface DockerCloudClient {
  /**
   * Provisions a sandbox and returns its id. The adapter MUST persist
   * `spec.labels` on the remote sandbox so a later label-filtered lookup
   * (e.g. by `git-graveyard.idempotency-key`) can re-attach it after a restart.
   */
  createSandbox(spec: SandboxSpec): Promise<{ id: string }>;
  /** Re-attaches an existing sandbox by id, or undefined if not found. */
  getSandbox(id: string): Promise<{ id: string; labels?: Record<string, string> } | undefined>;
  /** Lists sandboxes filtered by labels. */
  listSandboxes(labels?: Record<string, string>): Promise<Array<{ id: string; labels?: Record<string, string> }>>;
  /** Destroys a sandbox by id. */
  destroySandbox(id: string): Promise<void>;
  /** Runs a command (argv only) and returns the full outcome. */
  exec(
    id: string,
    argv: string[],
    options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; maxOutputBytes?: number }
  ): Promise<CloudExecOutcome>;
  /** Reads a file from the sandbox by relative path. */
  readFile(id: string, path: string): Promise<Uint8Array | string>;
  /** Writes a file into the sandbox by relative path. */
  writeFile(
    id: string,
    path: string,
    data: Uint8Array | string,
    options?: { mode?: number }
  ): Promise<void>;
  /** Removes a file from the sandbox by relative path, if supported. */
  removeFile?(id: string, path: string): Promise<void>;
  /** Lists sandbox file entries under an optional root. */
  listFiles(id: string, root?: string): Promise<SyncFileEntry[]>;
  /** Exports sandbox logs. */
  exportLogs(id: string): Promise<void>;
}

export interface DockerCloudSandboxBackendOptions {
  /** Injected transport/client adapter. */
  client: DockerCloudClient;
  /** Recorded probe results for Topology P-B enforcement (P10, P11, P16). */
  probes?: ProbeResultLookup;
  /** Network policy used to build the default-deny egress spec. */
  networkPolicy?: RunNetworkPolicy;
  /** Default labels applied to created sandboxes. */
  labels?: Record<string, string>;
  /**
   * Override for the host-sync timeout (ms). Defaults to
   * `DEFAULT_HOST_SYNC_TIMEOUT_MS`; tests use a small value.
   */
  syncTimeoutMs?: number;
  /**
   * Maximum concurrent file uploads during a host -> sandbox sync step.
   * Defaults to `DEFAULT_HOST_SYNC_CONCURRENCY` and is clamped to
   * `MAX_HOST_SYNC_CONCURRENCY`.
   */
  syncConcurrency?: number;
}
/**
 * Validates that a command payload is a non-empty argv array of non-empty
 * strings. Rejects shell strings (including `sh -c ...` raw strings).
 */
export function assertArgvArray(payload: unknown): asserts payload is string[] {
  if (typeof payload === "string") {
    throw new ArgvValidationError(
      "Command must be an argv array, not a shell string"
    );
  }
  if (!Array.isArray(payload) || payload.length === 0) {
    throw new ArgvValidationError("Command argv must be a non-empty array of strings");
  }
  for (const arg of payload) {
    if (typeof arg !== "string" || arg.trim().length === 0) {
      throw new ArgvValidationError("Command argv elements must be non-empty strings");
    }
  }
}

/**
 * Rewrites a leading bare `"python"` executable to `"python3"` when running
 * on the default Docker Cloud `shell` kit (i.e. no explicit custom `image` is
 * set). Production's `shell` kit is Debian with `python3` only, so an exec of
 * `python` is rejected with HTTP 400 `invalidArgument`.
 *
 * Leaves `python3`, `python2`, `python3.x`, explicit paths like
 * `/usr/bin/python`, other executables like `pip`, and any command targeting an
 * explicit custom `image` untouched.
 */
export function normalizeKitArgv(
  argv: readonly string[],
  image?: string
): string[] {
  const hasExplicitImage = typeof image === "string" && image.trim().length > 0;
  if (!hasExplicitImage && argv[0] === "python") {
    return ["python3", ...argv.slice(1)];
  }
  return [...argv];
}

/**
 * A Docker Cloud sandbox. Commands run strictly as argv arrays; root/uid 0 is
 * rejected. When probe P16 reports unseparated stderr, the merged stream is
 * exposed via separateStderr: false.
 */
export class DockerCloudSandbox implements Sandbox {
  readonly id: string;
  readonly labels: Record<string, string>;
  private state: "running" | "stopped" | "destroyed" = "running";
  private seqCounter = 0;

  constructor(
    id: string,
    private readonly client: DockerCloudClient,
    private readonly spec: SandboxSpec,
    private readonly separateStderr: boolean,
    labels?: Record<string, string>,
    private readonly guard?: ExecGuard,
    private readonly beforeExec?: (id: string) => Promise<void>,
    private readonly mapCwd?: (id: string, cwd?: string) => string | undefined
  ) {
    this.id = id;
    this.labels = { ...(labels ?? spec.labels ?? {}) };
  }

  private assertActive(): void {
    if (this.state === "destroyed") {
      throw new Error(`Sandbox '${this.id}' has been destroyed`);
    }
  }

  private rejectRoot(user: unknown): void {
    if (isRootUser(user)) {
      throw new RootUserRejectedError();
    }
  }

  async exec(req: ExecRequest): Promise<ExecProcess> {
    this.assertActive();
    validateExecRequest(req);
    const argv = req.argv;
    assertArgvArray(argv);
    this.rejectRoot((req as Record<string, unknown>).user);
    this.rejectRoot((req as Record<string, unknown>).uid);
    this.guard?.(req);
    // Mirror any host-side edits into the sandbox before running.
    await this.beforeExec?.(this.id);

    const cwd = this.mapCwd ? this.mapCwd(this.id, req.cwd) : req.cwd;
    const outcome = await this.client.exec(
      this.id,
      normalizeKitArgv(argv, this.spec.image),
      {
        cwd,
        env: req.env,
        timeoutMs: req.timeoutMs,
        maxOutputBytes: req.maxOutputBytes,
      }
    );

    const chunks: ExecChunk[] = outcome.chunks.map((c) => ({
      seq: c.seq,
      stream: this.separateStderr ? c.stream : "merged",
      data: c.data,
      at: c.at,
    }));

    const self = this;
    const process: ExecProcess = {
      seq: 0,
      output: (async function* () {
        for (const chunk of chunks) {
          yield chunk;
        }
      })(),
      async wait() {
        return {
          exitCode: outcome.exitCode,
          timedOut: outcome.timedOut,
          oomKilled: outcome.oomKilled,
        };
      },
    };
    void self;
    return process;
  }

  async run(req: ExecRequest): Promise<ExecResult> {
    this.assertActive();
    validateExecRequest(req);
    const argv = req.argv;
    assertArgvArray(argv);
    this.rejectRoot((req as Record<string, unknown>).user);
    this.rejectRoot((req as Record<string, unknown>).uid);
    this.guard?.(req);
    // Mirror any host-side edits into the sandbox before running.
    await this.beforeExec?.(this.id);

    const cwd = this.mapCwd ? this.mapCwd(this.id, req.cwd) : req.cwd;
    const outcome = await this.client.exec(
      this.id,
      normalizeKitArgv(argv, this.spec.image),
      {
        cwd,
        env: req.env,
        timeoutMs: req.timeoutMs,
        maxOutputBytes: req.maxOutputBytes,
      }
    );

    const result: ExecResult & { separateStderr: boolean } = {
      logRef: outcome.logRef,
      oomKilled: outcome.oomKilled,
      timedOut: outcome.timedOut,
      exitCode: outcome.exitCode,
      stdoutTail: outcome.stdoutTail,
      stderrTail: outcome.stderrTail,
      truncated: Boolean(outcome.truncated),
      separateStderr: this.separateStderr,
    };
    return result;
  }

  async wait(): Promise<{ exitCode: number | null; signal?: string; timedOut?: boolean; oomKilled?: boolean }> {
    this.assertActive();
    // The cloud client exec already completed; wait reports the recorded state.
    return { exitCode: null, timedOut: false, oomKilled: false };
  }

  async stop(): Promise<void> {
    this.assertActive();
    this.state = "stopped";
  }

  async destroy(): Promise<void> {
    if (this.state === "destroyed") return;
    await this.client.destroySandbox(this.id);
    this.state = "destroyed";
  }

  /** Prohibits snapshot creation. */
  async snapshot(_id?: string): Promise<never> {
    throw new SpecValidationError(
      "Snapshot creation is prohibited (Requirement 21.16, 43.18)"
    );
  }
}
/**
 * DockerCloudSandboxBackend: production ExecutionBackend under Topology P-B.
 *
 * Workspace sync is host-authoritative and single-direction (Topology P-B): the
 * host git worktree is the source of truth for edits. `syncIn` mirrors host
 * worktree changes into the sandbox `/workspace` before each execution, while
 * source edits themselves are made on the host via gateway tools. Sandbox-side
 * modifications to tracked files are intentionally overwritten by host state
 * and are never synced back to the host.
 */
export class DockerCloudSandboxBackend implements ExecutionBackend {
  readonly kind: BackendKind = "docker-cloud-sandbox";
  readonly options: DockerCloudSandboxBackendOptions;

  private readonly sandboxesById = new Map<string, DockerCloudSandbox>();
  private readonly sandboxesByIdempotencyKey = new Map<
    string,
    DockerCloudSandbox | Promise<DockerCloudSandbox>
  >();
  /** Ids destroyed in this process; never re-attached or cached again. */
  private readonly destroyedIds = new Set<string>();
  /** In-flight destroy count per id; while above zero, create(), attach() and get() treat the id as destroyed. */
  private readonly destroyingIds = new Map<string, number>();
  /** Exec idempotency keys (`sandboxId:idempotencyKey`) mapped to in-flight outcomes. */
  private readonly execIdempotency = new Map<string, Promise<CloudExecOutcome>>();
  /** Shared Topology P-B + env denylist guard enforced on every exec path. */
  private readonly execGuard: ExecGuard;
  /**
   * Host worktree roots keyed by sandbox id. When a create carries an existing
   * `workspace.hostPath`, its files are mirrored into the sandbox on create and
   * before every exec so host edits under Topology P-B stay authoritative.
   */
  private readonly hostWorktrees = new Map<string, string>();
  /** Per-sandbox serialization chain so concurrent syncs never interleave. */
  private readonly syncChains = new Map<string, Promise<void>>();
  /**
   * Last synced (size, mtimeMs, content hash) per sandbox id and
   * workspace-relative path. The hash catches content changes that preserve
   * both size and mtime (e.g. `cp -p` / `tar`).
   */
  private readonly syncedFileStates = new Map<
    string,
    Map<string, { size: number; mtimeMs: number; hash: string; mode?: number }>
  >();
  /**
   * Paths whose upload/removal may not have completed when a sync step failed or
   * timed out. On the next sync they are forcibly re-offered (upload or remove)
   * even when their local metadata is unchanged, so a partially-completed mirror
   * always converges.
   */
  private readonly dirtyPaths = new Map<string, Set<string>>();
  /** Timeout applied to a single host -> sandbox mirror step. */
  private readonly syncTimeoutMs: number;
  /** Bounded worker-pool size for host -> sandbox file uploads. */
  private readonly syncConcurrency: number;

  constructor(options: DockerCloudSandboxBackendOptions) {
    if (!options || !options.client) {
      throw new SpecValidationError("DockerCloudSandboxBackend requires a client adapter");
    }
    this.options = options;
    this.syncTimeoutMs = options.syncTimeoutMs ?? DEFAULT_HOST_SYNC_TIMEOUT_MS;
    this.syncConcurrency =
      typeof options.syncConcurrency === "number" &&
      Number.isFinite(options.syncConcurrency) &&
      options.syncConcurrency >= 1
        ? Math.min(Math.floor(options.syncConcurrency), MAX_HOST_SYNC_CONCURRENCY)
        : DEFAULT_HOST_SYNC_CONCURRENCY;
    this.execGuard = this.buildExecGuard();
  }

  /**
   * Builds the shared pre-exec guard: Topology P-B plus the secret env
   * denylist. Used by exec, run and execWithIdempotency.
   */
  private buildExecGuard(): ExecGuard {
    return (req: ExecRequest): void => {
      this.enforceTopologyPB(req.argv);
      if (req.env && typeof req.env === "object") {
        for (const [k, v] of Object.entries(req.env)) {
          if (isForbiddenEnvName(k)) {
            throw new SpecValidationError(
              `Environment variable name '${k}' matches secret denylist`
            );
          }
          if (isForbiddenEnvValue(v)) {
            throw new SpecValidationError(
              `Environment variable '${k}' value matches secret pattern`
            );
          }
        }
      }
    };
  }

  /** Returns whether P10 and P11 both have a recorded pass. */
  private topologyProbesPass(): { ok: boolean; missing: string[] } {
    const probes = this.options.probes;
    const missing: string[] = [];
    for (const id of ["P10", "P11"]) {
      if (!valuePassed(lookupProbe(probes, id))) {
        missing.push(id);
      }
    }
    return { ok: missing.length === 0, missing };
  }

  /**
   * Enforces Topology P-B. kiro-cli and Necromancer may never run inside a
   * cloud sandbox; when P10/P11 lack a recorded pass, any attempt to launch
   * kiro-cli or Necromancer is rejected.
   */
  private enforceTopologyPB(argv: string[]): void {
    const joined = argv.join(" ");
    const mentionsKiro = /\bkiro-cli\b/.test(joined) || argv.some((a) => a === "kiro-cli");
    const mentionsNecromancer = /necromancer/i.test(joined);
    if (mentionsKiro || mentionsNecromancer) {
      const { ok, missing } = this.topologyProbesPass();
      if (!ok) {
        throw new TopologyViolationError(
          `Topology P-B requires recorded passes for probes ${missing.join(", ")} before launching kiro-cli/Necromancer inside a cloud sandbox`,
          missing
        );
      }
      throw new TopologyViolationError(
        "Topology P-B: kiro-cli and Necromancer must run on the production host, never inside a cloud sandbox",
        []
      );
    }
  }

  private get separateStderr(): boolean {
    // P16 default: when not recorded as passed, treat stderr as unseparated.
    return valuePassed(lookupProbe(this.options.probes, "P16"));
  }

  /**
   * Records the host worktree for a sandbox when the create carried an existing
   * `workspace.hostPath` directory on the local host. A non-existent synthetic
   * path (e.g. an offline test's "/host/worktree") is ignored.
   */
  private rememberHostWorktree(spec: SandboxSpec, id: string): void {
    const workspace = spec.workspace;
    if (
      !workspace ||
      typeof workspace !== "object" ||
      workspace.mode !== "bind" ||
      typeof workspace.hostPath !== "string"
    ) {
      return;
    }
    const hostPath = workspace.hostPath;
    try {
      if (fs.existsSync(hostPath) && fs.statSync(hostPath).isDirectory()) {
        this.hostWorktrees.set(id, hostPath);
      }
    } catch {
      // Ignore unreadable host paths; no automatic sync occurs.
    }
  }

  /** Builds a sync transport backed by the client for a sandbox id. */
  private transportFor(id: string): SyncTransport {
    return {
      readSandboxFile: (relPath: string) =>
        this.options.client.readFile(id, relPath),
      writeSandboxFile: (
        relPath: string,
        data: Uint8Array | string,
        options?: { mode?: number }
      ) =>
        options?.mode !== undefined
          ? this.options.client.writeFile(id, relPath, data, {
              mode: options.mode,
            })
          : this.options.client.writeFile(id, relPath, data),
      listSandboxFiles: (root?: string) =>
        this.options.client.listFiles(id, root),
    };
  }

  /**
   * Mirrors the host worktree into the sandbox via `syncIn`. Syncs for one id
   * are serialized so concurrent runs never interleave their uploads. A run is
   * fail-loud: rejected paths or transport failures reject the returned promise
   * so the caller never proceeds on a partial mirror.
   *
   * A timeout rejects the caller immediately, but the per-id chain barrier is
   * held open until the underlying mirror step actually settles, so a stalled
   * step from one attempt can never overlap the next sync.
   */
  private async syncHostWorktree(id: string): Promise<void> {
    const hostPath = this.hostWorktrees.get(id);
    if (!hostPath) return;

    const previous = this.syncChains.get(id) ?? Promise.resolve();

    // Register this caller's barrier SYNCHRONOUSLY, before the first `await`, so
    // two concurrent callers launched before either awaits chain strictly rather
    // than both reading the same `previous`.
    let markSettled!: () => void;
    const ourBarrier = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    this.syncChains.set(id, ourBarrier);

    const clearBarrier = (): void => {
      markSettled();
      if (this.syncChains.get(id) === ourBarrier) {
        this.syncChains.delete(id);
      }
    };

    try {
      // Bound the wait on any earlier step: a stalled earlier barrier must not
      // block this caller past the sync timeout.
      await this.waitForPreviousWithTimeout(previous);
    } catch (err) {
      // Timed out waiting on an earlier stalled barrier: do NOT start a sync and
      // do NOT release our barrier early. Release it only after the stalled
      // predecessor settles, so a later timed-out waiter never overlaps it.
      void previous
        .catch(() => {})
        .finally(() => {
          clearBarrier();
        });
      throw err;
    }

    // Runs the mirror step; `clearBarrier` is invoked exactly once when the step
    // has truly settled (or immediately when no step was started).
    await this.performHostSync(id, hostPath, clearBarrier);
  }

  /**
   * Awaits an earlier sync barrier, but never longer than `this.syncTimeoutMs`.
   * A stalled earlier step rejects this caller promptly so it neither overlaps
   * the in-flight step nor releases its barrier early. The timer is always
   * cleared.
   */
  private async waitForPreviousWithTimeout(previous: Promise<void>): Promise<void> {
    const settled = previous.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `Host worktree sync timed out after ${this.syncTimeoutMs}ms`
            )
          );
        }, this.syncTimeoutMs);
        timer.unref?.();
      });
      await Promise.race([settled, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Performs a single incremental host -> sandbox mirror. Only new or changed
   * files are uploaded; files removed on the host are deleted from the sandbox.
   * A per-file content hash catches edits that preserve size and mtime, and the
   * (size, mtimeMs, hash) snapshot is committed only after the upload and the
   * deletions both succeed. Paths touched by a failed/timed-out step are
   * remembered as dirty and re-offered on the next sync.
   *
   * `onStepSettled` is invoked exactly once, when the underlying mirror step has
   * truly finished (or immediately when no step was started), so the caller's
   * serialization barrier is never released while a step is still in flight.
   */
  private async performHostSync(
    id: string,
    hostPath: string,
    onStepSettled: () => void
  ): Promise<void> {
    let stepStarted = false;
    try {
      // A registered host root that disappeared mid-run must block the run
      // (fail loud) rather than silently skipping the mirror. `statSync` throws
      // when the path is missing or unreadable.
      if (!fs.statSync(hostPath).isDirectory()) {
        throw new Error(`Host worktree root '${hostPath}' is not a directory`);
      }

      const host = new FsHostWorktree(hostPath);
      const allEntries = await host.listFiles();
      const previous = this.syncedFileStates.get(id) ?? new Map();
      const dirty = this.dirtyPaths.get(id) ?? new Set<string>();

      // Every entry must clear the build-output filter BEFORE validation: a
      // large ignored artifact (e.g. `Dist/bundle.bin`) is skipped exactly like
      // `syncIn` would, never failing the size check on its way out.
      const currentEntries: SyncFileEntry[] = [];
      for (const entry of allEntries) {
        if (isBuildOutputExcluded(entry.path)) continue;
        currentEntries.push(entry);
      }

      // Two distinct host paths that collapse to one sandbox path (a backslash
      // normalized to `/`) would overwrite each other in the sandbox. Fail the
      // whole mirror loud instead.
      assertNoSandboxPathCollision(currentEntries);

      // Fail loud before any upload: every remaining entry must be sync-safe.
      // An invalid, symlinked, or oversized entry is rejected here, never read.
      for (const entry of currentEntries) {
        validateSyncPathOrThrow(entry.path);
        validateSyncFileOrThrow(entry);
      }

      const currentPaths = new Set<string>();
      for (const entry of currentEntries) currentPaths.add(entry.path);

      const nextStates = new Map<
        string,
        { size: number; mtimeMs: number; hash: string; mode?: number }
      >();

      const removed: string[] = [];
      for (const relPath of previous.keys()) {
        if (!currentPaths.has(relPath)) removed.push(relPath);
      }
      // A dirty path that no longer exists on the host must still be removed
      // from the sandbox, even if a partial step already dropped it from the
      // committed state map.
      for (const relPath of dirty) {
        if (!currentPaths.has(relPath) && !removed.includes(relPath)) {
          removed.push(relPath);
        }
      }

      // File -> directory conflict resolution: when a previously synced file is
      // now a parent directory of newly added nested files (e.g. a `src` file
      // replaced by `src/main.ts`), the parent must be removed before its
      // children are uploaded.
      const conflictParents = new Set<string>();
      for (const entry of currentEntries) {
        const relPath = entry.path;
        let slash = relPath.lastIndexOf("/");
        while (slash > 0) {
          const parent = relPath.slice(0, slash);
          if (removed.includes(parent)) conflictParents.add(parent);
          slash = relPath.lastIndexOf("/", slash - 1);
        }
      }
      const removedAfterUpload = removed.filter(
        (relPath) => !conflictParents.has(relPath)
      );

      // Every path the step actually attempted, so a failed or timed-out step
      // marks only the paths that may be half-done for the next sync to retry.
      const touchedPaths = new Set<string>();

      const step = async (): Promise<void> => {
        const removeFile = this.options.client.removeFile;
        // Remove conflicting parent files first so their children can be
        // created as directories.
        for (const parent of conflictParents) {
          if (removeFile) {
            touchedPaths.add(parent);
            await removeFile.call(this.options.client, id, parent);
          }
        }
        // Upload up to `this.syncConcurrency` changed/new/dirty files in
        // parallel. Each file's bytes are read ONCE, hashed, and offered to
        // `syncIn` through a 1-entry worktree whose readFile returns those
        // exact bytes, so peak extra memory is bounded to at most
        // `this.syncConcurrency` files in flight and the recorded SHA-256
        // always matches what is written.
        let nextIdx = 0;
        let hasError = false;
        let firstError: unknown;
        // Serialize only the initial upload per uncreated parent/ancestor
        // directory so concurrent `writeFile` calls never race on remote
        // `mkdir` for the same directory. Once the first file in a directory
        // lands, sibling uploads run at full `this.syncConcurrency`.
        const createdDirs = new Set<string>();
        const dirInFlight = new Map<string, Promise<void>>();
        const ancestorsFor = (relPath: string): string[] => {
          const normalized = relPath.replace(/\\/g, "/");
          const dir = path.posix.dirname(normalized);
          if (!dir || dir === ".") return [];
          const parts = dir.split("/").filter(Boolean);
          const out: string[] = [];
          for (let i = 0; i < parts.length; i += 1) {
            out.push(parts.slice(0, i + 1).join("/"));
          }
          return out;
        };
        const workerCount = Math.min(this.syncConcurrency, currentEntries.length);
        const uploadWorker = async (): Promise<void> => {
          while (!hasError) {
            const idx = nextIdx;
            if (idx >= currentEntries.length) return;
            nextIdx += 1;
            const entry = currentEntries[idx];
            const relPath = entry.path;
            const size = typeof entry.size === "number" ? entry.size : 0;
            const mtimeMs = typeof entry.mtimeMs === "number" ? entry.mtimeMs : 0;
            try {
              const bytes = await host.readFile(relPath);
              const hash = crypto
                .createHash("sha256")
                .update(Buffer.from(bytes))
                .digest("hex");
              const mode =
                typeof entry.mode === "number" ? entry.mode & 0o777 : undefined;
              const recorded = previous.get(relPath);
              // A path left dirty by a failed earlier step is always re-offered,
              // even when its hash did not change since that attempt. A POSIX mode
              // change (e.g. a host `chmod +x`) also forces a re-upload even when
              // the bytes are byte-for-byte identical.
              if (
                !recorded ||
                recorded.hash !== hash ||
                recorded.mode !== mode ||
                dirty.has(relPath)
              ) {
                const ancestors = ancestorsFor(relPath);
                let claimedDirs: string[] = [];
                let resolveDirs: (() => void) | undefined;
                if (ancestors.length > 0) {
                  while (!hasError) {
                    const blocker = ancestors
                      .map((dir) => dirInFlight.get(dir))
                      .find((p): p is Promise<void> => p !== undefined);
                    if (blocker) {
                      await blocker;
                      continue;
                    }
                    claimedDirs = ancestors.filter((dir) => !createdDirs.has(dir));
                    if (claimedDirs.length > 0) {
                      const gate = new Promise<void>((res) => {
                        resolveDirs = res;
                      });
                      for (const dir of claimedDirs) {
                        dirInFlight.set(dir, gate);
                      }
                    }
                    break;
                  }
                  if (hasError) return;
                }
                try {
                  touchedPaths.add(relPath);
                  const single: HostWorktree = {
                    root: host.root,
                    listFiles: async () => [{ ...entry, size, mtimeMs }],
                    readFile: async () => bytes,
                    writeFile: (innerRel: string, data: Uint8Array | string) =>
                      host.writeFile(innerRel, data),
                  };
                  const result = await syncIn(single, this.transportFor(id));
                  if (!result.ok) {
                    const detail = result.rejected
                      .map((r) => `${r.path}: ${r.reason}`)
                      .join("; ");
                    throw new Error(
                      `Host worktree sync rejected ${result.rejected.length} path(s): ${detail}`
                    );
                  }
                  for (const dir of claimedDirs) {
                    createdDirs.add(dir);
                  }
                } finally {
                  if (claimedDirs.length > 0) {
                    for (const dir of claimedDirs) {
                      dirInFlight.delete(dir);
                    }
                    resolveDirs?.();
                  }
                }
              }
              nextStates.set(relPath, { size, mtimeMs, hash, mode });
            } catch (err) {
              if (!hasError) {
                hasError = true;
                firstError = err;
              }
              return;
            }
          }
        };
        if (workerCount > 0) {
          await Promise.all(
            Array.from({ length: workerCount }, () => uploadWorker())
          );
        }
        if (hasError) {
          throw firstError;
        }
        for (const relPath of removedAfterUpload) {
          if (removeFile) {
            touchedPaths.add(relPath);
            await removeFile.call(this.options.client, id, relPath);
          }
        }
      };

      // Flush every path the step has attempted so far into the committed dirty
      // set. A sandbox destroyed or being destroyed mid-flight is gone for good,
      // so its sync state is never re-recorded.
      let attemptFailed = false;
      const mergeTouchedIntoDirty = (): void => {
        if (this.destroyedIds.has(id) || this.destroyingIds.has(id)) return;
        const pending = this.dirtyPaths.get(id) ?? new Set<string>();
        for (const relPath of touchedPaths) pending.add(relPath);
        this.dirtyPaths.set(id, pending);
      };

      const stepPromise = step();
      stepStarted = true;
      // Release the barrier only when the step itself settles, not when the
      // timeout rejects this attempt. If this attempt already failed/timed out,
      // a background step that keeps running can touch MORE paths after the
      // catch below has run; flush those extra paths before unblocking the next
      // queued sync so none are silently dropped.
      void stepPromise
        .catch(() => {})
        .finally(() => {
          if (attemptFailed) {
            mergeTouchedIntoDirty();
          }
          onStepSettled();
        });

      try {
        await this.withHostSyncTimeout(stepPromise);
      } catch (err) {
        // The step failed or timed out (possibly after a partial upload or
        // delete): remember every path it touched so the next sync re-does them.
        attemptFailed = true;
        mergeTouchedIntoDirty();
        throw err;
      }
      // Never commit sync state for a sandbox destroyed while the step ran.
      if (!this.destroyedIds.has(id) && !this.destroyingIds.has(id)) {
        this.syncedFileStates.set(id, nextStates);
        this.dirtyPaths.delete(id);
      }
    } finally {
      // No step ran (missing host dir or a pre-step failure): release the
      // barrier immediately so the next sync is never blocked forever.
      if (!stepStarted) onStepSettled();
    }
  }

  /**
   * Races an already-started sync step against the configured timeout and always
   * clears the timer so a stalled remote filesystem cannot hang a run.
   */
  private async withHostSyncTimeout(step: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `Host worktree sync timed out after ${this.syncTimeoutMs}ms`
            )
          );
        }, this.syncTimeoutMs);
        timer.unref?.();
      });
      await Promise.race([step, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }


  async create(spec: SandboxSpec): Promise<DockerCloudSandbox> {
    if (!spec || typeof spec !== "object") {
      throw new SpecValidationError("SandboxSpec must be an object");
    }
    if (!spec.idempotencyKey || typeof spec.idempotencyKey !== "string") {
      throw new SpecValidationError("idempotencyKey is required");
    }

    // Idempotency: return the existing (or in-flight) sandbox for a repeated
    // create. The map may hold a pending promise so concurrent callers share
    // a single provisioning attempt.
    const existing = this.sandboxesByIdempotencyKey.get(spec.idempotencyKey);
    if (existing) {
      return await existing;
    }

    // Reject root/uid 0 in the spec.
    const rawSpec = spec as Record<string, unknown>;
    if (
      isRootUser(rawSpec.user) ||
      isRootUser(rawSpec.uid) ||
      isRootUser(rawSpec.userId)
    ) {
      throw new RootUserRejectedError();
    }

    // Full spec validation: secrets, ports, denylisted env, shell strings.
    validateSandboxSpec(spec);

    // Default-deny egress with explicit allowlist.
    const network = spec.network ?? buildSandboxNetworkSpec(this.options.networkPolicy);
    if (!network || network.default !== "deny") {
      throw new SpecValidationError(
        "SandboxSpec network must default to deny with an explicit allowlist"
      );
    }

    // The client must receive the resolved default-deny network and default
    // sandbox environment, not the raw spec, or egress would be unrestricted
    // whenever spec.network was omitted and PEP 668 would block pip installs.
    const resolvedSpec: SandboxSpec = {
      ...spec,
      network,
      env: { ...DEFAULT_SANDBOX_ENV, ...(spec.env ?? {}) },
    };

    // Store the in-flight promise before the first await so concurrent creates
    // with the same key share one sandbox instead of provisioning twice.
    const pending = this.provision(spec.idempotencyKey, resolvedSpec, spec);
    this.sandboxesByIdempotencyKey.set(spec.idempotencyKey, pending);
    try {
      return await pending;
    } catch (err) {
      // A failed create or initial sync must never leave a cached entry behind:
      // drop the idempotency key so a retry provisions cleanly.
      this.sandboxesByIdempotencyKey.delete(spec.idempotencyKey);
      throw err;
    }
  }

  /**
   * Re-attaches an existing sandbox (from a previous process) or provisions a
   * new one. On a local miss the client is queried by idempotency-key label so
   * a restart does not create a duplicate sandbox.
   */
  private async provision(
    idempotencyKey: string,
    resolvedSpec: SandboxSpec,
    spec: SandboxSpec
  ): Promise<DockerCloudSandbox> {
    // Build the merged labels before contacting the client so the adapter can
    // persist them on the remote sandbox. Backend defaults come first, this
    // create's own labels override them, and the reserved `git-graveyard.*`
    // keys are written last so neither can override them.
    const labels: Record<string, string> = {
      ...(this.options.labels ?? {}),
      ...(spec.labels ?? {}),
      "git-graveyard.managed": "true",
      "git-graveyard.idempotency-key": idempotencyKey,
    };
    const specWithLabels: SandboxSpec & { imageSource?: "registry" | "managed" } = {
      ...resolvedSpec,
      labels,
    };
    // A Docker Cloud Sandboxes server-managed image id (`images/tmpl_<id>`) must
    // be forwarded as an `imageSource: "managed"` sandbox so every caller
    // (ExhumerHarness, TaskDispatcher, FinalCheck) provisions the custom
    // template instead of routing it through the OCI `imageRef` path. An
    // explicit caller `imageSource` is always honoured.
    if (
      typeof specWithLabels.image === "string" &&
      /^images\/tmpl_[a-z0-9]+$/i.test(specWithLabels.image) &&
      !specWithLabels.imageSource
    ) {
      specWithLabels.imageSource = "managed";
    }

    const matches = await this.options.client.listSandboxes({
      "git-graveyard.idempotency-key": idempotencyKey,
    });
    // The client is not required to honour the label filter, so only a sandbox
    // that actually carries this idempotency key may be re-attached; anything
    // else would hand this run another run's sandbox. A sandbox destroyed while
    // this list was in flight must not be cached or returned.
    const match = matches.find(
      (s) =>
        s.labels?.["git-graveyard.idempotency-key"] === idempotencyKey &&
        !this.destroyedIds.has(s.id)
    );
    if (match) {
      // Re-attach WITHOUT publishing yet: `this.sandboxesByIdempotencyKey`
      // already holds this create's in-flight promise, and a concurrent caller
      // awaiting it must never observe a wrapper for a sandbox whose initial
      // sync has not succeeded. Publish only after the sync and destroy check.
      const attached = this.attach(
        match.id,
        match.labels,
        idempotencyKey,
        false
      );
      if (attached) {
        // Re-attached pre-existing sandbox: mirror the host worktree, but never
        // destroy an already-existing sandbox if that mirror fails.
        this.rememberHostWorktree(spec, attached.id);
        await this.syncHostWorktree(attached.id);
        // A destroy that started while the sync was in flight must win: drop the
        // cache entry and refuse to hand back a destroyed sandbox.
        if (
          this.destroyedIds.has(attached.id) ||
          this.destroyingIds.has(attached.id)
        ) {
          this.sandboxesById.delete(attached.id);
          this.sandboxesByIdempotencyKey.delete(idempotencyKey);
          throw new SandboxDestroyedDuringCreateError(attached.id);
        }
        // The initial sync succeeded and the sandbox is healthy: publish it now
        // so a concurrent waiter's `pending` resolves to the real sandbox.
        this.sandboxesById.set(attached.id, attached);
        this.sandboxesByIdempotencyKey.set(idempotencyKey, attached);
        return attached;
      }
    }

    const { id } = await this.options.client.createSandbox(specWithLabels);
    // Same rule as the list path: a sandbox destroyed while createSandbox was
    // in flight is never cached or returned as usable. The caller must create
    // again with a new attempt.
    if (this.destroyedIds.has(id) || this.destroyingIds.has(id)) {
      throw new SandboxDestroyedDuringCreateError(id);
    }
    const sandbox = new DockerCloudSandbox(
      id,
      this.options.client,
      specWithLabels,
      this.separateStderr,
      labels,
      this.execGuard,
      (sandboxId) => this.syncHostWorktree(sandboxId),
      (sandboxId, cwd) => this.mapHostCwdToSandbox(sandboxId, cwd)
    );
    // Mirror the host worktree (if any) into the freshly created sandbox BEFORE
    // caching it, so a failed initial sync never leaves a cached or leaked
    // sandbox behind.
    this.rememberHostWorktree(spec, id);
    try {
      await this.syncHostWorktree(id);
    } catch (err) {
      this.hostWorktrees.delete(id);
      this.syncedFileStates.delete(id);
      this.syncChains.delete(id);
      this.dirtyPaths.delete(id);
      // Best-effort cleanup of the freshly provisioned remote sandbox; an
      // already-existing re-attached sandbox is never destroyed here.
      await this.options.client.destroySandbox(id).catch(() => {});
      throw err;
    }
    // A destroy that started while the initial sync was in flight must win:
    // clear all sync state and refuse to cache or return the destroyed sandbox.
    if (this.destroyedIds.has(id) || this.destroyingIds.has(id)) {
      this.hostWorktrees.delete(id);
      this.syncedFileStates.delete(id);
      this.syncChains.delete(id);
      this.dirtyPaths.delete(id);
      throw new SandboxDestroyedDuringCreateError(id);
    }
    this.sandboxesById.set(id, sandbox);
    this.sandboxesByIdempotencyKey.set(idempotencyKey, sandbox);
    return sandbox;
  }

  /**
   * Builds (or reuses) a sandbox wrapper for an existing remote sandbox and
   * indexes it by its `git-graveyard.idempotency-key` label. When `publish` is
   * false the wrapper is returned but neither map is touched, so a caller whose
   * initial sync has not yet succeeded never displaces the in-flight promise a
   * concurrent `create()` is already awaiting.
   */
  private attach(
    id: string,
    labels: Record<string, string> | undefined,
    idempotencyKey: string,
    publish = true
  ): DockerCloudSandbox | undefined {
    // Never re-attach or cache a sandbox that was destroyed in this process.
    if (this.destroyedIds.has(id) || this.destroyingIds.has(id)) return undefined;
    let sandbox = this.sandboxesById.get(id);
    if (!sandbox) {
      const attachSpec: SandboxSpec =
        labels?.["gg.imageRef"] === "1"
          ? { idempotencyKey, labels, image: "custom-image-ref" }
          : { idempotencyKey, labels };
      sandbox = new DockerCloudSandbox(
        id,
        this.options.client,
        attachSpec,
        this.separateStderr,
        labels,
        this.execGuard,
        (sandboxId) => this.syncHostWorktree(sandboxId),
        (sandboxId, cwd) => this.mapHostCwdToSandbox(sandboxId, cwd)
      );
      if (publish) this.sandboxesById.set(id, sandbox);
    }
    const key = labels?.["git-graveyard.idempotency-key"] ?? idempotencyKey;
    if (publish && key) {
      this.sandboxesByIdempotencyKey.set(key, sandbox);
    }
    return sandbox;
  }
  async get(id: string): Promise<DockerCloudSandbox | undefined> {
    // A sandbox that is destroyed or being destroyed is never handed out, even
    // if its wrapper is still cached.
    if (this.destroyedIds.has(id) || this.destroyingIds.has(id)) return undefined;
    const local = this.sandboxesById.get(id);
    if (local) return local;
    const remote = await this.options.client.getSandbox(id);
    if (!remote) return undefined;
    return this.attach(
      id,
      remote.labels,
      remote.labels?.["git-graveyard.idempotency-key"] ?? ""
    );
  }

  async list(labels?: Record<string, string>): Promise<DockerCloudSandbox[]> {
    const remotes = await this.options.client.listSandboxes(labels);
    const result: DockerCloudSandbox[] = [];
    for (const remote of remotes) {
      const sandbox = this.attach(
        remote.id,
        remote.labels,
        remote.labels?.["git-graveyard.idempotency-key"] ?? ""
      );
      if (!sandbox) continue;
      if (this.matchesLabels(sandbox.labels, labels)) {
        result.push(sandbox);
      }
    }
    return result;
  }

  private matchesLabels(
    candidate: Record<string, string>,
    filter?: Record<string, string>
  ): boolean {
    if (!filter || Object.keys(filter).length === 0) return true;
    for (const [k, v] of Object.entries(filter)) {
      if (candidate[k] !== v) return false;
    }
    return true;
  }

  async destroy(id: string): Promise<void> {
    // Mark the destroy as in flight first, so a create() that returns this id
    // while the remote destroy is still running refuses it too.
    this.destroyingIds.set(id, (this.destroyingIds.get(id) ?? 0) + 1);
    try {
      const sandbox = this.sandboxesById.get(id);
      if (sandbox) {
        await sandbox.destroy();
      } else {
        await this.options.client.destroySandbox(id);
      }
    } finally {
      const left = (this.destroyingIds.get(id) ?? 1) - 1;
      if (left > 0) this.destroyingIds.set(id, left);
      else this.destroyingIds.delete(id);
    }
    this.sandboxesById.delete(id);
    this.hostWorktrees.delete(id);
    this.syncChains.delete(id);
    this.syncedFileStates.delete(id);
    this.dirtyPaths.delete(id);
    for (const [key, s] of this.sandboxesByIdempotencyKey.entries()) {
      if (s instanceof Promise) continue;
      if (s.id === id) this.sandboxesByIdempotencyKey.delete(key);
    }
    // Drop any cached exec outcomes for this sandbox.
    const prefix = `${id}:`;
    for (const key of [...this.execIdempotency.keys()]) {
      if (key.startsWith(prefix)) this.execIdempotency.delete(key);
    }
    // Record the id so a sandbox destroyed while an await was in flight is
    // never re-attached or cached again by this backend.
    this.destroyedIds.add(id);
  }

  /** Prohibits snapshot creation. */
  async snapshot(_id?: string): Promise<never> {
    throw new SpecValidationError(
      "Snapshot creation is prohibited (Requirement 21.16, 43.18)"
    );
  }

  /**
   * Maps a caller-supplied host worktree cwd onto the sandbox path that the
   * host worktree is mounted at (`/workspace`). Callers such as ExhumeHarness
   * pass the host worktree directory as `req.cwd`; forwarding that raw host
   * path to `client.exec` fails inside Docker Cloud Sandboxes with HTTP 400
   * `invalidArgument`. The bound host worktree is consulted FIRST, so a cwd
   * under a host root that itself lives under `/workspace` (e.g. a root at
   * `/workspace/hostroot`) still maps cleanly onto `/workspace`. A cwd that
   * lies outside the bound host worktree is passed through unchanged.
   */
  private mapHostCwdToSandbox(id: string, cwd?: string): string | undefined {
    if (!cwd) return undefined;
    const hostRoot = this.hostWorktrees.get(id);
    if (hostRoot) {
      const resolvedRoot = path.resolve(hostRoot);
      const resolvedCwd = path.resolve(cwd);
      const rel = path.relative(resolvedRoot, resolvedCwd);
      if (rel === "") {
        return "/workspace";
      }
      if (
        rel !== ".." &&
        !rel.startsWith(".." + path.sep) &&
        !path.isAbsolute(rel)
      ) {
        return path.posix.join("/workspace", rel.split(path.sep).join("/"));
      }
    }
    return cwd;
  }

  /**
   * Executes a command with idempotency-key deduplication. The argv array is
   * enforced; root/uid 0 is rejected; Topology P-B is enforced for kiro-cli /
   * Necromancer launches.
   */
  async execWithIdempotency(id: string, req: ExecRequest): Promise<CloudExecOutcome> {
    validateExecRequest(req);
    assertArgvArray(req.argv);
    this.rejectRootUser(req);
    this.execGuard(req);
    const key = req.idempotencyKey;
    const cacheKey = key ? `${id}:${key}` : undefined;
    if (cacheKey) {
      const existing = this.execIdempotency.get(cacheKey);
      if (existing) return existing;
    }
    const pending = (async (): Promise<CloudExecOutcome> => {
      await this.syncHostWorktree(id);
      return await this.options.client.exec(id, req.argv, {
        cwd: this.mapHostCwdToSandbox(id, req.cwd),
        env: req.env,
        timeoutMs: req.timeoutMs,
        maxOutputBytes: req.maxOutputBytes,
      });
    })();
    if (cacheKey) {
      this.execIdempotency.set(cacheKey, pending);
    }
    try {
      return await pending;
    } catch (err) {
      // Do not cache a failed exec; a retry should hit the transport again.
      if (cacheKey && this.execIdempotency.get(cacheKey) === pending) {
        this.execIdempotency.delete(cacheKey);
      }
      throw err;
    }
  }

  private rejectRootUser(req: ExecRequest): void {
    const raw = req as Record<string, unknown>;
    if (isRootUser(raw.user) || isRootUser(raw.uid)) {
      throw new RootUserRejectedError();
    }
  }

  /**
   * Validates and returns the syncOut batch after security checks. Build
   * outputs are excluded; absolute paths, `..`, .git/.kiro, symlinks and
   * oversized files are rejected.
   */
  validateSyncOut(files: Iterable<SyncFileEntry | string>): void {
    validateSyncOutOrThrow(files);
  }
}

export default DockerCloudSandboxBackend;