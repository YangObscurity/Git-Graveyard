import React from "react";
import type { CurrentEventDetail } from "@/lib/ui/crypt-map-model";

export interface EventPanelProps {
  current: CurrentEventDetail | null;
  reducedMotion?: boolean;
}

function formatUtcTimestamp(ts: number | null): {
  label: string;
  iso?: string;
} {
  if (ts === null || !Number.isFinite(ts)) {
    return { label: "Not reported" };
  }
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) {
    return { label: "Not reported" };
  }
  const iso = date.toISOString();
  return {
    label: `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`,
    iso,
  };
}

export function EventPanel({ current, reducedMotion = false }: EventPanelProps) {
  if (!current) {
    return (
      <section
        data-testid="event-panel"
        aria-label="Current event details"
        className="crypt-panel p-4 space-y-2"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-mono text-sm font-bold text-bone">
            Event detail
          </h3>
          <span className="text-xs text-ash">Cursor at 0</span>
        </div>
        <p className="text-xs text-parchment">
          No event selected yet. Step forward or press Play to inspect events.
        </p>
      </section>
    );
  }

  const actor = current.actor ?? "Not reported";
  // An event without a recipient (artifact.ready, run.phase…) has no arrow.
  const target = current.target ?? null;
  const utc = formatUtcTimestamp(current.ts);

  return (
    <section
      data-testid="event-panel"
      aria-label="Current event details"
      className="crypt-panel p-4"
    >
      <div className={reducedMotion ? "space-y-3" : "space-y-3 crypt-enter"}>
        <div
          key={current.seq}
          className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2.5"
        >
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="font-mono text-xs font-bold px-2 py-0.5 rounded bg-[var(--bg-recessed)] border border-white/15 text-bone t-num">
              #{current.seq}
            </span>
            <h3
              data-testid="event-panel-header"
              className="font-mono text-sm font-bold text-bone truncate"
            >
              {target ? (
                <>
                  {actor} &rarr; {target}
                </>
              ) : (
                actor
              )}
            </h3>
            <span className="font-mono text-xs px-2 py-0.5 rounded bg-[var(--kiro-purple-soft)] border border-[var(--spectral-violet-border)] text-bone">
              {current.kind}
            </span>
          </div>

          <div className="font-mono text-xs text-ash shrink-0">
            {utc.iso ? (
              <time dateTime={utc.iso} data-testid="event-panel-time">
                {utc.label}
              </time>
            ) : (
              <span data-testid="event-panel-time">{utc.label}</span>
            )}
          </div>
        </div>

        <div className="text-xs font-semibold text-parchment">
          {current.title}
        </div>

        <div
          data-testid="event-panel-body"
          tabIndex={0}
          aria-label="Event payload body"
          className="crypt-well p-3 max-h-56 overflow-y-auto focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]"
        >
          <pre className="font-mono text-xs leading-relaxed text-parchment whitespace-pre-wrap break-words m-0">
            {current.bodyMarkdown}
          </pre>
        </div>
      </div>
    </section>
  );
}
