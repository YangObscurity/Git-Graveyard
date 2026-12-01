"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { describeOutcome } from "@/lib/ui/run-routes";
import { Mascot, type MascotState } from "./ui/Mascot";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill, type StatusPillProps } from "./ui/StatusPill";

export interface RecentRunItem {
  runId: string;
  repository?: string;
  repo?: string;
  url?: string;
  date?: string;
  outcome?: string | null;
  sha?: string;
  createdAt?: number;
}

export interface RecentRunsProps {
  limit?: number;
  initialRuns?: RecentRunItem[];
}

const UTC_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export function formatRecentRunDate(run: Pick<RecentRunItem, "date" | "createdAt">): {
  iso: string | null;
  label: string;
} {
  const raw =
    run.date ||
    (typeof run.createdAt === "number" ? new Date(run.createdAt).toISOString() : "");
  if (!raw) {
    return { iso: null, label: "unknown date" };
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return { iso: raw, label: raw };
  }
  const iso = parsed.toISOString();
  const mon = UTC_MONTHS[parsed.getUTCMonth()];
  const day = parsed.getUTCDate();
  const year = parsed.getUTCFullYear();
  const hh = String(parsed.getUTCHours()).padStart(2, "0");
  const mm = String(parsed.getUTCMinutes()).padStart(2, "0");
  return { iso, label: `${mon} ${day}, ${year} · ${hh}:${mm} UTC` };
}

function getOutcomeTone(outcome: string): StatusPillProps["tone"] {
  const normalized = outcome.trim().toLowerCase();
  if (
    normalized === "resurrected" ||
    normalized === "passed" ||
    normalized === "completed"
  ) {
    return "emerald";
  }
  if (
    normalized === "partial" ||
    normalized === "in progress" ||
    normalized === "running" ||
    normalized === "queued" ||
    normalized === "paused"
  ) {
    return "amber";
  }
  if (
    normalized === "unresurrectable" ||
    normalized === "failed" ||
    normalized === "stopped" ||
    normalized === "cancelled"
  ) {
    return "crimson";
  }
  return "neutral";
}

function getMascotState(tone: StatusPillProps["tone"], isLivePulse: boolean): MascotState {
  if (isLivePulse) return "working";
  if (tone === "emerald") return "done";
  if (tone === "crimson") return "failed";
  if (tone === "amber") return "working";
  return "idle";
}

export function RecentRuns({ limit = 5, initialRuns }: RecentRunsProps) {
  const [runs, setRuns] = useState<RecentRunItem[]>(initialRuns ?? []);
  const [loading, setLoading] = useState<boolean>(!initialRuns);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialRuns) {
      return;
    }
    let cancelled = false;

    async function fetchRuns() {
      try {
        setLoading(true);
        setError(null);
        const res = await fetch(`/api/history?limit=${encodeURIComponent(limit)}`);
        if (!res.ok) {
          if (!cancelled) {
            setError("Unable to load recent runs.");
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
          setError("Unable to load recent runs.");
          setLoading(false);
        }
      }
    }

    fetchRuns();
    return () => {
      cancelled = true;
    };
  }, [limit, initialRuns]);

  if (loading) {
    return (
      <div
        data-testid="recent-runs-loading"
        data-ui-element="recent-runs"
        data-ui-state="loading"
        className="crypt-panel p-4 text-[var(--fg-ash)] text-xs font-mono flex items-center gap-3"
      >
        <Mascot role="scribe" size={24} state="working" />
        <span>Loading recent runs...</span>
      </div>
    );
  }

  if (error) {
    return (
      <div
        data-testid="recent-runs-error"
        data-ui-element="recent-runs"
        data-ui-state="error"
        className="crypt-panel crypt-notice crypt-notice--fail p-4 text-[var(--state-fail-fg)] text-xs font-mono"
      >
        <StateGlyph family="fail" />
        <span>{error}</span>
      </div>
    );
  }

  if (runs.length === 0) {
    return (
      <div
        data-testid="recent-runs-empty"
        data-ui-element="recent-runs"
        data-ui-state="empty"
        className="crypt-panel p-6 text-center space-y-2"
      >
        <StateGlyph family="idle" variant="coffin" className="w-6 h-6 mx-auto" />
        <h3 className="text-sm font-semibold text-[var(--fg-bone)]">
          No Recorded Runs
        </h3>
        <p className="text-xs text-[var(--fg-ash)] font-mono">
          No recorded runs yet.
        </p>
      </div>
    );
  }

  return (
    <ul
      data-testid="recent-runs-list"
      data-ui-element="recent-runs"
      data-ui-state="populated"
      className="crypt-panel divide-y divide-[var(--border-hairline)] overflow-hidden font-mono list-none m-0 p-0"
    >
      {runs.map((run) => {
        const repoDisplay =
          run.repository || run.repo || run.url || "unknown repository";
        const dateInfo = formatRecentRunDate(run);
        const outcomeInfo = run.outcome ? describeOutcome(run.outcome) : null;
        const outcomeDisplay = outcomeInfo ? outcomeInfo.label : "in progress";
        const tone: StatusPillProps["tone"] = outcomeInfo
          ? outcomeInfo.tone
          : getOutcomeTone(outcomeDisplay);
        const isLivePulse = !run.outcome;
        const mascotState = getMascotState(tone, isLivePulse);

        return (
          <li
            key={run.runId}
            data-testid={`recent-run-${run.runId}`}
            className="p-4 sm:px-5 sm:py-4 space-y-2.5 hover:bg-[var(--bg-slab-hover)] transition-colors duration-200 motion-reduce:transition-none"
          >
            {/* Row 1: mascot inline with repo name + Recorded run badge */}
            <div className="flex items-center justify-between gap-2.5 min-w-0">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <Mascot role="scribe" size={20} state={mascotState} />
                <span
                  data-testid="recent-run-repo"
                  title={repoDisplay}
                  className="font-semibold text-sm text-[var(--fg-bone)] truncate"
                >
                  {repoDisplay}
                </span>
              </div>
              <span
                data-testid="recorded-run-label"
                className="px-2 py-0.5 rounded-[var(--radius-tag)] text-xs font-semibold bg-[var(--bg-recessed)] text-[var(--fg-ash)] border border-[var(--border-hairline)] shrink-0"
              >
                Recorded run
              </span>
            </div>

            {/* Row 2: outcome pill + formatted UTC date + actions */}
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 text-xs">
              <div className="flex flex-wrap items-center gap-2.5 min-w-0">
                <StatusPill
                  testId="recent-run-outcome"
                  tone={tone}
                  pulse={isLivePulse}
                  label={outcomeDisplay}
                />
                {dateInfo.iso ? (
                  <time
                    dateTime={dateInfo.iso}
                    data-testid="recent-run-date"
                    title={dateInfo.iso}
                    className="text-[var(--fg-dust)] tabular-nums"
                  >
                    {dateInfo.label}
                  </time>
                ) : (
                  <span
                    data-testid="recent-run-date"
                    className="text-[var(--fg-dust)] tabular-nums"
                  >
                    {dateInfo.label}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Link
                  href={`/replay/${encodeURIComponent(run.runId)}`}
                  transitionTypes={["ritual-forward"]}
                  className="crypt-card-interactive crypt-btn-ghost crypt-btn-sm text-xs"
                >
                  Replay
                </Link>
                <Link
                  href={`/runs/${encodeURIComponent(run.runId)}/relic`}
                  transitionTypes={["ritual-forward"]}
                  className="crypt-card-interactive crypt-btn-ghost crypt-btn-sm text-xs"
                >
                  Relics
                </Link>
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
