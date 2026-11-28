"use client";

import React from "react";
import type { TaskState } from "@/lib/events/types";
import { StatusPill, type StatusPillProps } from "@/components/ui/StatusPill";
import { CryptOrnament } from "@/components/ui/CryptOrnament";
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
            icon={<CryptOrnament kind="wax-seal" className="w-3.5 h-3.5 text-[var(--state-risen-fg)]" />}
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
                <th className="px-5 py-3.5 w-1/4">Task ID</th>
                <th className="px-5 py-3.5 w-1/8">Final State</th>
                <th className="px-5 py-3.5 w-1/12 text-center">Attempts</th>
                <th className="px-5 py-3.5 w-1/6">Warden Verdict</th>
                <th className="px-5 py-3.5 w-5/12">Reasons / Evidence</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-hairline)]">
              {tasks.map((task) => (
                <tr
                  key={task.id}
                  className="hover:bg-[var(--bg-slab-hover)] transition-colors"
                  data-testid={`task-row-${task.id}`}
                >
                  <td className="px-5 py-4 align-top font-semibold text-bone">
                    <div className="flex items-start gap-3">
                      <Mascot
                        role={resolveTaskMascotRole(task)}
                        size={36}
                        state={resolveTaskMascotState(task.state)}
                      />
                      <div className="min-w-0">
                        <div className="text-xs font-mono text-bone">{task.id}</div>
                        {task.title && (
                          <div className="text-xs font-normal text-ash mt-0.5">
                            {task.title}
                          </div>
                        )}
                      </div>
                    </div>
                  </td>
                  <td className="px-5 py-4 align-top">
                    {renderStateBadge(task.state)}
                  </td>
                  <td className="px-5 py-4 align-top text-center text-xs text-bone">
                    <span className="crypt-well rounded-lg inline-flex items-center justify-center min-w-[2rem] px-2.5 py-0.5 text-xs text-parchment">
                      {task.attempts ?? 1}
                    </span>
                  </td>
                  <td className="px-5 py-4 align-top">
                    {renderVerdictBadge(task.verdict)}
                  </td>
                  <td className="px-5 py-4 align-top text-xs">
                    {formatReasons(task.reasons)}
                  </td>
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
