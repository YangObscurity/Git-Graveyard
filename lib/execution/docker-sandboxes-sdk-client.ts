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
 * `SANDBOX_WORKSPACE_ROOT`) exposed by the `shell` kit. A `cwd` that already
 * targets `workspaceRoot` (or a descendant) is normalized in place rather than
 * double-prefixed. Absolute paths outside both roots pass through unchanged; a
 * path that tries to escape the workspace root is rejected.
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
  // Normalize the root without a trailing slash so prefix/relative math is
  // unambiguous (keep `/` itself intact).
  const root =
    workspaceRoot.length > 1 && workspaceRoot.endsWith("/")
      ? workspaceRoot.replace(/\/+$/, "")
      : workspaceRoot;

  // First check whether `cwd` already targets `workspaceRoot` (or a descendant).
  // This prevents double-prefixing when e.g. `workspaceRoot` is
  // `/workspace/project` and `cwd` is `/workspace/project/src`.
  if (cwd === root || cwd.startsWith(root + "/")) {
    const normalized = path.posix.normalize(cwd);
    const rel = path.posix.relative(root, normalized);
    // Reject only real parent traversal or an absolute escape. A `..`-prefixed
    // directory name (`..cache`) is a legitimate member and must be allowed.
    if (rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(rel)) {
      throw new SpecValidationError(
        `Invalid working directory '${cwd}': escapes workspace root`
      );
    }
    return rel === "" || rel === "." ? root : path.posix.join(root, rel);
  }

  // Next check the legacy `/workspace` root.
  if (cwd === "/workspace" || cwd === "/workspace/") {
    return root;
  }
  if (cwd.startsWith("/workspace/")) {
    const normalized = path.posix.normalize(cwd);
    const rel = path.posix.relative("/workspace", normalized);
    if (rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(rel)) {
      throw new SpecValidationError(
        `Invalid working directory '${cwd}': escapes workspace root`
      );
    }
    return rel === "" || rel === "." ? root : path.posix.join(root, rel);
  }
  return cwd;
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

/** True when the SDK refuses an id locally before issuing an HTTP request. */
function isInvalidSandboxNameError(err: unknown): boolean {
  return (
    err instanceof Error && /name must match sandboxes\//i.test(err.message)
  );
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

const INVALID_ARGUMENT_TOKEN = /invalid_?argument/i;

function parseHttpStatusField(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d{3}$/.test(value.trim())) {
    return Number(value.trim());
  }
  return undefined;
}

/**
 * True when an SDK/transport error signals that Docker Cloud rejected the
 * request as an invalid argument (HTTP 400 / `invalidArgument` /
 * `INVALID_ARGUMENT`). This is how a run naming an executable absent from the
 * sandbox (Debian ships `python3`, not `python`) or an invalid working
 * directory surfaces.
 *
 * Conservative matching: requires `invalidArgument`, `INVALID_ARGUMENT`, or
 * `invalid_argument` (case-insensitive) in `err.message` or a string
 * `err.code`. When an HTTP status field (`status`, `statusCode`, or
 * `httpStatus`) is present as a number or 3-digit string, it must equal `400`;
 * a bare `400` without one of those tokens does not match, and a non-400 status
 * prevents a false match.
 */
