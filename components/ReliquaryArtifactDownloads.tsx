"use client";

import React, { useEffect, useRef, useState } from "react";
import { StateGlyph } from "@/components/ui/StateGlyph";
import { StatusPill } from "@/components/ui/StatusPill";

const ARTIFACT_COPY_RESET_MS = 2000;

async function copyArtifactSha(value: string): Promise<"copied" | "failed"> {
  if (typeof navigator === "undefined" || !navigator.clipboard) {
    return "failed";
  }
  try {
    await navigator.clipboard.writeText(value);
    return "copied";
  } catch {
    return "failed";
  }
}

export interface ServedArtifactChecksum {
  fileName?: string;
  byteSize: number;
  sha256: string;
}

export interface ReliquaryArtifactItem {
  id: string;
  name: string;
  fileName: string;
  kind: "patch" | "spec" | "report" | "events" | "certificate" | string;
  size?: number | null;
  sha256?: string | null;
  servedSize?: number | null;
  servedSha256?: string | null;
  downloadUrl?: string | null;
  content?: string | null;
  missing?: boolean;
}

export interface ReliquaryArtifactDownloadsProps {
  runId: string;
  artifacts?: ReliquaryArtifactItem[];
  servedArtifacts?: Record<string, ServedArtifactChecksum>;
  packing?: boolean;
  noTasksMerged?: boolean;
}

const BYTE_COUNT_FORMAT = new Intl.NumberFormat("en-US");

