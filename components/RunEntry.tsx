"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { fetchRunSummary } from "@/lib/ui/api";
import { hrefForRun, routes } from "@/lib/ui/run-routes";
import { CryptOrnament } from "./ui/CryptOrnament";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";

export interface RunEntryProps {
  runId: string;
}

/**
 * /runs/[runId]: looks up where the run is and sends the visitor to the
 * screen for that phase (Legion, Pact or Reliquary).
 */
export function RunEntry({ runId }: RunEntryProps) {
  let router: ReturnType<typeof useRouter> | null = null;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    router = useRouter();
  } catch {
    router = null;
  }

  const [error, setError] = useState<{ notFound: boolean; message: string } | null>(
    null
  );

  useEffect(() => {
    let cancelled = false;
    fetchRunSummary(runId).then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        setError({ notFound: result.status === 404, message: result.message });
        return;
      }
      const target = hrefForRun(runId, result.summary.phase);
      if (router) {
        router.replace(target);
      } else {
        window.location.replace(target);
      }
    });
    return () => {
      cancelled = true;
    };
    // router identity is stable for the lifetime of the page
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId]);

  if (error) {
    return (
      <section
        data-testid="run-entry-error"
        data-ui-element="run-entry"
        data-ui-state="error"
        className="crypt-panel-engraved rounded-2xl p-6 sm:p-8 border-l-4 border-l-[var(--crimson-seal)] space-y-5"
      >
        <div className="flex items-start gap-4">
          <CryptOrnament
            kind="wax-seal"
            sealed={false}
            className="w-10 h-10 text-[var(--crimson-seal)] shrink-0 mt-0.5"
          />
          <div className="space-y-2 min-w-0">
            <StatusPill
              tone="crimson"
              label={error.notFound ? "Not found" : "Error"}
              icon={
                <StateGlyph
                  family="fail"
                  variant={error.notFound ? "seal-broken" : "cross"}
                />
              }
              uiState="error"
            />
            <h1 className="t-h2 text-xl sm:text-2xl font-bold text-[var(--fg-bone)]">
              {error.notFound ? "Run not found" : "The run could not be opened"}
            </h1>
          </div>
        </div>

        <p className="text-sm text-[var(--fg-parchment)] leading-relaxed">
          {error.notFound
            ? `No run with the ID ${runId} is recorded here. Check the link, or pick a run from History.`
            : `${error.message} Reload the page to try again.`}
        </p>

        <div className="flex flex-wrap gap-3 pt-1">
          <Link href={routes.history()} className="crypt-btn-primary">
            Open History
          </Link>
          <Link href={routes.gate()} className="crypt-btn-ghost">
            Return to Gate
          </Link>
        </div>
      </section>
    );
  }

  return (
    <section
      data-testid="run-entry-loading"
      data-ui-element="run-entry"
      data-ui-state="loading"
      className="crypt-panel-engraved has-fog rounded-2xl p-8 sm:p-12 text-center space-y-4 overflow-hidden"
    >
      <div className="crypt-fog" aria-hidden="true" />
      <CryptOrnament kind="candle" size="hero" flicker className="mx-auto" />
      <h1 className="t-ritual text-2xl sm:text-3xl font-bold text-[var(--fg-bone)] break-words">
        Finding run {runId}...
      </h1>
      <p className="text-sm text-[var(--fg-ash)]">
        Checking the run record so we can open the right station.
      </p>
    </section>
  );
}
