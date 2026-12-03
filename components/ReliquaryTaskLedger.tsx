"use client";

import React from "react";
import type { TaskState } from "@/lib/events/types";
import { StatusPill, type StatusPillProps } from "@/components/ui/StatusPill";
import { StateGlyph } from "@/components/ui/StateGlyph";
import { Mascot, type MascotRole, type MascotState } from "@/components/ui/Mascot";

export interface TaskLedgerItem {
  id: string;
  title?: string;
  description?: string;
  role?: string;
  state: TaskState | string;
  attempts: number;
  verdict?: "approve" | "reject" | string | null;
  reasons?: readonly (string | { message?: string; ref?: string; reason?: string })[] | null;
}

export interface ReliquaryTaskLedgerProps {
  tasks?: TaskLedgerItem[];
  emptyMessage?: string;
}

function resolveTaskMascotRole(task: TaskLedgerItem): MascotRole {
  const role = (task.role || "").toLowerCase();
  if (
    role === "necromancer" ||
    role === "planner" ||
    role === "exhumer" ||
    role === "bonesetter" ||
    role === "soul-stitcher" ||
    role === "warden" ||
    role === "scribe"
  ) {
    return role;
  }
  const text = `${task.id} ${task.title ?? ""}`.toLowerCase();
  if (text.includes("lockfile") || text.includes("install") || text.includes("build") || text.includes("dep") || text.includes("package")) {
    return "bonesetter";
  }
  if (text.includes("plan") || text.includes("pact")) return "planner";
  if (text.includes("exhum") || text.includes("cert")) return "exhumer";
  if (text.includes("warden") || text.includes("audit")) return "warden";
  if (text.includes("report") || text.includes("scribe")) return "scribe";
  return "soul-stitcher";
}

function resolveTaskMascotState(state: string): MascotState {
  const s = state.toLowerCase();
  if (s === "merged" || s === "completed" || s === "done") return "done";
  if (s === "failed" || s === "rejected") return "failed";
  if (s === "running") return "working";
  return "idle";
}

