"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { describeOutcome, routes } from "@/lib/ui/run-routes";
import { StateGlyph } from "@/components/ui/StateGlyph";
import { StatusPill, type StatusPillProps } from "@/components/ui/StatusPill";
import { formatRecentRunDate } from "@/components/RecentRuns";

export interface HistoryRunItem {
  runId: string;
  url?: string;
  repository?: string;
  repo?: string;
  sha?: string;
  phase?: string;
  outcome?: string | null;
  sandboxId?: string | null;
  inviteCodeHash?: string | null;
  queuePosition?: number | null;
  caps?: Record<string, unknown> | null;
  pushTargetFork?: string | null;
  pushBranch?: string | null;
  pushFlag?: boolean;
  isPublished?: boolean;
  isRemoved?: boolean;
  metadata?: Record<string, unknown> | null;
  createdAt?: number;
  updatedAt?: number;
  startedAt?: number | null;
  endedAt?: number | null;
  date?: string;
  /** Roles that took part in the run, when the record carries them. */
  rolesUsed?: string[] | null;
  /** Engine version that produced the run, when the record carries it. */
  engineVersion?: string | null;
  /** How the run was recorded (for example "live"). */
  mode?: string | null;
  /** Build status before the run, when the record carries it. */
  beforeBuildStatus?: string | null;
  /** Build status after the run, when the record carries it. */
  afterBuildStatus?: string | null;
  /** Skeleton evidence (from `skeleton.raised` events), when the record carries it. */
  skeletons?: unknown;
  /** Distinct model ids from `skeleton.raised` events, when recorded. */
  models?: string[];
  /** The run report markdown, when the record carries it (engine version). */
  report?: string;
  reportMarkdown?: string;
}

export interface HistoryRunMetadataView {
  roles: string[];
  engineVersion: string | null;
  mode: string | null;
  beforeBuild: string | null;
  afterBuild: string | null;
}

/**
 * The recorded facts a History card may show when the run's files carry them:
 * the model ids come from `skeleton.raised` events and the engine version from
 * the run report / `run.json`. Anything the files do not carry stays null so
 * the card shows a quiet line instead of "not recorded".
 */
export interface HistoryRecordedFacts {
  models: string[];
  engineVersion: string | null;
}

/** A skeleton.raised-shaped record, as carried by the run's events or metadata. */
interface RecordedSkeletonLike {
  modelId?: unknown;
  model?: unknown;
}

function collectModelsFromSkeletons(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const models: string[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as RecordedSkeletonLike;
    const model =
      typeof rec.modelId === "string" && rec.modelId.trim().length > 0
        ? rec.modelId.trim()
        : typeof rec.model === "string" && rec.model.trim().length > 0
        ? rec.model.trim()
        : null;
    if (model && !models.includes(model)) models.push(model);
  }
  return models;
}

/**
 * Extracts the engine version from a run report's `Engine Version:` line, or
 * from a `run.json` metadata field, when present. Never invents a value.
 */
