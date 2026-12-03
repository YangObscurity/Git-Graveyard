import React from "react";
import { PageShell } from "@/components/ui/PageShell";
import { RitualStageTransition } from "@/components/ui/RitualStageTransition";
import { LegionRunHeader } from "@/components/LegionRunHeader";
import { ReliquaryView } from "@/components/ReliquaryView";
import { describeAllServedArtifacts } from "@/lib/runs/artifact-files";
import { resolveRunStore } from "@/lib/runtime/store-context";
import type { RunRecord } from "@/lib/runs/run-store";

export const dynamic = "force-dynamic";

interface RelicPageProps {
  params: Promise<{
    runId: string;
  }>;
  searchParams?: Promise<{ [key: string]: string | string[] | undefined }>;
}

export default async function RelicPage({ params }: RelicPageProps) {
  const resolvedParams = await params;
  const runId = resolvedParams.runId;

  let run: RunRecord | null = null;
  try {
    run = resolveRunStore().getRun(runId);
  } catch {
    // Fall back to standard directory lookup when the run store is unavailable.
  }

  const servedArtifacts = describeAllServedArtifacts(runId, run);

  return (
    <RitualStageTransition>
    <main className="crypt-page min-h-[calc(100vh-4rem)] bg-transparent text-bone py-5 md:py-6">
      <PageShell className="space-y-6">
        <LegionRunHeader runId={runId} phase="done" followRun />
        {/* The outcome always comes from the recorded run, never from the URL. */}
        <ReliquaryView runId={runId} servedArtifacts={servedArtifacts} />
      </PageShell>
    </main>
    </RitualStageTransition>
  );
}
