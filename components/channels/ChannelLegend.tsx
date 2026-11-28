import React from "react";

export function ChannelLegend() {
  return (
    <div
      data-testid="channel-legend"
      className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-ash pt-2 border-t border-white/10"
    >
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block w-4 h-0.5 bg-[var(--kiro-purple)]"
        />
        <span>Dispatch / merged</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block w-4 border-t-2 border-[var(--arcane-amber)]"
        />
        <span>Ask / approval</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block w-4 border-t-2 border-dashed border-slate-400"
        />
        <span>CC</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block w-4 border-t border-[var(--crimson-seal)]"
        />
        <span>Denied</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block w-4 h-1 rounded bg-[var(--fg-bone)]"
        />
        <span>Current hop</span>
      </span>
    </div>
  );
}
