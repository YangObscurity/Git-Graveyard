import React from "react";

export function CryptLegend() {
  return (
    <div
      data-testid="crypt-legend"
      className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-ash pt-2 border-t border-white/10"
    >
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block w-4 h-0.5 bg-[var(--kiro-purple)]"
        />
        <span>Merged / done</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block w-3 h-3 rounded-sm border-2 border-[var(--kiro-purple)] shadow-[0_0_8px_rgba(144,70,255,0.6)]"
        />
        <span>Running</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block w-4 border-t-2 border-dashed border-[var(--arcane-amber)]"
        />
        <span>Waiting (Needs you)</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block w-4 border-t-2 border-dashed border-[var(--crimson-seal)]"
        />
        <span>Rejected</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block w-4 border-t border-dashed border-slate-500 opacity-60"
        />
        <span>Superseded / skipped</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span
          aria-hidden="true"
          className="inline-block w-4 border-t border-slate-400"
        />
        <span>Message</span>
      </span>
    </div>
  );
}