function isInvalidArgumentError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as Record<string, unknown>;
  const message = typeof rec.message === "string" ? rec.message : "";
  const hasToken =
    INVALID_ARGUMENT_TOKEN.test(message) ||
    (typeof rec.code === "string" && INVALID_ARGUMENT_TOKEN.test(rec.code));
  if (!hasToken) return false;

  const status =
    parseHttpStatusField(rec.status) ??
    parseHttpStatusField(rec.statusCode) ??
    parseHttpStatusField(rec.httpStatus);
  if (status !== undefined) return status === 400;
  return true;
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

  /**
   * Probes a sandbox's real writable workspace root via `WORKSPACE_DIR`. The
   * command is deliberately strict (`${WORKSPACE_DIR:-}`) and never falls back
   * to `$PWD`, so an image that leaves the variable unset keeps the default
   * `SANDBOX_WORKSPACE_ROOT` rather than the (possibly unwritable) login dir.
   * Only a non-empty, absolute result is adopted.
   *
   * By default a transient probe failure (a thrown transport error or a
   * non-zero exit code) returns `undefined` so the caller can choose whether to
   * cache the outcome. Passing `{ throwOnFailure: true }` instead surfaces the
   * failure, which lets the lazy re-attach path refuse to poison its cache with
   * a fallback root and retry the probe on the very next operation.
   */
  private async probeImageWorkspaceRoot(
    sandbox: SdkSandbox,
    nonRootUser?: string,
    options?: { throwOnFailure?: boolean }
  ): Promise<string | undefined> {
    const probeOptions: { user?: string } = {};
    if (nonRootUser) probeOptions.user = nonRootUser;
    try {
      const probe = await sandbox.run(
        ["/bin/sh", "-c", 'printf "%s" "${WORKSPACE_DIR:-}"'],
        probeOptions
      );
      if (probe.exitCode === 0) {
        const candidate = (probe.stdout ?? "").trim();
        if (candidate.startsWith("/")) {
          return path.posix.normalize(candidate);
        }
        return SANDBOX_WORKSPACE_ROOT;
      }
      if (options?.throwOnFailure) {
        throw new Error(
          `WORKSPACE_DIR probe failed with exit code ${probe.exitCode}`
        );
      }
    } catch (err) {
      if (options?.throwOnFailure) throw err;
    }
    return undefined;
  }

  /**
   * Resolves (and caches) the writable workspace root for `id`. A cached value
   * wins immediately; otherwise a sandbox carrying the persisted
   * `gg.imageRef=1` label is re-probed for `WORKSPACE_DIR` (lazy re-attach),
   * and every other sandbox keeps `SANDBOX_WORKSPACE_ROOT`.
   */
  private async resolveWorkspaceRootFor(
    id: string,
    sandbox: SdkSandbox
  ): Promise<string> {
    const cached = this.workspaceRootById.get(id);
    if (cached !== undefined) return cached;
    const labels = sandbox.core?.labels ?? this.labelsById.get(id);
    if (labels?.["gg.imageRef"] === "1") {
      // A transient probe failure must NOT be cached as a fallback root; throw
      // instead so the next operation retries the probe from a clean cache.
      const root = await this.probeImageWorkspaceRoot(
        sandbox,
        this.nonRootUserById.get(id),
        { throwOnFailure: true }
      );
      this.workspaceRootById.set(id, root!);
      return root!;
    }
    this.workspaceRootById.set(id, SANDBOX_WORKSPACE_ROOT);
    return SANDBOX_WORKSPACE_ROOT;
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

    const imageSource = (
      spec as SandboxSpec & { imageSource?: SandboxImageSource }
    ).imageSource;
    // A custom inline `imageRef` sandbox is probed for its own writable root at
    // create time and on every lazy re-attach. Persist a stable marker label so
    // a *different* client instance (empty local cache) knows to re-probe.
    const isCustomInlineImage =
      typeof spec.image === "string" &&
      spec.image.length > 0 &&
      imageSource !== "managed";

    const labels: Record<string, string> = { ...(spec.labels ?? {}) };
    // Never let callers spoof the reserved imageRef marker label on a kit or
    // managed-image sandbox; only the actual inline imageRef branch sets it.
    delete labels["gg.imageRef"];
    if (isCustomInlineImage) {
      labels["gg.imageRef"] = "1";
    }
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
    // `WORKSPACE_DIR`; probe it strictly (no `$PWD` fallback) and fall back to
    // the kit's default root when the variable is unset or non-absolute.
    let workspaceRoot = SANDBOX_WORKSPACE_ROOT;
    if (isCustomInlineImage) {
      const probed = await this.probeImageWorkspaceRoot(sandbox, nonRootUser, {
        throwOnFailure: false,
      });
      if (probed !== undefined) {
        workspaceRoot = probed;
        this.workspaceRootById.set(id, probed);
      }
      // A transient probe failure at create time (probed === undefined) keeps
      // the default root for the best-effort `mkdir -p` but is deliberately NOT
      // cached, so the first real file/exec op retries the probe cleanly.
    } else {
      this.workspaceRootById.set(id, SANDBOX_WORKSPACE_ROOT);
    }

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
      if (isNotFoundError(err) || isInvalidSandboxNameError(err)) return undefined;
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
      if (!isNotFoundError(err) && !isInvalidSandboxNameError(err)) throw err;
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
    const workspaceRoot = await this.resolveWorkspaceRootFor(id, sandbox);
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
    try {
      result = await sandbox.run(argv, runOptions, call);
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
      if (isInvalidArgumentError(err)) {
        const workDir = runOptions.workingDir ?? "";
        const rawMessage =
          err instanceof Error
            ? err.message
            : typeof (err as { message?: unknown }).message === "string"
            ? (err as { message: string }).message
            : "";
        const originalMessage = rawMessage.trim();
        const originalSuffix = originalMessage
          ? ` (original: ${originalMessage})`
          : "";
        throw new Error(
          `Docker Cloud rejected the command "${argv[0]}" (invalidArgument). ` +
            `The executable may not exist in this sandbox (the default shell kit has python3, not python) or the working directory "${workDir}" is invalid.${originalSuffix}`,
          { cause: err }
        );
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
    const sandbox = await this.requireSandbox(id);
    const workspaceRoot = await this.resolveWorkspaceRootFor(id, sandbox);
    const target = resolveWorkspacePath(relPath, workspaceRoot);
    return await sandbox.files.read(target);
  }

  async writeFile(
    id: string,
    relPath: string,
    data: Uint8Array | string,
    options?: { mode?: number }
  ): Promise<void> {
    const sandbox = await this.requireSandbox(id);
    const workspaceRoot = await this.resolveWorkspaceRootFor(id, sandbox);
    const target = resolveWorkspacePath(relPath, workspaceRoot);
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
    const mode =
      typeof options?.mode === "number" ? options.mode & 0o777 : undefined;
    if (mode !== undefined) {
      await sandbox.files.write(target, data, { mode });
    } else {
      await sandbox.files.write(target, data);
    }
  }

  async removeFile(id: string, relPath: string): Promise<void> {
    validateSyncPathOrThrow(relPath);
    const sandbox = await this.requireSandbox(id);
    const workspaceRoot = await this.resolveWorkspaceRootFor(id, sandbox);
    const target = resolveWorkspacePath(relPath, workspaceRoot);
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
    const sandbox = await this.requireSandbox(id);
    const workspaceRoot = await this.resolveWorkspaceRootFor(id, sandbox);
    const rootPath = root
      ? resolveWorkspacePath(root, workspaceRoot)
      : workspaceRoot;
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

