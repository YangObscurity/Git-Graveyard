"use client";

import React, { useState, useEffect } from "react";
import type { PactBudget, BudgetCeiling } from "@/lib/pact/pact-review";
import { StatusPill } from "./ui/StatusPill";
import { StateGlyph } from "./ui/StateGlyph";

export const BUDGET_CHECK_TERMS_NOTE =
  "The cap is checked between tool calls. A single tool call may finish after the cap is reached.";

export const BUDGET_CREDITS_UNREPORTED_NOTE =
  "Credits are not reported by the CLI; the cap is minutes and tool calls";

export interface PactBudgetSettingsProps {
  ceiling?: BudgetCeiling | null;
  budget?: PactBudget;
  onChange?: (budget: PactBudget) => void;
  disabled?: boolean;
  creditsReported?: boolean;
}

const DEFAULT_CEILING: Required<Omit<BudgetCeiling, "maxCredits">> & {
  maxCredits: number | null;
} = {
  maxMinutes: 60,
  maxParallel: 2,
  maxCredits: null,
  maxToolCalls: 100,
};

function getGaugeRatio(value: number, ceiling: number): number {
  if (ceiling <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((value / ceiling) * 100)));
}

function getGaugeBarClass(value: number, ceiling: number): string {
  if (value > ceiling) return "bg-amber-400";
  return "bg-[var(--kiro-purple)]";
}

