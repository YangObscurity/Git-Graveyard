"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { describeOutcome } from "@/lib/ui/run-routes";
import { CryptOrnament } from "./ui/CryptOrnament";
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
        <CryptOrnament kind="candle" size="sm" flicker />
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
        const dateDisplay =
          run.date ||
          (run.createdAt ? new Date(run.createdAt).toISOString() : "unknown date");
        const outcomeInfo = run.outcome ? describeOutcome(run.outcome) : null;
        const outcomeDisplay = outcomeInfo ? outcomeInfo.label : "in progress";
        const tone: StatusPillProps["tone"] = outcomeInfo
          ? outcomeInfo.tone
          : getOutcomeTone(outcomeDisplay);
        const isLivePulse = !run.outcome;

        return (
          <li
            key={run.runId}
            data-testid={`recent-run-${run.runId}`}
            className="headstone-row items-start hover:bg-[var(--bg-slab-hover)] transition-colors"
          >
            <CryptOrnament
              kind="arch-sigil"
              className="headstone-row__glyph w-5 h-5 text-[var(--fg-ash)] mt-0.5"
            />
            <div className="headstone-row__main min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  data-testid="recent-run-repo"
                  className="font-semibold text-sm text-[var(--fg-bone)] truncate"
                >
                  {repoDisplay}
                </span>
                <span
                  data-testid="recorded-run-label"
                  className="px-2 py-0.5 rounded-[var(--radius-tag)] text-xs font-semibold bg-[var(--bg-recessed)] text-[var(--fg-ash)] border border-[var(--border-hairline)] shrink-0"
                >
                  Recorded run
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2.5 text-xs">
                <StatusPill
                  testId="recent-run-outcome"
                  tone={tone}
                  pulse={isLivePulse}
                  label={outcomeDisplay}
                />
                <span
                  data-testid="recent-run-date"
                  className="text-[var(--fg-dust)] tabular-nums"
                >
                  {dateDisplay}
                </span>
              </div>
            </div>
            <div className="headstone-row__actions flex flex-wrap items-center gap-2">
              <Link
                href={`/replay/${encodeURIComponent(run.runId)}`}
                className="crypt-btn-ghost crypt-btn-sm text-xs"
              >
                Replay
              </Link>
              <Link
                href={`/runs/${encodeURIComponent(run.runId)}/relic`}
                className="crypt-btn-ghost crypt-btn-sm text-xs"
              >
                Relics
              </Link>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
