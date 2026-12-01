import React from "react";
import { RitualStageTransition } from "@/components/ui/RitualStageTransition";
import { RunEntry } from "@/components/RunEntry";

interface RunEntryPageProps {
  params: Promise<{ runId: string }>;
}

export default async function RunEntryPage({ params }: RunEntryPageProps) {
  const { runId } = await params;

  return (
    <RitualStageTransition>
    <main className="crypt-page min-h-[calc(100vh-4rem)] bg-transparent text-[var(--fg-bone)] p-4 sm:p-6 md:p-10 flex items-center justify-center">
      <div className="w-full max-w-2xl mx-auto">
        <RunEntry runId={runId} />
      </div>
    </main>
    </RitualStageTransition>
  );
}
