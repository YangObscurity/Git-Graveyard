import React from "react";
import { LegionRunHeader } from "@/components/LegionRunHeader";
import { ReliquaryView } from "@/components/ReliquaryView";

interface RelicPageProps {
  params: Promise<{
    runId: string;
  }>;
  searchParams?: Promise<{ [key: string]: string | string[] | undefined }>;
}

export default async function RelicPage({ params }: RelicPageProps) {
  const resolvedParams = await params;
  const runId = resolvedParams.runId;

  return (
    <main className="crypt-page min-h-[calc(100vh-4rem)] bg-transparent text-bone p-4 sm:p-6 md:p-8">
      <div className="max-w-6xl mx-auto space-y-8">
        <LegionRunHeader runId={runId} phase="done" followRun />
        {/* The outcome always comes from the recorded run, never from the URL. */}
        <ReliquaryView runId={runId} />
      </div>
    </main>
  );
}
