// DockerSandboxesSdkClient: production DockerCloudClient adapter backed by the
// @docker/sandboxes SDK. The SDK instance is injectable so offline unit tests
// run deterministically without credentials or network access.
//
// The personal access token is only ever handed to the SDK authenticator
// (`pat({ username, personalAccessToken })`); it is never placed into sandbox
// commands, sandbox environment variables, or error messages.

import path from "node:path";
import { Sandboxes, pat, TimeoutError } from "@docker/sandboxes";
import type {
  CloudExecChunk,
  CloudExecOutcome,
  DockerCloudClient,
} from "./docker-cloud-sandbox-backend";
import { validateSyncPathOrThrow, type SyncFileEntry } from "./sync-validator";
import type { SandboxSpec } from "../backend/types";
import { SpecValidationError } from "../backend/spec-validator";
import { isRootUser } from "../backend/docker-exec-stream";

/** Default kit used to launch a sandbox when the caller names none. */
export const DEFAULT_DOCKER_SANDBOX_KIT = "shell";

/**
 * Explicit discriminator for how `spec.image` is interpreted. An omitted or
 * `"registry"` value is an OCI image reference launched via `imageRef`; a
 * `"managed"` value is a server-managed image resource id (e.g. `images/...`)
 * launched via `image` with `resources` omitted, as the SDK requires.
 */
export type SandboxImageSource = "registry" | "managed";

/**
 * Absolute mount point of the writable workspace inside every cloud sandbox.
 * The `shell` kit runs as `uid=1000(agent)` whose home is `/home/agent`; the
 * root `/` is `root:root`, so `/workspace` is neither creatable nor writable.
 */
export const SANDBOX_WORKSPACE_ROOT = "/home/agent/workspace";

/**
 * Resolves a caller-supplied `cwd` to an absolute sandbox path. Callers still
 * pass the legacy `/workspace...` root, which maps transparently onto the real
 * writable workspace root (`workspaceRoot`, defaulting to
 * `SANDBOX_WORKSPACE_ROOT`) exposed by the `shell` kit. Absolute paths outside
 * `/workspace` pass through unchanged; a path that tries to escape the
 * workspace root is rejected.
 *
 * Only genuine parent traversal (`..`/`../...`) is rejected. A directory whose
 * *name* merely begins with dots (e.g. `/workspace/..cache`) normalizes to a
 * relative member (`..cache`) and is allowed.
 */
export function resolveWorkingDir(
  cwd?: string,
  workspaceRoot: string = SANDBOX_WORKSPACE_ROOT
): string {
  if (cwd === undefined || cwd.trim() === "") return workspaceRoot;
  if (!cwd.startsWith("/")) {
    throw new SpecValidationError(
      `Invalid working directory '${cwd}': must be an absolute POSIX path`
    );
  }
  if (cwd === "/workspace" || cwd === "/workspace/") {
    return workspaceRoot;
  }
  if (cwd.startsWith("/workspace/")) {
    const normalized = path.posix.normalize(cwd);
    const rel = path.posix.relative("/workspace", normalized);
    // Reject only real parent traversal or an absolute escape. A `..`-prefixed
    // directory name (`..cache`) is a legitimate member and must be allowed.
    if (rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(rel)) {
      throw new SpecValidationError(
        `Invalid working directory '${cwd}': escapes workspace root`
      );
    }
    if (rel === "" || rel === ".") return workspaceRoot;
    return path.posix.join(workspaceRoot, rel);
  }
  return cwd;
}

/**
 * Remaps a legacy `/workspace...` argv argument onto a sandbox's real workspace
 * root. Arguments outside `/workspace` (and any that would escape the root) are
 * returned unchanged so flag values, host paths, and URLs are never rewritten.
 */
export function remapWorkspaceArg(arg: string, workspaceRoot: string): string {
  if (arg === "/workspace" || arg === "/workspace/") return workspaceRoot;
  if (!arg.startsWith("/workspace/")) return arg;
  const normalized = path.posix.normalize(arg);
  const rel = path.posix.relative("/workspace", normalized);
  if (!rel.startsWith("../") && rel !== ".." && !path.posix.isAbsolute(rel)) {
    return rel === "" || rel === "." ? workspaceRoot : path.posix.join(workspaceRoot, rel);
  }
  return arg;
}


