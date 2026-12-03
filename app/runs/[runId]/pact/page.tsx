import React from "react";
import { PageShell } from "@/components/ui/PageShell";
import { RitualStageTransition } from "@/components/ui/RitualStageTransition";
import { LegionRunHeader } from "@/components/LegionRunHeader";
import { PactEditor } from "@/components/PactEditor";

interface PactPageProps {
  params: Promise<{ runId: string }> | { runId: string };
  searchParams?:
    | Promise<{ [key: string]: string | string[] | undefined }>
    | { [key: string]: string | string[] | undefined };
}

export default async function PactPage({
  params,
  searchParams,
}: PactPageProps) {
  const resolvedParams = await Promise.resolve(params);
  const resolvedSearch = searchParams
    ? await Promise.resolve(searchParams)
    : {};

  const runId = resolvedParams?.runId || "";
  const codeParam = resolvedSearch?.code ?? resolvedSearch?.inviteCode;
  const inviteCode =
    typeof codeParam === "string"
      ? codeParam
      : Array.isArray(codeParam)
      ? codeParam[0]
      : undefined;

  return (
    <RitualStageTransition>
    <main className="min-h-[calc(100vh-4rem)] bg-transparent text-bone py-5 md:py-6 font-mono">
      <PageShell className="space-y-6">
        <LegionRunHeader runId={runId} phase="pact_review" followRun />
        <PactEditor runId={runId} inviteCode={inviteCode} />
      </PageShell>
    </main>
    </RitualStageTransition>
  );
}
