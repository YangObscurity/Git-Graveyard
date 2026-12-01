"use client";

import React from "react";
import type { TaskNode } from "./TaskGraph";
import { taskVerdictLabel } from "./TaskGraph";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";

export interface TaskTableProps {
  tasks: TaskNode[];
  selectedTaskId?: string | null;
  onSelectTask?: (taskId: string) => void;
}

function verdictLabel(verdict: string | null | undefined, state: string): string {
  return taskVerdictLabel(verdict, state);
}

function stateTone(state: string): "emerald" | "amber" | "crimson" | "neutral" {
  const s = state.toLowerCase();
  if (s === "merged" || s === "completed" || s === "done" || s === "running" || s === "in_progress") {
    return "emerald";
  }
  if (s === "in_review") return "amber";
  if (s === "failed" || s === "error" || s === "abandoned" || s === "rejected") {
    return "crimson";
  }
  return "neutral";
}

function verdictTone(verdict?: string | null): "emerald" | "amber" | "crimson" | "neutral" {
  const v = (verdict ?? "").toLowerCase();
  if (v === "approve" || v === "approved" || v === "pass") return "emerald";
  if (v === "reject" || v === "rejected" || v === "fail" || v === "failed") return "crimson";
  if (!v) return "neutral";
  return "amber";
}

/** Returns true when a keydown event should activate a task row selection. */
export function isTaskRowActivationKey(key: string): boolean {
  return key === "Enter" || key === " " || key === "Spacebar";
}

/**
 * Keyboard-navigable table view of the same tasks shown in TaskGraph. Each row
 * is a real button in the first cell (Tab to a row, Enter/Space to select) and
 * also supports row click and Enter/Space keyboard activation while carrying
 * identical state, dependencies, attempt number and Warden verdict as the graph.
 */
export function TaskTable({ tasks, selectedTaskId, onSelectTask }: TaskTableProps) {
  if (tasks.length === 0) {
    return (
      <div
        data-testid="task-table"
        className="crypt-panel rounded-2xl text-xs text-[var(--fg-ash)] p-8 text-center"
      >
        No tasks have been recorded for this run yet.
      </div>
    );
  }

  return (
    <div
      data-testid="task-table"
      data-ui-element="task-table"
      className="crypt-panel rounded-2xl overflow-auto p-4 sm:p-5"
    >
      <table className="crypt-table text-xs">
        <caption className="sr-only">Tasks with state, dependencies, attempts and Warden verdict</caption>
        <thead>
          <tr className="text-[var(--fg-ash)] uppercase tracking-wider text-xs">
            <th scope="col">Task</th>
            <th scope="col">State</th>
            <th scope="col">Attempt</th>
            <th scope="col">Depends on</th>
            <th scope="col">Warden</th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((t) => {
            const selected = selectedTaskId === t.taskId;
            const sTone = stateTone(t.state);
            const vTone = verdictTone(
              verdictLabel(t.verdict, t.state) === "approved"
                ? "approve"
                : verdictLabel(t.verdict, t.state) === "rejected"
                ? "reject"
                : t.verdict
            );
            const sLower = t.state.toLowerCase();
            return (
              <tr
                key={t.taskId}
                tabIndex={0}
                data-testid={`task-table-row-${t.taskId}`}
                data-task-id={t.taskId}
                aria-selected={selected}
                onClick={(e) => {
                  if ((e.target as HTMLElement | null)?.closest?.("button,a")) {
                    return;
                  }
                  onSelectTask?.(t.taskId);
                }}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (isTaskRowActivationKey(e.key)) {
                    e.preventDefault();
                    onSelectTask?.(t.taskId);
                  }
                }}
                className={`cursor-pointer transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--focus-ring)] ${
                  selected
                    ? "bg-[var(--kiro-purple-soft)] hover:bg-[var(--kiro-purple-soft)]"
                    : "hover:bg-[var(--bg-slab-hover)]"
                }`}
              >
                <td>
                  <button
                    type="button"
                    data-testid={`task-table-select-${t.taskId}`}
                    aria-pressed={selected}
                    onClick={() => onSelectTask?.(t.taskId)}
                    className="font-mono font-bold text-[var(--fg-bone)] underline underline-offset-4 decoration-[var(--border-control)] hover:decoration-[var(--fg-bone)]"
                  >
                    {t.taskId}
                  </button>
                </td>
                <td>
                  <StatusPill
                    tone={sTone}
                    pulse={sLower === "running" || sLower === "in_progress"}
                    label={t.state}
                    icon={
                      <StateGlyph
                        family={
                          sTone === "emerald"
                            ? "risen"
                            : sTone === "amber"
                            ? "wait"
                            : sTone === "crimson"
                            ? "fail"
                            : "idle"
                        }
                        variant={
                          sLower === "running" || sLower === "in_progress"
                            ? "play"
                            : sLower === "in_review"
                            ? "eye"
                            : sTone === "emerald"
                            ? "check"
                            : sTone === "crimson"
                            ? "cross"
                            : "dash"
                        }
                      />
                    }
                  />
                </td>
                <td className="font-mono tabular-nums text-[var(--fg-parchment)]">
                  {typeof t.attempt === "number" ? t.attempt : "-"}
                </td>
                <td className="font-mono text-[var(--fg-ash)]">
                  {t.dependencies.length > 0 ? t.dependencies.join(", ") : "-"}
                </td>
                <td>
                  <StatusPill
                    tone={vTone}
                    label={verdictLabel(t.verdict, t.state)}
                    icon={
                      <StateGlyph
                        family={
                          vTone === "emerald"
                            ? "risen"
                            : vTone === "crimson"
                            ? "fail"
                            : vTone === "amber"
                            ? "wait"
                            : "idle"
                        }
                        variant={
                          vTone === "emerald"
                            ? "seal"
                            : vTone === "crimson"
                            ? "seal-broken"
                            : vTone === "amber"
                            ? "hourglass"
                            : "dash"
                        }
                      />
                    }
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default TaskTable;