/**
 * Execution timeout applied when a caller omits `timeoutMs`. Without an
 * explicit value the SDK would silently fall back to its own 30s default, which
 * is far too short for real builds and tests.
 */
export const DEFAULT_CLOUD_EXEC_TIMEOUT_MS = 300_000;

/** Upper bound on pages followed while listing sandboxes. */
const MAX_SANDBOX_LIST_PAGES = 100;

/** A single file entry as reported by the SDK filesystem listing. */
export interface SdkFileEntry {
  readonly path?: string;
  readonly name?: string;
  readonly size?: number | string;
  readonly isDir?: boolean;
  readonly type?: string;
  readonly linkTarget?: string;
}

/** Result of a one-shot process execution inside a sandbox. */
export interface SdkRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly incomplete?: boolean;
}

/** Filesystem facade exposed by a sandbox handle. */
export interface SdkSandboxFiles {
  read(
    filePath: string,
    input?: { encoding?: undefined; maxBytes?: number }
  ): Promise<Uint8Array>;
  write(
    filePath: string,
    content: Uint8Array | string,
    input?: unknown
  ): Promise<unknown>;
  mkdir?(dirPath: string, input?: unknown): Promise<unknown>;
  remove?(filePath: string, ...args: unknown[]): Promise<unknown>;
  all(
    rootPath: string
  ): AsyncIterable<SdkFileEntry> | Promise<SdkFileEntry[]>;
}

/** A provisioned cloud sandbox as surfaced by the SDK. */
export interface SdkSandbox {
  readonly name: string;
  readonly core?: { readonly labels?: Record<string, string> } | undefined;
  run(
    argv: string[],
    options?: {
      workingDir?: string;
      env?: Record<string, string>;
      user?: string;
    },
    call?: unknown
  ): Promise<SdkRunResult>;
  waitUntilRunning?(): Promise<SdkSandbox>;
  files: SdkSandboxFiles;
}

/** One page of listed sandboxes. */
export interface SdkListPage {
  readonly items: SdkSandbox[];
  readonly nextPageToken?: string;
}

/** Kits catalog launched through the SDK. */
export interface SandboxesSdkKits {
  launchAndWait(
    name: string,
    input?: Record<string, unknown>,
    options?: unknown
  ): Promise<SdkSandbox>;
}

/**
 * Minimal structural view of the `Sandboxes` client used by this adapter. The
 * real client satisfies this shape; offline tests inject a lightweight mock.
 */
export interface SandboxesSdk {
  create(
    input: Record<string, unknown>,
    options?: unknown
  ): Promise<SdkSandbox>;
  get(name: string, options?: unknown): Promise<SdkSandbox>;
  list(
    input?: Record<string, unknown>,
    options?: unknown
  ): Promise<SdkListPage>;
  deleteSandbox(
    input: { name: string },
    options?: unknown
  ): Promise<unknown>;
  kits: SandboxesSdkKits;
}

export interface DockerSandboxesSdkClientOptions {
  /** Docker Hub username paired with the personal access token. */
  username?: string;
  /** Docker personal access token. Never logged or embedded in commands. */
  personalAccessToken?: string;
  /** Kit used to launch sandboxes; defaults to `shell`. */
  kit?: string;
  /** Injected SDK client for offline unit tests; bypasses authentication. */
  sdk?: SandboxesSdk;
}

/** Truncates a UTF-8 string to at most `maxBytes` bytes. */
function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  return buf.subarray(0, maxBytes).toString("utf8");
}

/** True when an SDK/transport error signals a missing sandbox (HTTP 404). */
function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as Record<string, unknown>;
  // An explicit numeric HTTP status is authoritative: a 500/403 whose message
  // merely mentions "not found" must propagate, never be swallowed.
  const status =
    typeof rec.httpStatus === "number"
      ? rec.httpStatus
      : typeof rec.status === "number"
      ? rec.status
      : typeof rec.statusCode === "number"
      ? rec.statusCode
      : undefined;
  if (status !== undefined) return status === 404;
  // Only fall back to the textual/code heuristics when no numeric HTTP status
  // property is present at all.
  if (typeof rec.code === "string" && rec.code.toUpperCase() === "NOT_FOUND") {
    return true;
  }
  return /not\s*found/i.test((err as Error).message ?? "");
}

