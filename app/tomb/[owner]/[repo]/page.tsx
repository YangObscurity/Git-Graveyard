import React from "react";
import { PageShell } from "@/components/ui/PageShell";
import { RitualStageTransition } from "@/components/ui/RitualStageTransition";
import { TombstoneView } from "@/components/TombstoneView";

interface TombPageProps {
  params: Promise<{
    owner: string;
    repo: string;
  }>;
  searchParams?: Promise<{ [key: string]: string | string[] | undefined }>;
}

export default async function TombPage({
  params,
  searchParams,
}: TombPageProps) {
  const resolvedParams = await params;
  const resolvedSearchParams = searchParams ? await searchParams : undefined;

  return (
    <RitualStageTransition>
    <main className="min-h-[calc(100vh-4rem)] bg-transparent text-[var(--fg-bone)] py-5 md:py-7 font-mono">
      <PageShell className="space-y-8">
        <div className="mx-auto max-w-4xl space-y-8">
          <TombstoneView
            owner={resolvedParams.owner}
            repo={resolvedParams.repo}
            searchParams={resolvedSearchParams}
          />
        </div>
      </PageShell>
    </main>
    </RitualStageTransition>
  );
}
