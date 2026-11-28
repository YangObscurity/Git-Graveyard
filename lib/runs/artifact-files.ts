import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { RunRecord } from "@/lib/runs/run-store";
import {
  isSafeRunId,
  resolveRunArtifactDirs,
} from "@/lib/runtime/store-context";

export const ARTIFACT_FILE_MAP: Record<string, string> = {
  patch: "all.patch",
  "all.patch": "all.patch",
  spec: "spec.json",
  "spec.json": "spec.json",
  report: "report.md",
  "report.md": "report.md",
  events: "events.ndjson",
  "events.ndjson": "events.ndjson",
  certificate: "death-certificate.json",
  "death-certificate.json": "death-certificate.json",
};

export const ARTIFACT_CONTENT_TYPES: Record<string, string> = {
  "all.patch": "text/x-diff; charset=utf-8",
  "spec.json": "application/json; charset=utf-8",
  "report.md": "text/markdown; charset=utf-8",
  "events.ndjson": "application/x-ndjson; charset=utf-8",
  "death-certificate.json": "application/json; charset=utf-8",
};

export const CANONICAL_ARTIFACT_KEYS = [
  "patch",
  "spec",
  "report",
  "events",
  "certificate",
] as const;

export interface ServedArtifactDescription {
  fileName: string;
  byteSize: number;
  sha256: string;
}

export interface ResolvedServedArtifact {
  fileName: string;
  filePath: string;
  contentType: string;
  byteSize: number;
  content: Buffer;
}

export function isKnownArtifactKey(artifactKey: unknown): artifactKey is string {
  return (
    typeof artifactKey === "string" &&
    Object.prototype.hasOwnProperty.call(ARTIFACT_FILE_MAP, artifactKey)
  );
}

/**
 * Resolves and reads the exact artifact bytes that the download route serves,
 * enforcing runId safety, the artifact allowlist, and directory containment.
 */
export function readServedArtifactFile(
  runId: string,
  artifactKey: string,
  run?: RunRecord | null
): ResolvedServedArtifact | null {
  if (!isSafeRunId(runId) || !isKnownArtifactKey(artifactKey)) {
    return null;
  }

  const fileName = ARTIFACT_FILE_MAP[artifactKey];
  const baseDirs = resolveRunArtifactDirs(runId, run);

  for (const dir of baseDirs) {
    const resolvedDir = path.resolve(dir);
    const resolvedTarget = path.resolve(resolvedDir, fileName);
    if (!resolvedTarget.startsWith(resolvedDir + path.sep)) {
      continue;
    }
    if (!fs.existsSync(resolvedTarget)) {
      continue;
    }
    try {
      const stat = fs.statSync(resolvedTarget);
      if (stat.isFile()) {
        const content = fs.readFileSync(resolvedTarget);
        const contentType =
          ARTIFACT_CONTENT_TYPES[fileName] ?? "text/plain; charset=utf-8";
        return {
          fileName,
          filePath: resolvedTarget,
          contentType,
          byteSize: content.byteLength,
          content,
        };
      }
    } catch {
      // Fall through to next candidate directory
    }
  }

  return null;
}

/**
 * Computes file name, byte size, and SHA-256 over the exact bytes that the
 * download route serves for the given run and artifact key.
 */
export function describeServedArtifact(
  runId: string,
  artifactKey: string,
  run?: RunRecord | null
): ServedArtifactDescription | null {
  const loaded = readServedArtifactFile(runId, artifactKey, run);
  if (!loaded) {
    return null;
  }
  const sha256 = crypto
    .createHash("sha256")
    .update(loaded.content)
    .digest("hex");
  return {
    fileName: loaded.fileName,
    byteSize: loaded.byteSize,
    sha256,
  };
}

/**
 * Computes served artifact metadata for all canonical artifact keys on disk.
 */
export function describeAllServedArtifacts(
  runId: string,
  run?: RunRecord | null
): Record<string, ServedArtifactDescription> {
  const result: Record<string, ServedArtifactDescription> = {};
  for (const key of CANONICAL_ARTIFACT_KEYS) {
    const described = describeServedArtifact(runId, key, run);
    if (described) {
      result[key] = described;
    }
  }
  return result;
}