/** Resolves a workspace-relative path to its absolute sandbox path. */
function resolveWorkspacePath(
  relPath: string,
  workspaceRoot: string = SANDBOX_WORKSPACE_ROOT
): string {
  validateSyncPathOrThrow(relPath);
  const normalized = path.posix.normalize(relPath.replace(/\\/g, "/"));
  return path.posix.join(workspaceRoot, normalized);
}

/** Converts an absolute sandbox path back to a workspace-relative path. */
function toWorkspaceRelative(
  absPath: string,
  workspaceRoot: string = SANDBOX_WORKSPACE_ROOT
): string {
  return path.posix.relative(workspaceRoot, absPath.replace(/\\/g, "/"));
}

/** Maps a spec's resource block onto the SDK resources shape. */
function buildResources(
  resources: SandboxSpec["resources"]
): Record<string, unknown> | undefined {
  if (!resources) return undefined;
  const out: Record<string, unknown> = {};
  if (typeof resources.cpus === "number") out.cpus = resources.cpus;
  if (typeof resources.memoryMiB === "number") {
    // The SDK schema (docker.sandboxes.common.v1.Resources) spells this field
    // `memoryMib` with a lowercase `b`.
    out.memoryMib = resources.memoryMiB;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Normalizes `spec.network.allow` into a trimmed, de-duplicated list of host
 * strings. Both `{ host }` entries (as produced by `buildSandboxNetworkSpec`)
 * and bare string entries are accepted.
 */
function extractAllowedHosts(network: SandboxSpec["network"]): string[] {
  const allow = network?.allow as unknown;
  if (!Array.isArray(allow)) return [];
  const seen = new Set<string>();
  const hosts: string[] = [];
  for (const entry of allow as unknown[]) {
    let host = "";
    if (typeof entry === "string") {
      host = entry.trim();
    } else if (entry && typeof entry === "object") {
      // Docker Cloud `NetworkPolicy` grants host-level egress without port
      // filtering (unlike the local proxy's default 80/443), so only entries
      // that leave `ports` unset (`undefined`) are forwarded; any explicit
      // `ports` rule (`null`, `[]`, or a populated list) is refused rather than
      // silently widened to every port on the host.
      const entryWithPorts = entry as { ports?: unknown };
      if ("ports" in entryWithPorts && entryWithPorts.ports !== undefined) {
        throw new SpecValidationError(
          "@docker/sandboxes NetworkPolicy does not support per-port allowlist restrictions; remove 'ports' from the allow entry"
        );
      }
      const candidate = (entry as { host?: unknown }).host;
      if (typeof candidate === "string") host = candidate.trim();
    }
    if (host.length === 0 || seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
  }
  return hosts;
}

/**
 * Resolves the non-root user string a spec requests, or undefined when none is
 * set. Only non-root string users and `{ uid > 0 }` objects are honored; root
 * and malformed values are rejected earlier by `createSandbox`.
 */
function resolveSpecNonRootUser(spec: SandboxSpec): string | undefined {
  const user = (spec as Record<string, unknown>).user;
  if (typeof user === "string") {
    const trimmed = user.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (user && typeof user === "object") {
    const candidate = user as Record<string, unknown>;
    const uid = candidate.uid;
    if (typeof uid === "number" && Number.isInteger(uid) && uid > 0) {
      const gid =
        typeof candidate.gid === "number" && Number.isInteger(candidate.gid)
          ? candidate.gid
          : undefined;
      return gid !== undefined ? `${uid}:${gid}` : `${uid}`;
    }
  }
  return undefined;
}

/** Collects an async-iterable or array filesystem listing into an array. */
async function collectSdkEntries(
  source: AsyncIterable<SdkFileEntry> | Promise<SdkFileEntry[]>
): Promise<SdkFileEntry[]> {
  const candidate = source as AsyncIterable<SdkFileEntry>;
  if (candidate && typeof candidate[Symbol.asyncIterator] === "function") {
    const out: SdkFileEntry[] = [];
    for await (const entry of candidate) out.push(entry);
    return out;
  }
  const arr = await (source as Promise<SdkFileEntry[]>);
  return Array.isArray(arr) ? arr : [];
}

/** True when every filter entry is present with the same value. */
function matchesLabels(
  candidate: Record<string, string> | undefined,
  filter: Record<string, string>
): boolean {
  for (const [key, value] of Object.entries(filter)) {
    if (!candidate || candidate[key] !== value) return false;
  }
  return true;
}

/**
 * Production DockerCloudClient backed by the @docker/sandboxes SDK.
 */
export class DockerSandboxesSdkClient implements DockerCloudClient {
  private readonly sdk: SandboxesSdk;
  private readonly kit: string;
  /** Locally cached labels keyed by sandbox id, for deterministic lookups. */
  private readonly labelsById = new Map<string, Record<string, string>>();
  /** Non-root user strings keyed by sandbox id, forwarded to every run. */
  private readonly nonRootUserById = new Map<string, string>();
  /**
   * Resolved workspace root keyed by sandbox id. Custom inline `imageRef`
   * sandboxes may expose a writable root other than `SANDBOX_WORKSPACE_ROOT`
   * (probed at create time); kit-managed sandboxes keep the default.
   */
  private readonly workspaceRootById = new Map<string, string>();

  constructor(options: DockerSandboxesSdkClientOptions = {}) {
    if (options.sdk) {
      this.sdk = options.sdk;
    } else {
      const username = options.username?.trim();
      const personalAccessToken = options.personalAccessToken?.trim();
      if (!username || !personalAccessToken) {
        throw new Error(
          "DockerSandboxesSdkClient requires a username and personal access token"
        );
      }
      const auth = pat({ username, personalAccessToken });
      this.sdk = new Sandboxes({ auth });
    }
    this.kit = options.kit ?? DEFAULT_DOCKER_SANDBOX_KIT;
  }

  private async requireSandbox(id: string): Promise<SdkSandbox> {
    const sandbox = await this.sdk.get(id);
    if (!sandbox) {
      throw new Error(`Unknown sandbox '${id}'`);
    }
    return sandbox;
  }

  /** Merges remote labels with any locally cached labels for an id. */
  private mergeLabels(
    id: string,
    sandbox: SdkSandbox
  ): Record<string, string> {
    const remote = sandbox.core?.labels ?? {};
    const cached = this.labelsById.get(id) ?? {};
    return { ...remote, ...cached };
  }

  /** Returns the cached workspace root for `id`, or the default fallback. */
  private workspaceRootFor(id: string): string {
    return this.workspaceRootById.get(id) ?? SANDBOX_WORKSPACE_ROOT;
  }

  async createSandbox(spec: SandboxSpec): Promise<{ id: string }> {
    // Reject root/uid 0 anywhere it could be expressed. Runs before any remote
    // call so an invalid spec never provisions a sandbox.
    const rawSpec = spec as Record<string, unknown>;
    if (
      isRootUser(rawSpec.user) ||
      isRootUser(rawSpec.uid) ||
      isRootUser(rawSpec.userId)
    ) {
      throw new SpecValidationError(
        "Docker Cloud sandbox creation requires a non-root user"
      );
    }

    // Default-deny egress: creation without an explicit deny policy is refused.
    const network = spec.network;
    if (!network || network.default !== "deny") {
      throw new SpecValidationError(
        "Docker Cloud sandbox creation requires default-deny network policy"
      );
    }
    const allowNetworks = extractAllowedHosts(network);

    const labels: Record<string, string> = { ...(spec.labels ?? {}) };
    const input: Record<string, unknown> = { labels };
    const resources = buildResources(spec.resources);
    if (resources) input.resources = resources;
    if (spec.env && Object.keys(spec.env).length > 0) {
      input.environment = { ...spec.env };
    }
    input.network = {
      policies: [
        {
          mode: "denyAll",
          ...(allowNetworks.length > 0 ? { allowNetworks } : {}),
        },
      ],
    };

    let sandbox: SdkSandbox;
    if (typeof spec.image === "string" && spec.image.length > 0) {
      const imageSource = (
        spec as SandboxSpec & { imageSource?: SandboxImageSource }
      ).imageSource;
      if (imageSource === "managed") {
        // A server-managed image resource id (`images/...`) provisions from an
        // existing image; the SDK rejects `resources` on that path, so it is
        // omitted while labels/network/environment are still forwarded.
        const imageInput: Record<string, unknown> = { labels };
        if (input.environment) imageInput.environment = input.environment;
        if (input.network) imageInput.network = input.network;
        imageInput.image = spec.image;
        sandbox = await this.sdk.create(imageInput);
      } else {
        // An OCI image ref (e.g. `python:3.12`, `images/foo`, or a digest-pinned
        // reference) is launched via `imageRef`, preserving any requested
        // resources. Routing by the explicit `imageSource` discriminator means
        // an OCI reference that merely looks like `images/...` is still sent as
        // a registry reference.
        //
        // `imageRef` inline mode requires `cpus`; fill a safe default while
        // still letting an explicit spec value win.
        const inlineResources = {
          cpus: 2,
          memoryMib: 2048,
          ...(resources ?? {}),
        };
        sandbox = await this.sdk.create({
          ...input,
          resources: inlineResources,
          imageRef: spec.image,
        });
      }
      if (typeof sandbox.waitUntilRunning === "function") {
        try {
          sandbox = await sandbox.waitUntilRunning();
        } catch (err) {
          // A sandbox that never reached "running" is an orphan: delete it
          // best-effort before surfacing the original failure.
          await this.sdk.deleteSandbox({ name: sandbox.name }).catch(() => {});
          throw err;
        }
      }
    } else {
      // Launch the configured kit (default `shell`) and wait until running.
      sandbox = await this.sdk.kits.launchAndWait(this.kit, input);
    }

    const id = sandbox.name;
    this.labelsById.set(id, labels);

    const nonRootUser = resolveSpecNonRootUser(spec);
    if (nonRootUser) this.nonRootUserById.set(id, nonRootUser);

    const mkdirOptions: { user?: string } = {};
    if (nonRootUser) mkdirOptions.user = nonRootUser;

    // A custom inline `imageRef` sandbox may declare its own writable root via
    // `WORKSPACE_DIR`. Probe it best-effort; if the probe fails or reports a
    // non-absolute/empty value, keep the kit's default workspace root.
    let workspaceRoot = SANDBOX_WORKSPACE_ROOT;
    const imageSource = (
      spec as SandboxSpec & { imageSource?: SandboxImageSource }
    ).imageSource;
    if (
      typeof spec.image === "string" &&
      spec.image.length > 0 &&
      imageSource !== "managed"
    ) {
      try {
        const probe = await sandbox.run(
          ["/bin/sh", "-c", 'printf "%s" "${WORKSPACE_DIR:-$PWD}"'],
          mkdirOptions
        );
        if (probe.exitCode === 0) {
          const candidate = (probe.stdout ?? "").trim();
          if (candidate.startsWith("/")) {
            workspaceRoot = path.posix.normalize(candidate);
          }
        }
      } catch {
        // Best effort: a sandbox that cannot report its root keeps the default.
      }
    }
    this.workspaceRootById.set(id, workspaceRoot);

    // Ensure the workspace directory exists before any sync or exec.
    try {
      await sandbox.run(["mkdir", "-p", workspaceRoot], mkdirOptions);
    } catch {
      // Best effort: a sandbox that cannot mkdir fails on first real use.
    }
    return { id };
  }

  async getSandbox(
    id: string
  ): Promise<{ id: string; labels?: Record<string, string> } | undefined> {
    try {
      const sandbox = await this.sdk.get(id);
      if (!sandbox) return undefined;
      return { id, labels: this.mergeLabels(id, sandbox) };
    } catch (err) {
      if (isNotFoundError(err)) return undefined;
      throw err;
    }
  }

  async listSandboxes(
    labels?: Record<string, string>
  ): Promise<Array<{ id: string; labels?: Record<string, string> }>> {
    const result: Array<{ id: string; labels?: Record<string, string> }> = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_SANDBOX_LIST_PAGES; page++) {
      const input = pageToken ? { pageToken } : undefined;
      const listed = await this.sdk.list(input);
      for (const sandbox of listed.items ?? []) {
        const merged = this.mergeLabels(sandbox.name, sandbox);
        if (labels && !matchesLabels(merged, labels)) continue;
        result.push({ id: sandbox.name, labels: merged });
      }
      pageToken = listed.nextPageToken || undefined;
      if (!pageToken) break;
    }
    return result;
  }

  async destroySandbox(id: string): Promise<void> {
    try {
      await this.sdk.deleteSandbox({ name: id });
      // Only drop the cached labels/user once the remote delete succeeded, so a
      // non-404 failure keeps them intact for the still-live sandbox.
      this.labelsById.delete(id);
      this.nonRootUserById.delete(id);
      this.workspaceRootById.delete(id);
    } catch (err) {
      // Idempotent: an already-deleted sandbox (404) is not an error and its
      // cache may be dropped. Any other error means the sandbox may still be
      // alive, so its non-root user and cached labels must be preserved.
      if (!isNotFoundError(err)) throw err;
      this.labelsById.delete(id);
      this.nonRootUserById.delete(id);
      this.workspaceRootById.delete(id);
      return;
    }
  }

  async exec(
    id: string,
    argv: string[],
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      timeoutMs?: number;
      maxOutputBytes?: number;
    }
  ): Promise<CloudExecOutcome> {
    const sandbox = await this.requireSandbox(id);
    const workspaceRoot = this.workspaceRootFor(id);
    const runOptions: {
      workingDir?: string;
      env?: Record<string, string>;
      user?: string;
    } = {
      workingDir: resolveWorkingDir(options?.cwd, workspaceRoot),
    };
    if (options?.env) runOptions.env = { ...options.env };
    // Forward a non-root user cached from the spec, without overriding an
    // explicit user already present on the run options.
    const cachedUser = this.nonRootUserById.get(id);
    if (cachedUser && runOptions.user === undefined) {
      runOptions.user = cachedUser;
    }

    // Always pass an explicit timeout: omitting it would silently fall back to
    // the SDK's 30s default and cut long-running commands short.
    const call = {
      timeoutMs:
        typeof options?.timeoutMs === "number" && options.timeoutMs > 0
          ? options.timeoutMs
          : DEFAULT_CLOUD_EXEC_TIMEOUT_MS,
    };

    // A non-zero exit code is a normal outcome and never throws; only genuine
    // transport failures or an unknown sandbox reject. A run that exceeds its
    // timeout surfaces as the SDK's TimeoutError, which maps to a timed-out
    // outcome rather than a rejected promise.
    let result: SdkRunResult;
    const mappedArgv = argv.map((arg) => remapWorkspaceArg(arg, workspaceRoot));
    try {
      result = await sandbox.run(mappedArgv, runOptions, call);
    } catch (err) {
      if (
        err instanceof TimeoutError ||
        (err instanceof Error && err.name === "TimeoutError")
      ) {
        return {
          exitCode: null,
          timedOut: true,
          oomKilled: false,
          separateStderr: true,
          chunks: [],
          stdoutTail: "",
          stderrTail: "",
          logRef: `${id}:exec`,
        };
      }
      throw err;
    }

    const rawStdout = result.stdout ?? "";
    const rawStderr = result.stderr ?? "";
    let stdout = rawStdout;
    let stderr = rawStderr;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    const maxBytes = options?.maxOutputBytes;
    if (typeof maxBytes === "number" && maxBytes >= 0) {
      stdoutTruncated = Buffer.byteLength(rawStdout, "utf8") > maxBytes;
      stderrTruncated = Buffer.byteLength(rawStderr, "utf8") > maxBytes;
      stdout = truncateUtf8(rawStdout, maxBytes);
      stderr = truncateUtf8(rawStderr, maxBytes);
    }
    const truncated =
      stdoutTruncated || stderrTruncated || result.incomplete === true;

    const at = Date.now();
    const chunks: CloudExecChunk[] = [];
    let seq = 0;
    if (stdout.length > 0) {
      chunks.push({ seq: seq++, stream: "stdout", data: stdout, at });
    }
    if (stderr.length > 0) {
      chunks.push({ seq: seq++, stream: "stderr", data: stderr, at });
    }

    return {
      exitCode: typeof result.exitCode === "number" ? result.exitCode : null,
      timedOut: false,
      oomKilled: false,
      separateStderr: true,
      chunks,
      stdoutTail: stdout,
      stderrTail: stderr,
      logRef: `${id}:exec`,
      truncated,
    };
  }

  async readFile(id: string, relPath: string): Promise<Uint8Array | string> {
    const target = resolveWorkspacePath(relPath, this.workspaceRootFor(id));
    const sandbox = await this.requireSandbox(id);
    return await sandbox.files.read(target);
  }

  async writeFile(
    id: string,
    relPath: string,
    data: Uint8Array | string
  ): Promise<void> {
    const workspaceRoot = this.workspaceRootFor(id);
    const target = resolveWorkspacePath(relPath, workspaceRoot);
    const sandbox = await this.requireSandbox(id);
    const parent = path.posix.dirname(target);
    if (parent && parent !== workspaceRoot && parent !== ".") {
      try {
        if (typeof sandbox.files.mkdir === "function") {
          await sandbox.files.mkdir(parent);
        } else {
          await sandbox.run(["mkdir", "-p", parent], {
            workingDir: workspaceRoot,
          });
        }
      } catch {
        // Best effort: the write itself surfaces any real failure.
      }
    }
    await sandbox.files.write(target, data);
  }

  async removeFile(id: string, relPath: string): Promise<void> {
    validateSyncPathOrThrow(relPath);
    const workspaceRoot = this.workspaceRootFor(id);
    const target = resolveWorkspacePath(relPath, workspaceRoot);
    const sandbox = await this.requireSandbox(id);
    if (typeof sandbox.files.remove === "function") {
      // Only the SDK filesystem remove gets the not-found tolerance: removing an
      // already-absent file through it is not an error.
      try {
        await sandbox.files.remove(target);
      } catch (err) {
        if (!isNotFoundError(err)) throw err;
      }
      return;
    }
    const user = this.nonRootUserById.get(id);
    const rmRes = await sandbox.run(["rm", "-f", target], {
      workingDir: workspaceRoot,
      ...(user ? { user } : {}),
    });
    // `rm -f` reports failures (e.g. EACCES, a directory target) via a non-zero
    // exit code rather than rejecting. This check is deliberately outside any
    // not-found handler: a failed delete must ALWAYS throw, even when the
    // stderr text happens to contain a filename that matches "not found".
    if (typeof rmRes.exitCode === "number" && rmRes.exitCode !== 0) {
      const err = new Error(
        rmRes.stderr?.trim() || "exit code " + rmRes.exitCode
      ) as Error & { code?: string };
      err.code = "REMOVE_FILE_FAILED";
      throw err;
    }
  }

  async listFiles(id: string, root?: string): Promise<SyncFileEntry[]> {
    const workspaceRoot = this.workspaceRootFor(id);
    const rootPath = root
      ? resolveWorkspacePath(root, workspaceRoot)
      : workspaceRoot;
    const sandbox = await this.requireSandbox(id);
    const entries = await collectSdkEntries(sandbox.files.all(rootPath));

    const result: SyncFileEntry[] = [];
    for (const entry of entries) {
      const absPath = entry.path ?? entry.name;
      if (!absPath) continue;
      const rel = toWorkspaceRelative(absPath, workspaceRoot);
      if (rel.length === 0 || rel.startsWith("..")) continue;
      const numericSize =
        typeof entry.size === "number"
          ? entry.size
          : typeof entry.size === "string" && entry.size.trim() !== ""
          ? Number(entry.size)
          : undefined;
      result.push({
        path: rel,
        size:
          typeof numericSize === "number" && Number.isFinite(numericSize)
            ? numericSize
            : undefined,
        isDir: entry.isDir === true || entry.type === "directory",
        isSymlink: entry.type === "symlink" || entry.linkTarget !== undefined,
      });
    }
    return result;
  }

  async exportLogs(_id: string): Promise<void> {
    // Log streaming is optional in the SDK; absence is never an error.
  }
}

/**
 * Builds a DockerCloudClient from `DOCKER_USERNAME` and `DOCKER_PAT`, or
 * returns null when either is missing or blank.
 */
export function createDockerSandboxesClientFromEnv(
  env: NodeJS.ProcessEnv = process.env
): DockerCloudClient | null {
  const username = env.DOCKER_USERNAME?.trim();
  const personalAccessToken = env.DOCKER_PAT?.trim();
  if (!username || !personalAccessToken) return null;
  return new DockerSandboxesSdkClient({ username, personalAccessToken });
}

export default DockerSandboxesSdkClient;

