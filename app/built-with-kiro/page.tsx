import React from "react";
import { PageShell } from "@/components/ui/PageShell";
import { RitualStageTransition } from "@/components/ui/RitualStageTransition";
import { BuiltWithKiroView } from "@/components/BuiltWithKiroView";
import {
  loadEvidenceBundle,
  mapHistoryRun,
} from "@/lib/evidence/evidence-service";
import { listPublishedRuns } from "@/lib/history/published-runs";
import { resolveEventStore, resolveRunStore } from "@/lib/runtime/store-context";

export const dynamic = "force-dynamic";

export default async function BuiltWithKiroPage() {
  // Build-time evidence is read from disk. The runtime run list is read
  // in-process from the shared run/event stores (never over HTTP and never from
  // request headers), limited to the three most recent published runs with Kiro
  // fields, then handed to the evidence bundle already loaded. If the run store
  // throws, fall back to an empty list so the build-time evidence still renders
  // and the run section shows "None found" instead of failing the whole page.
  let recentRuns: ReturnType<typeof mapHistoryRun>[] = [];
  try {
    const runStore = resolveRunStore();
    const eventStore = resolveEventStore(undefined, undefined, runStore);
    recentRuns = listPublishedRuns(runStore, eventStore, {
      limit: 3,
      fields: "kiro",
    }).map(mapHistoryRun);
  } catch {
    recentRuns = [];
  }

  const bundle = await loadEvidenceBundle(
    process.cwd(),
    undefined,
    undefined,
    recentRuns
  );

  return (
    <RitualStageTransition>
    <main className="crypt-page min-h-[calc(100vh-4rem)] bg-transparent text-bone py-6 md:py-8">
      <PageShell className="space-y-8">
        <BuiltWithKiroView bundle={bundle} />
      </PageShell>
    </main>
    </RitualStageTransition>
  );
}
