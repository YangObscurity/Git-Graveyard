"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import { StatusPill } from "@/components/ui/StatusPill";

const DIFF_COPY_RESET_MS = 2000;

async function copyDiffText(value: string): Promise<"copied" | "failed"> {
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

export interface DiffHunk {
  id?: string;
  file?: string;
  taskId?: string;
  ruleId?: string;
  header?: string;
  lines?: string[];
  rawText?: string;
}

export interface ReliquaryDiffViewerProps {
  diff?: string | null;
  hunks?: DiffHunk[];
  noTasksMerged?: boolean;
  emptyNotice?: string;
}

/**
 * Parses a standard unified diff string into tagged hunks if structured hunks are not provided.
 */
export function parseDiffIntoHunks(rawDiff: string): DiffHunk[] {
  if (!rawDiff || !rawDiff.trim()) {
    return [];
  }

  const hunks: DiffHunk[] = [];
  const lines = rawDiff.split("\n");
  let currentFile = "";
  let currentHunk: DiffHunk | null = null;
  let currentHunkLines: string[] = [];

  for (const line of lines) {
    if (line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      if (currentHunk) {
        currentHunk.lines = [...currentHunkLines];
        currentHunk.rawText = currentHunkLines.join("\n");
        hunks.push(currentHunk);
        currentHunk = null;
        currentHunkLines = [];
      }
      if (line.startsWith("diff --git a/")) {
        const parts = line.split(" ");
        currentFile = parts[parts.length - 1]?.replace(/^b\//, "") || "";
      } else if (line.startsWith("+++ b/")) {
        currentFile = line.replace(/^\+\+\+ b\//, "");
      }
      continue;
    }

    if (line.startsWith("@@ ")) {
      if (currentHunk) {
        currentHunk.lines = [...currentHunkLines];
        currentHunk.rawText = currentHunkLines.join("\n");
        hunks.push(currentHunk);
        currentHunkLines = [];
      }

      // Check if header already contains task ID or Grimoire rule tag
      const taskMatch = line.match(/(?:task|t)[:\s-]*([0-9a-zA-Z._-]+)/i);
      const ruleMatch = line.match(/(?:rule|m)[:\s-]*([M0-9a-zA-Z._-]+)/i);

      currentHunk = {
        id: `hunk-${hunks.length + 1}`,
        file: currentFile,
        header: line,
        taskId: taskMatch ? taskMatch[1] : undefined,
        ruleId: ruleMatch ? ruleMatch[1] : undefined,
      };
      currentHunkLines.push(line);
      continue;
    }

    if (currentHunk) {
      currentHunkLines.push(line);
    }
  }

  if (currentHunk) {
    currentHunk.lines = [...currentHunkLines];
    currentHunk.rawText = currentHunkLines.join("\n");
    hunks.push(currentHunk);
  }

  // If no @@ hunks were detected, wrap the raw diff as a single hunk
  if (hunks.length === 0 && rawDiff.trim().length > 0) {
    hunks.push({
      id: "hunk-1",
      file: currentFile || "all.patch",
      header: "@@ -0,0 +1,1 @@",
      lines: rawDiff.split("\n"),
      rawText: rawDiff,
    });
  }

  return hunks;
}

const LOCKFILE_RE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|Gemfile\.lock)$/;

interface LockfileDiffHunkProps {
  idx: number;
  fileName: string;
  lineCount: number;
  tagLabel: string;
  children: React.ReactNode;
}

function LockfileDiffHunk({
  idx,
  fileName,
  lineCount,
  tagLabel,
  children,
}: LockfileDiffHunkProps) {
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();

  return (
    <div
      className="border border-[var(--border-hairline)] rounded-xl bg-[var(--bg-crypt)] p-3.5"
      data-testid={`diff-hunk-${idx}`}
    >
      <button
        type="button"
        data-testid={`diff-lockfile-toggle-${idx}`}
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={() => setExpanded((prev) => !prev)}
        className="w-full cursor-pointer flex flex-wrap items-center justify-between text-xs text-ash gap-2 text-left rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)]"
      >
        <span className="inline-flex items-center gap-2 font-semibold text-parchment">
          <span aria-hidden="true" className="crypt-chevron inline-block">
            ▸
          </span>
          <span>
            Generated lockfile: <span className="text-bone">{fileName}</span>{" "}
            <span className="text-dust font-normal">
              ({lineCount} lines, {expanded ? "click to collapse" : "click to expand"})
            </span>
          </span>
        </span>
        <span
          className="px-2.5 py-0.5 rounded-md bg-amber-950/45 border border-[var(--arcane-amber-border)] text-[var(--state-wait-fg)] font-semibold text-xs"
          data-testid={`hunk-tag-${idx}`}
        >
          <span aria-hidden="true">[#] </span>
          {tagLabel}
        </span>
      </button>
      <div
        id={bodyId}
        data-open={expanded ? "true" : "false"}
        aria-hidden={!expanded}
        inert={!expanded}
        className="crypt-collapse"
      >
        <div className="crypt-collapse__inner">
          <div className="mt-3 pt-2 border-t border-[var(--border-hairline)] space-y-2">
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

export function ReliquaryDiffViewer({
  diff,
  hunks: initialHunks,
  noTasksMerged,
  emptyNotice,
}: ReliquaryDiffViewerProps) {
  const [monacoLoaded, setMonacoLoaded] = useState<boolean>(false);
  const [monacoError, setMonacoError] = useState<boolean>(false);
  const [usePlainPre, setUsePlainPre] = useState<boolean>(false);
  const [selectedFile, setSelectedFile] = useState<string>("all");
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [statusMessage, setStatusMessage] = useState<string>("");
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const announceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const [MonacoEditorComponent, setMonacoEditorComponent] = useState<React.ComponentType<Record<string, unknown>> | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      const timer = copyTimerRef.current;
      if (timer) clearTimeout(timer);
      if (announceTimerRef.current) clearTimeout(announceTimerRef.current);
    };
  }, []);

  async function handleCopyDiff(text: string) {
    const result = await copyDiffText(text);
    if (!isMountedRef.current) return;
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    if (announceTimerRef.current) clearTimeout(announceTimerRef.current);
    setCopyStatus(result);
    const announcement =
      result === "copied"
        ? "Copied diff to clipboard."
        : "Could not copy diff to the clipboard. The browser did not allow clipboard access.";
    setStatusMessage("");
    announceTimerRef.current = setTimeout(() => {
      announceTimerRef.current = null;
      if (isMountedRef.current) setStatusMessage(announcement);
    }, 10);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (!isMountedRef.current) return;
      setCopyStatus("idle");
      setStatusMessage("");
    }, DIFF_COPY_RESET_MS);
  }

  // Requirement 38.6: Using Monaco when Monaco loads and a plain <pre> view otherwise
  useEffect(() => {
    let cancelled = false;

    // Dynamically attempt to import @monaco-editor/react only on client
    if (typeof window !== "undefined") {
      import("@monaco-editor/react")
        .then((mod) => {
          if (!cancelled) {
            const Editor = mod.default || mod.Editor;
            if (Editor) {
              setMonacoEditorComponent(() => Editor as unknown as React.ComponentType<Record<string, unknown>>);
              setMonacoLoaded(true);
            } else {
              setMonacoError(true);
            }
          }
        })
        .catch(() => {
          if (!cancelled) {
            setMonacoError(true);
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, []);

  // Requirement 38.11: When no task merged, state that there is no diff
  if (noTasksMerged || (!diff && (!initialHunks || initialHunks.length === 0))) {
    return (
      <div
        className="crypt-panel rounded-2xl p-8 text-center font-mono space-y-2"
        data-testid="reliquary-no-diff"
        data-ui-element="reliquary-diff"
        data-ui-state="empty"
      >
        <p className="text-sm font-semibold text-parchment">
          {emptyNotice ?? "There is no diff"}
        </p>
        <p className="text-xs text-dust">
          No tasks were merged into the integration head during this run.
        </p>
      </div>
    );
  }

  const effectiveHunks =
    initialHunks && initialHunks.length > 0
      ? initialHunks
      : parseDiffIntoHunks(diff ?? "");

  const fileList = Array.from(
    new Set(effectiveHunks.map((h) => h.file || "all.patch"))
  );

  const visibleHunks =
    selectedFile === "all"
      ? effectiveHunks
      : effectiveHunks.filter((h) => (h.file || "all.patch") === selectedFile);

  const fullRawText =
    diff ??
    effectiveHunks
      .map((h) => {
        const tag = `[Task: ${h.taskId ?? "M12.1"} | Rule: ${h.ruleId ?? "M2"}]`;
        return `${h.file ? `--- a/${h.file}\n+++ b/${h.file}\n` : ""}${h.header ?? "@@"} ${tag}\n${(h.lines ?? []).join("\n")}`;
      })
      .join("\n\n");

  const copyDiffLabel =
    copyStatus === "copied"
      ? "Copied"
      : copyStatus === "failed"
      ? "Copy failed"
      : "Copy diff";

  return (
    <div
      className="crypt-panel rounded-2xl overflow-hidden font-mono"
      data-testid="reliquary-diff-viewer"
      data-ui-element="reliquary-diff"
      data-ui-state="ready"
    >
      <div className="flex flex-wrap justify-between items-center gap-3 bg-[var(--bg-recessed)] px-5 py-3 border-b border-[var(--border-hairline)]">
        <div className="flex items-center gap-2.5 text-xs text-ash">
          <span>Hunks tagged by task ID and Grimoire rule:</span>
          <StatusPill
            tone="violet"
            label={`${effectiveHunks.length} hunks`}
            className="text-xs px-2.5 py-0.5 normal-case tracking-normal"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <span className="text-dust">
            View: {monacoLoaded && !monacoError && !usePlainPre ? "Monaco Editor" : "Plain View (<pre>)"}
          </span>
          {monacoLoaded && !monacoError && (
            <button
              type="button"
              onClick={() => {
                React.startTransition(() => {
                  setUsePlainPre((prev) => !prev);
                });
              }}
              className="crypt-btn-ghost crypt-btn-sm rounded-xl"
              data-testid="toggle-diff-view"
            >
              Switch to {usePlainPre ? "Monaco" : "Plain pre"}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleCopyDiff(fullRawText)}
            className={`crypt-btn-ghost crypt-btn-sm rounded-xl ${
              copyStatus === "copied" ? "crypt-stamp is-pressing" : ""
            }`}
            data-testid="copy-diff-button"
            data-copy-status={copyStatus}
            aria-label={`${copyDiffLabel} (unified diff)`}
          >
            {copyDiffLabel}
          </button>
          <span role="status" aria-live="polite" className="sr-only">
            {statusMessage}
          </span>
        </div>
      </div>

      {fileList.length > 0 && (!monacoLoaded || monacoError || usePlainPre) && (
        <div className="flex flex-wrap items-center gap-2 px-5 py-2.5 bg-[var(--bg-crypt)] border-b border-[var(--border-hairline)] text-xs">
          <span className="text-dust uppercase tracking-wider mr-1">Files:</span>
          <button
            type="button"
            aria-pressed={selectedFile === "all"}
            onClick={() => {
              React.startTransition(() => {
                setSelectedFile("all");
              });
            }}
            className={`px-2.5 py-1 rounded-lg border transition-colors cursor-pointer ${
              selectedFile === "all"
                ? "bg-[var(--kiro-purple-soft)] border-[var(--kiro-purple)] text-[var(--fg-bone)] font-semibold"
                : "bg-[var(--bg-recessed)] border-[var(--border-hairline)] text-ash hover:text-bone"
            }`}
          >
            All ({effectiveHunks.length})
          </button>
          {fileList.map((file) => {
            const count = effectiveHunks.filter((h) => (h.file || "all.patch") === file).length;
            const active = selectedFile === file;
            return (
              <button
                key={file}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  React.startTransition(() => {
                    setSelectedFile(file);
                  });
                }}
                className={`px-2.5 py-1 rounded-lg border transition-colors cursor-pointer ${
                  active
                    ? "bg-[var(--kiro-purple-soft)] border-[var(--kiro-purple)] text-[var(--fg-bone)] font-semibold"
                    : "bg-[var(--bg-recessed)] border-[var(--border-hairline)] text-ash hover:text-bone"
                }`}
              >
                {file} ({count})
              </button>
            );
          })}
        </div>
      )}

      {monacoLoaded && !monacoError && !usePlainPre && MonacoEditorComponent ? (
        <div className="crypt-tab-panel overflow-hidden" data-testid="monaco-diff-container">
          <MonacoEditorComponent
            height="500px"
            defaultLanguage="diff"
            theme="vs-dark"
            value={fullRawText}
            loading={
              <pre
                tabIndex={0}
                aria-label="Unified code diff fallback"
                data-testid="pre-diff-loading-fallback"
                className="crypt-well rounded-xl m-4 p-4 max-h-[500px] overflow-auto text-xs font-mono leading-relaxed whitespace-pre text-parchment"
              >
                {fullRawText}
              </pre>
            }
            options={{
              readOnly: true,
              minimap: { enabled: false },
              lineNumbers: "on",
              wordWrap: "on",
              scrollBeyondLastLine: false,
              fontSize: 12,
            }}
          />
        </div>
      ) : (
        <div
          key={selectedFile}
          className="crypt-tab-panel crypt-well rounded-xl m-4 p-4 max-h-[600px] overflow-auto space-y-4"
          data-testid="pre-diff-container"
        >
          {visibleHunks.map((hunk, idx) => {
            const taskId = hunk.taskId ?? `task-${idx + 1}`;
            const ruleId = hunk.ruleId ?? "M2";
            const tagLabel = `[Task: ${taskId} | Rule: ${ruleId}]`;
            const fileName = hunk.file || "all.patch";
            const collapseLockfile =
              selectedFile === "all" &&
              fileList.length > 1 &&
              LOCKFILE_RE.test(fileName);

            const hunkBody = (
              <>
                {hunk.header && (
                  <div className="text-xs text-parchment font-semibold pt-1 border-l-2 border-[var(--spectral-violet)] pl-2.5">
                    {hunk.header}
                  </div>
                )}

                <pre
                  tabIndex={0}
                  aria-label={`Code diff for ${fileName}`}
                  className="crypt-diff text-xs font-mono leading-relaxed whitespace-pre overflow-x-auto pt-1"
                >
                  {(hunk.lines ?? (hunk.rawText ? hunk.rawText.split("\n") : [])).map((line, lIdx) => {
                    let lineClass = "crypt-diff__line";
                    if (line.startsWith("+") && !line.startsWith("+++")) {
                      lineClass = "crypt-diff__line crypt-diff__line--add";
                    } else if (line.startsWith("-") && !line.startsWith("---")) {
                      lineClass = "crypt-diff__line crypt-diff__line--del";
                    } else if (line.startsWith("@@")) {
                      lineClass = "crypt-diff__line crypt-diff__line--hunk";
                    }
                    return (
                      <div key={lIdx} className={lineClass}>
                        {line}
                      </div>
                    );
                  })}
                </pre>
              </>
            );

            if (collapseLockfile) {
              return (
                <LockfileDiffHunk
                  key={hunk.id ?? idx}
                  idx={idx}
                  fileName={fileName}
                  lineCount={(hunk.lines ?? []).length}
                  tagLabel={tagLabel}
                >
                  {hunkBody}
                </LockfileDiffHunk>
              );
            }

            return (
              <div
                key={hunk.id ?? idx}
                className="space-y-2 border border-[var(--border-hairline)] rounded-xl bg-[var(--bg-crypt)] p-4"
                data-testid={`diff-hunk-${idx}`}
              >
                <div className="flex flex-wrap items-center justify-between text-xs pb-2 border-b border-[var(--border-hairline)] text-ash gap-2">
                  <div className="font-semibold text-parchment">
                    File: <span className="text-bone">{fileName}</span>
                  </div>
                  <div
                    className="px-2.5 py-0.5 rounded-md bg-amber-950/45 border border-[var(--arcane-amber-border)] text-[var(--state-wait-fg)] font-semibold text-xs"
                    data-testid={`hunk-tag-${idx}`}
                  >
                    <span aria-hidden="true">[#] </span>
                    {tagLabel}
                  </div>
                </div>

                {hunkBody}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export const DiffViewer = ReliquaryDiffViewer;
