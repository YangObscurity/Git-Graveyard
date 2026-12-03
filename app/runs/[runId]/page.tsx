import React from "react";
import { PageShell } from "@/components/ui/PageShell";
import { RitualStageTransition } from "@/components/ui/RitualStageTransition";
import { RunEntry } from "@/components/RunEntry";

interface RunEntryPageProps {
  params: Promise<{ runId: string }>;
}

export default async function RunEntryPage({ params }: RunEntryPageProps) {
  const { runId } = await params;

  return (
    <RitualStageTransition>
    <main className="crypt-page min-h-[calc(100vh-4rem)] bg-transparent text-[var(--fg-bone)] py-6 md:py-10">
      <PageShell>
        <div className="mx-auto w-full max-w-2xl">
          <RunEntry runId={runId} />
        </div>
      </PageShell>
    </main>
    </RitualStageTransition>
  );
}