export function extractEngineVersionFromReport(markdown: unknown): string | null {
  if (typeof markdown !== "string" || markdown.length === 0) return null;
  const match = markdown.match(
    /Engine Version:[\s*]*`?([0-9a-zA-Z._-]+)/i
  );
  const value = match?.[1]?.trim();
  return value && value.length > 0 ? value : null;
}

/**
 * Derives the recorded model ids and engine version for a History row from the
 * record's own files: `skeletons` (from `skeleton.raised` events) and the run
 * report / metadata. Only values actually recorded are returned.
 */
export function describeRecordedFacts(
  run: HistoryRunItem & {
    skeletons?: unknown;
    report?: unknown;
    reportMarkdown?: unknown;
  }
): HistoryRecordedFacts {
  const meta =
    run.metadata && typeof run.metadata === "object" && !Array.isArray(run.metadata)
      ? (run.metadata as Record<string, unknown>)
      : {};

  const models = (() => {
    const direct = stringList(run.models);
    if (direct.length > 0) return direct;
    const fromSkeletons = collectModelsFromSkeletons(run.skeletons);
    if (fromSkeletons.length > 0) return fromSkeletons;
    return collectModelsFromSkeletons(meta.skeletons);
  })();

  const engineVersion = firstString(
    run.engineVersion,
    meta.engineVersion,
    meta.engine,
    meta.engineSha,
    extractEngineVersionFromReport(run.report),
    extractEngineVersionFromReport(run.reportMarkdown),
    extractEngineVersionFromReport(meta.report),
    extractEngineVersionFromReport(meta.reportMarkdown)
  );

  return { models, engineVersion };
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      out.push(entry.trim());
    }
  }
  return out;
}

/**
 * Derives the extra per-row facts (roles, engine version, recorded-on mode and
 * before/after build status) from the run record. Only values the record
 * actually carries are returned; anything absent stays null or "not recorded".
 */
export function describeRunMetadata(run: HistoryRunItem): HistoryRunMetadataView {
  const meta =
    run.metadata && typeof run.metadata === "object" && !Array.isArray(run.metadata)
      ? (run.metadata as Record<string, unknown>)
      : {};

  const roles = (() => {
    const direct = stringList(run.rolesUsed);
    if (direct.length > 0) return direct;
    const fromMeta = stringList(meta.rolesUsed ?? meta.roles);
    if (fromMeta.length > 0) return fromMeta;
    const skeletons = meta.skeletons;
    if (Array.isArray(skeletons)) {
      const fromSkeletons: string[] = [];
      for (const entry of skeletons) {
        if (entry && typeof entry === "object") {
          const role = (entry as Record<string, unknown>).role;
          if (typeof role === "string" && role.trim().length > 0) {
            fromSkeletons.push(role.trim());
          }
        }
      }
      if (fromSkeletons.length > 0) return fromSkeletons;
    }
    return [] as string[];
  })();

  const engineVersion = firstString(
    run.engineVersion,
    meta.engineVersion,
    meta.engine,
    meta.engineSha
  );

  const rawMode = firstString(run.mode, meta.mode, meta.recordedOn, meta.recordedMode);
  const mode = rawMode ? rawMode.toLowerCase() : null;

  const beforeBuild = firstString(
    run.beforeBuildStatus,
    meta.beforeBuildStatus,
    meta.beforeBuild,
    meta.buildBefore
  );
  const afterBuild = firstString(
    run.afterBuildStatus,
    meta.afterBuildStatus,
    meta.afterBuild,
    meta.buildAfter
  );

  return { roles, engineVersion, mode, beforeBuild, afterBuild };
}

export interface HistoryListProps {
  initialRuns?: HistoryRunItem[];
  limit?: number;
  /** Explicit error message (tests and SSR); when omitted the list fetches. */
  initialError?: string | null;
}

export function formatOutcome(outcome?: string | null, isRemoved?: boolean): string {
  if (isRemoved || outcome === "Removed by the owner") {
    return "Removed by the owner";
  }
  if (!outcome) {
    return describeOutcome(outcome).label;
  }
  const normalized = outcome.toLowerCase();
  const described = describeOutcome(normalized);
  if (
    described.tone === "neutral" &&
    normalized !== "cancelled" &&
    described.label === normalized
  ) {
    return outcome;
  }
  return described.label;
}

export function formatDuration(startedAt?: number | null, endedAt?: number | null): string | null {
  if (typeof startedAt !== "number" || typeof endedAt !== "number" || endedAt < startedAt) {
    return null;
  }
  const totalSeconds = Math.max(0, Math.floor((endedAt - startedAt) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function getOutcomeTone(
  outcome?: string | null,
  isRemoved?: boolean
): StatusPillProps["tone"] {
  if (isRemoved || outcome === "Removed by the owner") {
    return "crimson";
  }
  const o = (outcome || "").toLowerCase();
  if (o === "failed") {
    return "crimson";
  }
  return describeOutcome(o).tone;
}

type OutcomeFilter = "all" | "resurrected" | "partial" | "other";

export function HistoryList({ initialRuns, limit, initialError }: HistoryListProps) {
  const [runs, setRuns] = useState<HistoryRunItem[]>(initialRuns ?? []);
  const [loading, setLoading] = useState<boolean>(initialRuns === undefined);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [appliedSearchQuery, setAppliedSearchQuery] = useState<string>("");
  const [outcomeFilter, setOutcomeFilter] = useState<OutcomeFilter>("all");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const focusRafRef = useRef<number | null>(null);

  /**
   * Moves focus back to the search input on the next animation frame so a
   * Clear / Reset Filters button can unmount without dropping focus onto
   * `document.body`. Any frame still queued from a previous call is cancelled
   * first, and the frame is cancelled again on unmount.
   */
  const focusSearchInput = () => {
    if (focusRafRef.current !== null) {
      cancelAnimationFrame(focusRafRef.current);
    }
    focusRafRef.current = requestAnimationFrame(() => {
      focusRafRef.current = null;
      searchInputRef.current?.focus();
    });
  };

  useEffect(() => {
    return () => {
      if (focusRafRef.current !== null) {
        cancelAnimationFrame(focusRafRef.current);
        focusRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (initialRuns !== undefined) {
      return;
    }
    let cancelled = false;

    async function fetchHistory() {
      try {
        setLoading(true);
        setError(null);
        const query = typeof limit === "number" ? `?limit=${encodeURIComponent(limit)}` : "";
        const res = await fetch(`/api/history${query}`);
        if (!res.ok) {
          if (!cancelled) {
            setError("Unable to load recorded runs.");
            setLoading(false);
          }
          return;
        }
        const data = await res.json();
        if (!cancelled) {
          if (Array.isArray(data)) {
            setRuns(data);
          } else {
            setRuns([]);
          }
          setLoading(false);
        }
      } catch {
        if (!cancelled) {
          setError("Unable to load recorded runs.");
          setLoading(false);
        }
      }
    }

    fetchHistory();
    return () => {
      cancelled = true;
    };
  }, [initialRuns, limit]);

  // Filter to show only runs with an admin.publish event (Requirement 33.3)
  const publishedRuns = useMemo(
    () => runs.filter((r) => r.isPublished !== false),
    [runs]
  );

  const filteredRuns = useMemo(() => {
    const q = appliedSearchQuery.trim().toLowerCase();
    return publishedRuns.filter((run) => {
      const o = (run.outcome || "").toLowerCase();
      if (outcomeFilter === "resurrected") {
        if (o !== "resurrected" && o !== "resurrected_build_only" && o !== "healthy_already") {
          return false;
        }
      } else if (outcomeFilter === "partial") {
        if (o !== "partial") {
          return false;
        }
      } else if (outcomeFilter === "other") {
        if (
          o === "resurrected" ||
          o === "resurrected_build_only" ||
          o === "healthy_already" ||
          o === "partial"
        ) {
          return false;
        }
      }

      if (!q) {
        return true;
      }
      const repoText = (run.repository || run.repo || run.url || "").toLowerCase();
      const shaText = (run.sha || "").toLowerCase();
      const idText = (run.runId || "").toLowerCase();
      return repoText.includes(q) || shaText.includes(q) || idText.includes(q);
    });
  }, [publishedRuns, appliedSearchQuery, outcomeFilter]);

  if (loading) {
    return (
      <div
        data-testid="history-loading"
        data-ui-element="history-list"
        data-ui-state="loading"
        className="crypt-panel crypt-enter rounded-2xl p-6 text-ash text-sm font-mono flex items-center gap-3"
      >
        <span className="w-2 h-2 rounded-full bg-[var(--kiro-purple)] crypt-pulse" aria-hidden="true" />
        <span>Loading recorded runs...</span>
      </div>
    );
  }

  if (error) {
    return (
      <div
        data-testid="history-error"
        data-ui-element="history-list"
        data-ui-state="error"
        className="crypt-notice crypt-notice--fail crypt-enter rounded-2xl p-6 text-[var(--state-fail-fg)] text-sm font-mono flex flex-col sm:flex-row sm:items-center justify-between gap-4"
      >
        <div className="flex items-center gap-3">
          <StateGlyph family="fail" variant="cross" />
          <span>{error}</span>
        </div>
        <Link
          href={routes.gate()}
          transitionTypes={["ritual-back"]}
          className="crypt-btn-ghost crypt-btn-sm rounded-xl shrink-0"
        >
          Return to Gate
        </Link>
      </div>
    );
  }

  if (publishedRuns.length === 0) {
    return (
      <div
        data-testid="history-empty"
        data-ui-element="history-list"
        data-ui-state="empty"
        className="crypt-panel crypt-enter rounded-2xl empty-state text-ash text-sm font-mono"
      >
        <StateGlyph family="idle" variant="coffin" className="w-9 h-9 text-ash" />
        <h2 className="font-serif-ritual text-xl font-bold text-bone">
          No recorded runs yet
        </h2>
        <p className="text-xs text-ash m-0">
          No recorded runs have been published yet.
        </p>
      </div>
    );
  }

  const filterButtons: { key: OutcomeFilter; label: string }[] = [
    { key: "all", label: `All (${publishedRuns.length})` },
    { key: "resurrected", label: "Resurrected" },
    { key: "partial", label: "Partial" },
    { key: "other", label: "Other Outcomes" },
  ];

  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const next = e.target.value;
    setSearchQuery(next);
    React.startTransition(() => {
      setAppliedSearchQuery(next);
    });
  };

  const handleClearSearch = () => {
    setSearchQuery("");
    React.startTransition(() => {
      setAppliedSearchQuery("");
    });
    focusSearchInput();
  };

  const handleResetFilters = () => {
    setSearchQuery("");
    React.startTransition(() => {
      setAppliedSearchQuery("");
      setOutcomeFilter("all");
    });
    focusSearchInput();
  };

  // Display failed, partial and cancelled runs with the same weight as successful ones (Requirement 33.5)
  return (
    <div
      data-testid="history-list"
      data-ui-element="history-list"
      data-ui-state="populated"
      className="space-y-5 font-mono"
    >
      {/* Vault Filter & Search Bar */}
      <div className="crypt-panel rounded-2xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="crypt-well rounded-xl flex items-center gap-2 px-3.5 py-2 flex-1 max-w-md transition-colors duration-150 motion-reduce:transition-none focus-within:border-[var(--kiro-purple)]">
          <span className="text-xs text-dust select-none">vault://</span>
          <input
            ref={searchInputRef}
            type="search"
            data-testid="history-search"
            value={searchQuery}
            onChange={handleSearchChange}
            placeholder="Filter by owner/repo, runId, or SHA..."
            aria-label="Filter recorded history"
            className="w-full bg-transparent text-xs text-bone placeholder:text-dust focus:outline-none"
          />
          {searchQuery.length > 0 && (
            <button
              type="button"
              data-testid="history-clear-search"
              onClick={handleClearSearch}
              aria-label="Clear search"
              className="crypt-btn-ghost crypt-btn-sm rounded-lg shrink-0 crypt-enter"
            >
              Clear
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter by outcome">
          {filterButtons.map((btn) => {
            const active = outcomeFilter === btn.key;
            return (
              <button
                key={btn.key}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  React.startTransition(() => {
                    setOutcomeFilter(btn.key);
                  });
                }}
                className={`px-3 py-1.5 rounded-xl text-xs border transition-colors cursor-pointer ${
                  active
                    ? "bg-[var(--kiro-purple-soft)] border-[var(--kiro-purple)] text-[var(--fg-bone)] font-semibold"
                    : "bg-[var(--bg-recessed)] border-[var(--border-hairline)] text-ash hover:text-bone hover:border-[var(--border-engraved)]"
                }`}
              >
                {btn.label}
              </button>
            );
          })}
        </div>
      </div>

      {filteredRuns.length === 0 ? (
        <div className="crypt-panel crypt-enter rounded-2xl p-8 text-center text-xs text-ash space-y-3">
          <p>No published entries match the current vault filter.</p>
          <button
            type="button"
            data-testid="history-reset-filters"
            onClick={handleResetFilters}
            className="crypt-btn-ghost crypt-btn-sm rounded-xl"
          >
            Reset filters
          </button>
        </div>
      ) : (
        <div key={outcomeFilter} className="crypt-tab-panel space-y-4">
          {filteredRuns.map((run) => {
            const repoDisplay =
              run.repository || run.repo || run.url || "unknown repository";
            const dateInfo = formatRecentRunDate(run);
            const isRemoved = Boolean(run.isRemoved || run.outcome === "Removed by the owner");
            const outcomeDisplay = formatOutcome(run.outcome, isRemoved);
            const outcomeTone = getOutcomeTone(run.outcome, isRemoved);
            const shortSha = run.sha ? run.sha.slice(0, 7) : null;
            const durationDisplay = formatDuration(run.startedAt, run.endedAt);
            const meta = describeRunMetadata(run);
            const facts = describeRecordedFacts(run);
            const modeLabel =
              meta.mode === "live"
                ? "Recorded live run"
                : meta.mode
                ? `Recorded ${meta.mode} run`
                : null;
            const modelLabel =
              facts.models.length > 0 ? facts.models.join(", ") : null;
            const engineLabel = facts.engineVersion;
            const buildLabel =
              meta.beforeBuild || meta.afterBuild
                ? `before ${meta.beforeBuild ?? "not recorded"} -> after ${
                    meta.afterBuild ?? "not recorded"
                  }`
                : null;
            // Usage, cost and model were not tracked for every run. When none of
            // them was recorded, collapse to one quiet line instead of a grid of
            // "not recorded" or fake zeros (honesty rule: never invent a number).
            const hasRecordedFacts =
              modelLabel !== null ||
              engineLabel !== null ||
              meta.roles.length > 0 ||
              buildLabel !== null;

            return (
              <article
                key={run.runId}
                data-testid={`history-run-${run.runId}`}
                data-ui-element="history-list-row"
                data-ui-state={isRemoved ? "hidden" : "populated"}
                className="crypt-panel crypt-card-interactive rounded-2xl p-5 sm:p-6 hover:border-[var(--spectral-violet-border)] hover:bg-[var(--bg-slab-hover)] flex flex-col lg:flex-row lg:items-center justify-between gap-5"
              >
                <div className="flex items-start gap-4 min-w-0">
                  <div className="crypt-well rounded-xl p-2.5 shrink-0 hidden sm:flex items-center justify-center">
                    <StateGlyph
                      family={isRemoved ? "fail" : "idle"}
                      variant={isRemoved ? "seal-broken" : "coffin"}
                      className="w-5 h-5"
                    />
                  </div>
                  <div className="space-y-2.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      {isRemoved ? (
                        <span
                          data-testid="removed-run-label"
                          className="px-2.5 py-0.5 rounded-md text-xs uppercase tracking-wider font-semibold bg-rose-950/50 text-[var(--state-fail-fg)] border border-[var(--crimson-seal-border)]"
                        >
                          Removed by the owner
                        </span>
                      ) : null}
                      <StatusPill
                        tone={outcomeTone}
                        label={outcomeDisplay}
                        testId="history-run-outcome"
                        uiState={isRemoved ? "removed" : (run.outcome || "unknown").toLowerCase()}
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      <span
                        data-testid="history-run-repo"
                        className="text-base font-semibold text-bone break-all"
                      >
                        {repoDisplay}
                      </span>
                      {shortSha ? (
                        <span
                          data-testid="history-run-sha"
                          className="crypt-well rounded-md text-xs px-2 py-0.5 text-ash border-[var(--border-hairline)]"
                        >
                          @{shortSha}
                        </span>
                      ) : null}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-ash">
                      {modeLabel ? (
                        <span
                          data-testid="history-run-mode"
                          className="crypt-well rounded-md px-2.5 py-0.5 text-xs uppercase tracking-wider text-parchment border border-[var(--border-hairline)]"
                        >
                          {modeLabel}
                        </span>
                      ) : null}
                      {modelLabel ? (
                        <span data-testid="history-run-model" className="text-dust">
                          Model:{" "}
                          <span className="text-parchment">{modelLabel}</span>
                        </span>
                      ) : null}
                      {meta.roles.length > 0 ? (
                        <span data-testid="history-run-roles" className="text-dust">
                          Roles:{" "}
                          <span className="text-parchment">
                            {meta.roles.join(", ")}
                          </span>
                        </span>
                      ) : null}
                      {buildLabel ? (
                        <span data-testid="history-run-build-status" className="text-dust">
                          Build: <span className="text-parchment">{buildLabel}</span>
                        </span>
                      ) : null}
                      {!hasRecordedFacts ? (
                        <span className="text-dust">
                          Run details not recorded for this run
                        </span>
                      ) : null}
                    </div>

                    <details
                      data-testid={`history-run-details-${run.runId}`}
                      className="text-xs text-dust"
                    >
                      <summary className="cursor-pointer select-none w-fit text-xs text-ash hover:text-bone focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)] rounded">
                        Details
                      </summary>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-dust">
                        <span data-testid="history-run-id">id:{run.runId}</span>
                        {engineLabel ? (
                          <span
                            data-testid="history-run-engine"
                            title={engineLabel}
                          >
                            Engine:{" "}
                            <span className="text-parchment">
                              {engineLabel.length > 12
                                ? engineLabel.slice(0, 12)
                                : engineLabel}
                            </span>
                          </span>
                        ) : null}
                      </div>
                    </details>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row lg:flex-col sm:items-center lg:items-end gap-3 lg:shrink-0">
                  <div className="flex flex-wrap items-center gap-3 text-xs text-ash">
                    {durationDisplay ? (
                      <span
                        data-testid="history-run-duration"
                        className="crypt-well rounded-md px-2.5 py-0.5 text-xs text-parchment tabular-nums"
                      >
                        {durationDisplay}
                      </span>
                    ) : null}
                    {dateInfo.iso ? (
                      <time
                        dateTime={dateInfo.iso}
                        data-testid="history-run-date"
                        className="text-xs text-dust tabular-nums"
                      >
                        {dateInfo.label}
                      </time>
                    ) : (
                      <span data-testid="history-run-date" className="text-xs text-dust tabular-nums">
                        {dateInfo.label}
                      </span>
                    )}
                  </div>

                  {!isRemoved ? (
                    <div className="flex items-center gap-2">
                      <Link
                        href={`/replay/${encodeURIComponent(run.runId)}`}
                        transitionTypes={["ritual-forward"]}
                        data-testid={`history-replay-link-${run.runId}`}
                        className="crypt-btn-primary px-3.5 py-2 rounded-xl text-xs whitespace-nowrap inline-flex items-center gap-1.5"
                      >
                        <span aria-hidden="true">▶</span>
                        <span>Replay Run</span>
                      </Link>
                      <Link
                        href={`/runs/${encodeURIComponent(run.runId)}/relic`}
                        transitionTypes={["ritual-forward"]}
                        data-testid={`history-relic-link-${run.runId}`}
                        className="crypt-btn-ghost px-3.5 py-2 rounded-xl text-xs whitespace-nowrap"
                      >
                        Inspect Relics
                      </Link>
                    </div>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