export function PactBudgetSettings({
  ceiling: propCeiling,
  budget: propBudget,
  onChange,
  disabled = false,
  creditsReported = false,
}: PactBudgetSettingsProps) {
  const effectiveCeiling = {
    maxMinutes:
      propCeiling?.maxMinutes !== undefined && propCeiling.maxMinutes > 0
        ? propCeiling.maxMinutes
        : DEFAULT_CEILING.maxMinutes,
    maxParallel:
      propCeiling?.maxParallel !== undefined && propCeiling.maxParallel > 0
        ? propCeiling.maxParallel
        : DEFAULT_CEILING.maxParallel,
    maxCredits:
      propCeiling?.maxCredits !== undefined
        ? propCeiling.maxCredits
        : DEFAULT_CEILING.maxCredits,
    maxToolCalls:
      propCeiling?.maxToolCalls !== undefined && propCeiling.maxToolCalls > 0
        ? propCeiling.maxToolCalls
        : DEFAULT_CEILING.maxToolCalls,
  };

  const [maxMinutes, setMaxMinutes] = useState<number>(
    propBudget?.maxMinutes !== undefined && propBudget.maxMinutes > 0
      ? Math.min(propBudget.maxMinutes, effectiveCeiling.maxMinutes)
      : effectiveCeiling.maxMinutes
  );
  const [maxParallel, setMaxParallel] = useState<number>(
    propBudget?.maxParallel !== undefined && propBudget.maxParallel > 0
      ? Math.min(propBudget.maxParallel, effectiveCeiling.maxParallel)
      : effectiveCeiling.maxParallel
  );
  const [maxCredits, setMaxCredits] = useState<number | null>(
    propBudget?.maxCredits !== undefined
      ? propBudget.maxCredits
      : effectiveCeiling.maxCredits
  );
  const [maxToolCalls, setMaxToolCalls] = useState<number>(
    propBudget?.maxToolCalls !== undefined && propBudget.maxToolCalls > 0
      ? Math.min(propBudget.maxToolCalls, effectiveCeiling.maxToolCalls)
      : effectiveCeiling.maxToolCalls
  );

  const [minuteError, setMinuteError] = useState<string | null>(null);
  const [parallelError, setParallelError] = useState<string | null>(null);
  const [creditsError, setCreditsError] = useState<string | null>(null);
  const [toolCallsError, setToolCallsError] = useState<string | null>(null);

  useEffect(() => {
    if (propBudget) {
      if (propBudget.maxMinutes) {
        setMaxMinutes(Math.min(propBudget.maxMinutes, effectiveCeiling.maxMinutes));
      }
      if (propBudget.maxParallel) {
        setMaxParallel(Math.min(propBudget.maxParallel, effectiveCeiling.maxParallel));
      }
      if (propBudget.maxCredits !== undefined) {
        setMaxCredits(propBudget.maxCredits);
      }
      if (propBudget.maxToolCalls) {
        setMaxToolCalls(Math.min(propBudget.maxToolCalls, effectiveCeiling.maxToolCalls));
      }
    }
  }, [propBudget, effectiveCeiling.maxMinutes, effectiveCeiling.maxParallel, effectiveCeiling.maxToolCalls]);

  const emitChange = (
    nextMinutes: number,
    nextParallel: number,
    nextCredits: number | null,
    nextToolCalls: number
  ) => {
    if (onChange) {
      const budgetObj: PactBudget = {
        maxMinutes: nextMinutes,
        maxParallel: nextParallel,
        ...(nextCredits !== null ? { maxCredits: nextCredits } : {}),
        maxToolCalls: nextToolCalls,
      };
      onChange(budgetObj);
    }
  };

  const handleMinutesChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseInt(e.target.value, 10);
    if (Number.isNaN(val) || val <= 0) {
      setMinuteError("Run duration must be at least 1 minute.");
      return;
    }
    if (val > effectiveCeiling.maxMinutes) {
      setMinuteError(
        `Duration cannot exceed the invite code ceiling of ${effectiveCeiling.maxMinutes} minutes.`
      );
    } else {
      setMinuteError(null);
    }
    setMaxMinutes(val);
    emitChange(val, maxParallel, maxCredits, maxToolCalls);
  };

  const handleParallelChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseInt(e.target.value, 10);
    if (Number.isNaN(val) || val <= 0) {
      setParallelError("Parallel workers must be at least 1.");
      return;
    }
    if (val > effectiveCeiling.maxParallel) {
      setParallelError(
        `Parallel workers cannot exceed the invite code ceiling of ${effectiveCeiling.maxParallel}.`
      );
    } else {
      setParallelError(null);
    }
    setMaxParallel(val);
    emitChange(maxMinutes, val, maxCredits, maxToolCalls);
  };

  const handleCreditsChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.value === "") {
      setMaxCredits(null);
      setCreditsError(null);
      emitChange(maxMinutes, maxParallel, null, maxToolCalls);
      return;
    }
    const val = parseInt(e.target.value, 10);
    if (Number.isNaN(val) || val <= 0) {
      setCreditsError("Credits must be a positive number.");
      return;
    }
    if (
      effectiveCeiling.maxCredits !== null &&
      effectiveCeiling.maxCredits !== undefined &&
      val > effectiveCeiling.maxCredits
    ) {
      setCreditsError(
        `Credits cannot exceed the invite code ceiling of ${effectiveCeiling.maxCredits}.`
      );
    } else {
      setCreditsError(null);
    }
    setMaxCredits(val);
    emitChange(maxMinutes, maxParallel, val, maxToolCalls);
  };

  const handleToolCallsChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseInt(e.target.value, 10);
    if (Number.isNaN(val) || val <= 0) {
      setToolCallsError("Tool calls must be at least 1.");
      return;
    }
    if (val > effectiveCeiling.maxToolCalls) {
      setToolCallsError(
        `Tool calls cannot exceed the invite code ceiling of ${effectiveCeiling.maxToolCalls}.`
      );
    } else {
      setToolCallsError(null);
    }
    setMaxToolCalls(val);
    emitChange(maxMinutes, maxParallel, maxCredits, val);
  };

  const showCreditInput =
    creditsReported &&
    effectiveCeiling.maxCredits !== null &&
    effectiveCeiling.maxCredits !== undefined;

  const uiState = disabled ? "readonly" : "editable";

  const rows = [
    {
      id: "budget-minutes",
      testId: "budget-input-minutes",
      errorTestId: "budget-error-minutes",
      label: "Max Run Duration (minutes)",
      ceilingHint: `Ceiling: ${effectiveCeiling.maxMinutes} min`,
      unit: "min",
      max: effectiveCeiling.maxMinutes,
      value: maxMinutes,
      onChange: handleMinutesChange,
      error: minuteError,
      ceilingValue: effectiveCeiling.maxMinutes,
    },
    {
      id: "budget-parallel",
      testId: "budget-input-parallel",
      errorTestId: "budget-error-parallel",
      label: "Max Parallel Skeletons",
      ceilingHint: `Ceiling: ${effectiveCeiling.maxParallel}`,
      unit: "skeletons",
      max: effectiveCeiling.maxParallel,
      value: maxParallel,
      onChange: handleParallelChange,
      error: parallelError,
      ceilingValue: effectiveCeiling.maxParallel,
    },
    {
      id: "budget-tool-calls",
      testId: "budget-input-tool-calls",
      errorTestId: "budget-error-tool-calls",
      label: "Max Tool Calls Cap",
      ceilingHint: `Ceiling: ${effectiveCeiling.maxToolCalls}`,
      unit: "calls",
      max: effectiveCeiling.maxToolCalls,
      value: maxToolCalls,
      onChange: handleToolCallsChange,
      error: toolCallsError,
      ceilingValue: effectiveCeiling.maxToolCalls,
    },
    ...(showCreditInput
      ? [
          {
            id: "budget-credits",
            testId: "budget-input-credits",
            errorTestId: "budget-error-credits",
            label: "Max Credits",
            ceilingHint: `Ceiling: ${effectiveCeiling.maxCredits}`,
            unit: "credits",
            max: effectiveCeiling.maxCredits ?? undefined,
            value: maxCredits ?? "",
            onChange: handleCreditsChange,
            error: creditsError,
            ceilingValue: effectiveCeiling.maxCredits ?? 0,
          },
        ]
      : []),
  ];

  return (
    <div
      data-testid="budget-settings"
      data-ui-element="pact-budget"
      data-ui-state={uiState}
      className="crypt-panel p-4 font-mono text-xs space-y-3.5"
    >
      <div className="border-b border-white/[0.08] pb-2.5 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-bone tracking-wide uppercase">
            Budget Ward Ceilings
          </h3>
          <p className="text-ash text-xs mt-0.5">
            Budget caps from the invite code set the ceiling. You may lower them before approving.
          </p>
        </div>
        <StatusPill
          tone={disabled ? "neutral" : "emerald"}
          label={disabled ? "Readonly" : "Editable"}
          uiState={uiState}
        />
      </div>

      <div className="space-y-2.5">
        {rows.map((row) => (
          <div
            key={row.id}
            className="crypt-well px-3 py-2.5 space-y-2 focus-within:border-[var(--kiro-purple)] transition-colors"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <label htmlFor={row.id} className="font-medium text-parchment block">
                  {row.label}
                </label>
                <span className="text-dust text-xs tabular-nums block mt-0.5">
                  {row.ceilingHint}
                </span>
              </div>
              <div className="flex items-center gap-1.5 bg-crypt border border-white/10 rounded px-2.5 py-1 w-32 shrink-0 focus-within:border-[var(--kiro-purple)]">
                <input
                  id={row.id}
                  data-testid={row.testId}
                  type="number"
                  min={1}
                  max={row.max}
                  value={row.value}
                  onChange={row.onChange}
                  disabled={disabled}
                  className="w-full min-w-0 bg-transparent text-bone text-right tabular-nums focus:outline-none disabled:opacity-50"
                />
                <span className="text-xs text-dust uppercase shrink-0">{row.unit}</span>
              </div>
            </div>
            {row.ceilingValue > 0 && (
              <div className="h-1 w-full rounded-full bg-white/[0.06] overflow-hidden">
                <div
                  className={`h-full transition-all ${getGaugeBarClass(Number(row.value) || 0, row.ceilingValue)}`}
                  style={{ width: `${getGaugeRatio(Number(row.value) || 0, row.ceilingValue)}%` }}
                />
              </div>
            )}
            {row.error && (
              <p
                data-testid={row.errorTestId}
                className="crypt-enter text-[var(--state-wait-fg)] text-xs"
              >
                {row.error}
              </p>
            )}
          </div>
        ))}
      </div>

      {/* Merged Credits Unreported & Mandatory Budget Terms Footnote (Requirements 36.12, 36.13) */}
      <div className="border-t border-white/[0.06] pt-2.5 space-y-1.5 text-ash text-xs leading-relaxed">
        {!showCreditInput && (
          <p data-testid="budget-credits-note" className="flex items-start gap-1.5">
            <StateGlyph family="idle" variant="dash" className="mt-0.5" />
            <span>
              <span className="text-parchment font-medium">Not reported:</span>{" "}
              {BUDGET_CREDITS_UNREPORTED_NOTE}.
            </span>
          </p>
        )}
        <p data-testid="budget-terms-note" className="text-dust">
          {BUDGET_CHECK_TERMS_NOTE}
        </p>
      </div>
    </div>
  );
}

export const BudgetSettings = PactBudgetSettings;
