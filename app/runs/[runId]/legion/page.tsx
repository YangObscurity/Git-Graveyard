import React from "react";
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
    <main className="crypt-page min-h-[calc(100vh-4rem)] bg-transparent text-[var(--fg-bone)] p-4 sm:p-6 md:p-8">
      <div className="max-w-7xl mx-auto space-y-6">
        <LegionDashboard runId={runId} isAdmin={isAdmin} />
      </div>
    </main>
    </RitualStageTransition>
  );
}