export function ReliquaryTaskLedger({
  tasks,
  emptyMessage,
}: ReliquaryTaskLedgerProps) {
  if (!tasks || tasks.length === 0) {
    return (
      <div
        className="crypt-panel rounded-2xl p-8 text-center font-mono space-y-2"
        data-testid="reliquary-empty-tasks"
        data-ui-element="reliquary-ledger"
        data-ui-state="empty"
      >
        <p className="text-sm text-ash">
          {emptyMessage ?? "No tasks recorded."}
        </p>
      </div>
    );
  }

  function resolveStateTone(state: string): StatusPillProps["tone"] {
    const s = state.toLowerCase();
    if (s === "merged") return "emerald";
    if (s === "failed" || s === "rejected") return "crimson";
    if (s === "abandoned" || s === "skipped") return "neutral";
    return "amber";
  }

  function renderStateBadge(state: string) {
    return (
      <StatusPill
        tone={resolveStateTone(state)}
        label={state}
        className="text-xs px-2.5 py-0.5 normal-case tracking-wide"
      />
    );
  }

  function renderVerdictBadge(verdict?: string | null) {
    if (!verdict || verdict === "-") {
      return <span className="text-dust font-mono">-</span>;
    }
    const v = verdict.toLowerCase();
    if (v === "approve") {
      return (
        <div className="inline-flex items-center gap-2">
          <Mascot role="warden" size={28} state="done" />
          <StatusPill
            tone="emerald"
            label="approve"
            icon={<StateGlyph family="risen" variant="seal" />}
            className="text-xs px-2.5 py-0.5 normal-case tracking-wide"
          />
        </div>
      );
    }
    if (v === "reject") {
      return (
        <div className="inline-flex items-center gap-2">
          <Mascot role="warden" size={28} state="failed" />
          <StatusPill
            tone="crimson"
            label="reject"
            className="text-xs px-2.5 py-0.5 normal-case tracking-wide"
          />
        </div>
      );
    }
    return <span className="text-parchment font-mono">{verdict}</span>;
  }

  function formatReasons(reasons?: readonly (string | { message?: string; ref?: string; reason?: string })[] | null) {
    if (!reasons || reasons.length === 0) {
      return <span className="text-dust">-</span>;
    }

    return (
      <ul className="space-y-1.5 list-none p-0 m-0">
        {reasons.map((r, i) => {
          let text = "";
          let ref: string | undefined = undefined;
          if (typeof r === "string") {
            text = r;
          } else if (r && typeof r === "object") {
            text = r.message || r.reason || JSON.stringify(r);
            ref = r.ref;
          }
          return (
            <li key={i} className="text-parchment text-xs flex flex-wrap items-baseline gap-1.5">
              <span>{text}</span>
              {ref && (
                <span className="crypt-well text-xs text-[var(--state-risen-fg)] px-2 py-0.5 rounded font-mono">
                  {ref}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    );
  }

  const showVerdict = tasks.some((t) =>
    Boolean(t.verdict && String(t.verdict).trim() !== "" && t.verdict !== "-")
  );
  const showReasons = tasks.some((t) => Boolean(t.reasons && t.reasons.length > 0));

  return (
    <div
      className="space-y-3 font-mono"
      data-testid="task-ledger-container"
      data-ui-element="reliquary-ledger"
      data-ui-state="populated"
    >
      <div className="crypt-panel rounded-2xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="crypt-table w-full text-left border-collapse text-sm" data-testid="task-ledger-table">
            <thead>
              <tr className="border-b border-[var(--border-engraved)] bg-[var(--bg-recessed)] text-xs text-ash uppercase tracking-wider">
                <th className="px-4 py-2.5">Task ID</th>
                <th className="px-4 py-2.5 w-px whitespace-nowrap">Final State</th>
                <th className="px-4 py-2.5 w-px whitespace-nowrap text-center">Attempts</th>
                {showVerdict && <th className="px-4 py-2.5 w-px whitespace-nowrap">Warden Verdict</th>}
                {showReasons && <th className="px-4 py-2.5">Reasons / Evidence</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-hairline)]">
              {tasks.map((task) => (
                <tr
                  key={task.id}
                  className="hover:bg-[var(--bg-slab-hover)] transition-colors"
                  data-testid={`task-row-${task.id}`}
                >
                  <td className="px-4 py-2.5 align-middle font-semibold text-bone">
                    <div className="flex items-center gap-3 min-w-0">
                      <Mascot
                        role={resolveTaskMascotRole(task)}
                        size={28}
                        state={resolveTaskMascotState(task.state)}
                      />
                      <div className="min-w-0 flex-1 flex items-baseline gap-2">
                        <span className="text-xs font-mono text-bone shrink-0">{task.id}</span>
                        {task.title && (
                          <span
                            title={task.title}
                            className="text-xs font-normal text-ash truncate block max-w-md lg:max-w-xl"
                          >
                            {task.title}
                          </span>
                        )}
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-2.5 align-middle whitespace-nowrap">
                    {renderStateBadge(task.state)}
                  </td>
                  <td className="px-4 py-2.5 align-middle text-center text-xs text-bone whitespace-nowrap">
                    <span className="crypt-well rounded-lg inline-flex items-center justify-center min-w-[2rem] px-2.5 py-0.5 text-xs text-parchment">
                      {task.attempts ?? 1}
                    </span>
                  </td>
                  {showVerdict && (
                    <td className="px-4 py-2.5 align-middle whitespace-nowrap">
                      {renderVerdictBadge(task.verdict)}
                    </td>
                  )}
                  {showReasons && (
                    <td className="px-4 py-2.5 align-middle text-xs">
                      {formatReasons(task.reasons)}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export const TaskLedger = ReliquaryTaskLedger;
