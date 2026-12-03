import React from "react";
import { PageShell } from "@/components/ui/PageShell";
import { RitualStageTransition } from "@/components/ui/RitualStageTransition";
import { LegionDashboard } from "@/components/LegionDashboard";

interface LegionPageProps {
  params: Promise<{ runId: string }> | { runId: string };
  searchParams?: Promise<{ [key: string]: string | string[] | undefined }> | { [key: string]: string | string[] | undefined };
}

export default async function LegionPage({
  params,
  searchParams,
}: LegionPageProps) {
  const resolvedParams = await Promise.resolve(params);
  const resolvedSearchParams = searchParams ? await Promise.resolve(searchParams) : undefined;

  const runId = resolvedParams.runId || "";
  const adminParam = resolvedSearchParams?.admin;
  const isAdmin = adminParam === "true" || adminParam === "1";

  return (
    <RitualStageTransition>
    <main className="crypt-page min-h-[calc(100vh-4rem)] bg-transparent text-[var(--fg-bone)] py-5 md:py-6">
      <PageShell className="space-y-6">
        <LegionDashboard runId={runId} isAdmin={isAdmin} />
      </PageShell>
    </main>
    </RitualStageTransition>
  );
}