export function formatByteSize(bytes?: number | null): string {
  if (bytes === undefined || bytes === null || bytes < 0) {
    return "-";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatByteSizeDetail(bytes?: number | null): string {
  if (bytes === undefined || bytes === null || bytes < 0) {
    return "-";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  return `${formatByteSize(bytes)} (${BYTE_COUNT_FORMAT.format(bytes)} bytes)`;
}

function normalizeSha256(value?: string | null): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function lookupServedArtifact(
  art: ReliquaryArtifactItem,
  servedArtifacts?: Record<string, ServedArtifactChecksum>
): ServedArtifactChecksum | undefined {
  if (!servedArtifacts) {
    return undefined;
  }
  const direct =
    servedArtifacts[art.id] ??
    servedArtifacts[art.kind] ??
    servedArtifacts[art.fileName];
  if (direct) {
    return direct;
  }
  return Object.values(servedArtifacts).find(
    (entry) => entry.fileName && entry.fileName === art.fileName
  );
}

function RelicFileIcon({ kind }: { kind: string }) {
  const k = kind.toLowerCase();
  const toneClass =
    k === "certificate"
      ? "text-[var(--crimson-seal-bright)]"
      : k === "patch"
      ? "text-[var(--state-risen-fg)]"
      : k === "spec"
      ? "text-[var(--fg-bone)]"
      : k === "report"
      ? "text-[var(--arcane-amber-bright)]"
      : "text-ash";

  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`w-4 h-4 shrink-0 ${toneClass}`}
    >
      <path d="M5 2.5H11.5L15.5 6.5V17.5H5V2.5Z" />
      <path d="M11.5 2.5V6.5H15.5" />
      <path d="M7.5 10.5H13" className="opacity-70" />
      <path d="M7.5 13.5H11.5" className="opacity-70" />
    </svg>
  );
}

export function ReliquaryArtifactDownloads({
  runId,
  artifacts: customArtifacts,
  servedArtifacts,
  packing,
  noTasksMerged,
}: ReliquaryArtifactDownloadsProps) {
  const [shaCopyStatus, setShaCopyStatus] = useState<Record<string, "copied" | "failed">>({});
  const [statusAnnouncement, setStatusAnnouncement] = useState<string>("");
  const timersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const announceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef<boolean>(true);

  useEffect(() => {
    isMountedRef.current = true;
    const timers = timersRef.current;
    return () => {
      isMountedRef.current = false;
      if (announceTimerRef.current) clearTimeout(announceTimerRef.current);
      for (const timer of Object.values(timers)) {
        clearTimeout(timer);
      }
    };
  }, []);

  async function handleCopySha(id: string, fileName: string, sha: string) {
    const result = await copyArtifactSha(sha);
    if (!isMountedRef.current) return;
    if (timersRef.current[id]) {
      clearTimeout(timersRef.current[id]);
    }
    if (announceTimerRef.current) {
      clearTimeout(announceTimerRef.current);
    }
    setShaCopyStatus((prev) => ({ ...prev, [id]: result }));
    const announcement =
      result === "copied"
        ? `Copied SHA-256 for ${fileName}.`
        : `Could not copy SHA-256 for ${fileName} to the clipboard.`;
    setStatusAnnouncement("");
    announceTimerRef.current = setTimeout(() => {
      announceTimerRef.current = null;
      if (isMountedRef.current) setStatusAnnouncement(announcement);
    }, 10);
    timersRef.current[id] = setTimeout(() => {
      delete timersRef.current[id];
      if (!isMountedRef.current) return;
      setShaCopyStatus((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setStatusAnnouncement("");
    }, ARTIFACT_COPY_RESET_MS);
  }

  // Requirement 38.10: While artifacts are being assembled, show "Packing the relics"
  if (packing) {
    return (
      <div
        className="crypt-panel crypt-enter rounded-2xl crypt-shimmer p-8 text-center font-mono space-y-3"
        data-testid="reliquary-packing-relics"
        data-ui-element="reliquary-artifacts"
        data-ui-state="packing"
      >
        <div className="inline-block w-6 h-6 border-2 border-[var(--kiro-purple)]/30 border-t-[var(--kiro-purple)] rounded-full animate-spin" />
        <p className="text-sm font-semibold text-bone">
          Packing the relics
        </p>
        <p className="text-xs text-ash">
          Assembling patch, spec bundle, run report, event stream and death certificate...
        </p>
      </div>
    );
  }

  // When artifacts is omitted or empty and not packing, render honest empty notice
  if (!customArtifacts || customArtifacts.length === 0) {
    return (
      <div
        className="crypt-panel crypt-enter rounded-2xl p-8 text-center font-mono space-y-3"
        data-testid="reliquary-no-artifacts"
        data-ui-element="reliquary-artifacts"
        data-ui-state="empty"
      >
        <StateGlyph family="idle" variant="folder" className="w-7 h-7 mx-auto" />
        <p className="text-sm text-ash">
          No recorded artifact metadata available.{" "}
          <a
            href={`/api/runs/${encodeURIComponent(runId)}/events?from=1`}
            className="text-[var(--state-risen-fg)] hover:text-bone underline underline-offset-2 transition-colors"
          >
            The event log is still available.
          </a>
        </p>
      </div>
    );
  }

  let rawList = customArtifacts;

  // Requirement 38.11: When no task merged, offer only Death_Certificate and report
  if (noTasksMerged) {
    rawList = rawList.filter(
      (a) => a.kind === "certificate" || a.kind === "report" || a.id === "certificate" || a.id === "report"
    );
  }

  function handleDirectDownload(art: ReliquaryArtifactItem) {
    if (art.content) {
      const blob = new Blob([art.content], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = art.fileName;
      a.click();
      URL.revokeObjectURL(url);
    }
  }

  return (
    <div
      className="space-y-3 font-mono crypt-enter"
      data-testid="artifact-downloads-container"
      data-ui-element="reliquary-artifacts"
      data-ui-state="populated"
    >
      <span role="status" aria-live="polite" className="sr-only">
        {statusAnnouncement}
      </span>

      <div className="space-y-2.5" data-testid="artifacts-grid">
        {rawList.map((art) => {
          const isSpec = art.kind.toLowerCase() === "spec" || art.id === "spec";

          // Requirement 38.12: When an artifact is missing, show "This file could not be built. The event log is still available."
          if (art.missing) {
            return (
              <div
                key={art.id}
                className="crypt-panel rounded-2xl border-l-2 border-l-[var(--crimson-seal)] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                data-testid={`artifact-missing-${art.id}`}
              >
                <div className="flex items-center gap-2.5 text-xs font-semibold text-parchment">
                  <RelicFileIcon kind={art.kind} />
                  <span>
                    {art.name} ({art.fileName})
                  </span>
                </div>
                <div className="text-xs text-[var(--state-fail-fg)]">
                  This file could not be built. The event log is still available.
                </div>
              </div>
            );
          }

          const matchedServed = lookupServedArtifact(art, servedArtifacts);
          const recordedSha = normalizeSha256(art.sha256);
          const recordedSize =
            typeof art.size === "number" && art.size >= 0 ? art.size : null;
          const servedSha = normalizeSha256(
            art.servedSha256 ?? matchedServed?.sha256
          );
          const rawServedSize = art.servedSize ?? matchedServed?.byteSize;
          const servedSize =
            typeof rawServedSize === "number" && rawServedSize >= 0
              ? rawServedSize
              : null;
          const hasServedContext =
            servedArtifacts !== undefined ||
            art.servedSha256 !== undefined ||
            art.servedSize !== undefined;
          const checksumsMatch = Boolean(
            recordedSha &&
              servedSha &&
              recordedSha.toLowerCase() === servedSha.toLowerCase()
          );
          const checksumsDiffer = Boolean(
            recordedSha &&
              servedSha &&
              recordedSha.toLowerCase() !== servedSha.toLowerCase()
          );
          const displaySize = servedSize ?? recordedSize;
          const copyableSha = servedSha ?? recordedSha;
          const shaStatus = shaCopyStatus[art.id];
          const shaBtnLabel =
            shaStatus === "copied"
              ? "Copied"
              : shaStatus === "failed"
              ? "Copy failed"
              : "Copy SHA-256";
          const showServedDetailNote =
            checksumsDiffer ||
            (hasServedContext && !checksumsMatch && Boolean(servedSha || recordedSha));

          return (
            <div
              key={art.id}
              className={`crypt-panel crypt-card-interactive rounded-2xl p-3.5 sm:px-5 hover:border-[var(--spectral-violet-border)] hover:bg-[var(--bg-slab-hover)] grid grid-cols-1 lg:grid-cols-[1fr_auto_auto_auto] lg:items-center gap-3 ${
                isSpec ? "crypt-kiro-rim" : ""
              }`}
              data-testid={`artifact-card-${art.id}`}
            >
              {/* Col 1: Artifact name, fileName, and status badges */}
              <div className="flex items-center gap-3 min-w-0">
                <div className="crypt-well rounded-xl p-2.5 shrink-0">
                  <RelicFileIcon kind={art.kind} />
                </div>
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-bone font-mono truncate">
                      {art.name}
                    </span>
                    {isSpec && (
                      <span className="crypt-kiro">
                        <StateGlyph family="kiro" variant="spec" />
                        <span>Kiro spec bundle</span>
                      </span>
                    )}
                    {checksumsMatch && servedSha && (
                      <StatusPill
                        tone="emerald"
                        label="Verified"
                        icon={<StateGlyph family="risen" variant="check" />}
                        testId={`artifact-checksum-status-${art.id}`}
                        className="text-xs px-2 py-0.5 normal-case shrink-0"
                      />
                    )}
                    {checksumsDiffer && (
                      <StatusPill
                        tone="amber"
                        label="Changed after recording"
                        icon={<StateGlyph family="wait" variant="hourglass" />}
                        testId={`artifact-checksum-status-${art.id}`}
                        className="text-xs px-2 py-0.5 normal-case shrink-0"
                      />
                    )}
                  </div>
                  <div className="text-xs text-ash font-mono truncate">
                    {art.fileName}
                  </div>
                </div>
              </div>

              {/* Col 2: Size */}
              <div className="lg:w-24 flex lg:justify-end">
                <StatusPill
                  tone="neutral"
                  label={formatByteSize(displaySize)}
                  testId={`artifact-size-${art.id}`}
                  className="text-xs px-2.5 py-0.5 normal-case shrink-0"
                />
              </div>

              {/* Col 3: Fixed-width truncated SHA-256 + Copy SHA-256 button */}
              <div className="flex items-center gap-2 lg:w-[21rem] shrink-0">
                <div
                  className="crypt-well rounded-xl px-3 py-1.5 text-xs font-mono text-dust flex items-center gap-1 min-w-0 flex-1"
                  title={copyableSha ?? ""}
                >
                  <span className="text-dust shrink-0">sha256:</span>
                  <span
                    className="text-parchment select-all truncate"
                    data-testid={`artifact-sha-${art.id}`}
                  >
                    {copyableSha ?? "unknown"}
                  </span>
                </div>
                <div className="w-[7.25rem] shrink-0 flex justify-end">
                  {copyableSha ? (
                    <button
                      type="button"
                      onClick={() => void handleCopySha(art.id, art.fileName, copyableSha)}
                      data-testid={`copy-sha-${art.id}`}
                      data-copy-status={shaStatus ?? "idle"}
                      aria-label={`${shaBtnLabel} — ${art.fileName}`}
                      className={`crypt-btn-ghost crypt-btn-sm rounded-xl w-full justify-center whitespace-nowrap ${
                        shaStatus === "copied" ? "crypt-stamp is-pressing" : ""
                      }`}
                    >
                      {shaBtnLabel}
                    </button>
                  ) : null}
                </div>
              </div>

              {/* Col 4: Download */}
              <div className="lg:w-52 flex lg:justify-end shrink-0">
                {art.content ? (
                  <button
                    type="button"
                    onClick={() => handleDirectDownload(art)}
                    className="crypt-btn-ghost crypt-btn-sm rounded-xl whitespace-nowrap"
                    data-testid={`download-button-${art.id}`}
                  >
                    Download {art.fileName}
                  </button>
                ) : (
                  <a
                    href={
                      art.downloadUrl ??
                      `/runs/${encodeURIComponent(runId)}/relic/download?artifact=${encodeURIComponent(art.id)}`
                    }
                    download={art.fileName}
                    className="crypt-btn-ghost crypt-btn-sm rounded-xl whitespace-nowrap"
                    data-testid={`download-link-${art.id}`}
                  >
                    Download {art.fileName}
                  </a>
                )}
              </div>

              {/* Optional checksum provenance detail sub-row */}
              {showServedDetailNote && (
                <div className="lg:col-span-4 crypt-well rounded-xl px-3 py-2 text-xs font-mono text-dust space-y-1 break-all">
                  {checksumsDiffer && (
                    <div className="text-ash">
                      Updated on disk after recording; downloading serves the current file.
                    </div>
                  )}
                  {servedSha && (
                    <div>
                      <span className="text-parchment font-semibold">Served file sha256</span>
                      {servedSize !== null && (
                        <span className="text-ash"> ({formatByteSizeDetail(servedSize)})</span>
                      )}
                      <span className="text-dust">: </span>
                      <span className="text-parchment select-all">{servedSha}</span>
                    </div>
                  )}
                  {recordedSha && (
                    <div>
                      <span className="text-ash">Recorded at build time</span>
                      {recordedSize !== null && (
                        <span className="text-dust"> ({formatByteSizeDetail(recordedSize)})</span>
                      )}
                      <span className="text-dust">: </span>
                      <span
                        className="text-ash select-all"
                        data-testid={
                          checksumsDiffer ? `artifact-recorded-sha-${art.id}` : undefined
                        }
                      >
                        {recordedSha}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const ArtifactDownloads = ReliquaryArtifactDownloads;
