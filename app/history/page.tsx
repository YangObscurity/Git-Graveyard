import React from "react";
import { PageShell } from "@/components/ui/PageShell";
import { RitualStageTransition } from "@/components/ui/RitualStageTransition";
import { HistoryList } from "@/components/HistoryList";
import { Mascot } from "@/components/ui/Mascot";

export default function HistoryPage() {
  return (
    <RitualStageTransition>
    <main className="crypt-page min-h-[calc(100vh-4rem)] bg-transparent text-bone py-6 md:py-8">
      <PageShell className="space-y-8">
        <header className="crypt-panel-engraved rounded-2xl p-6 md:p-7">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-4">
              <div className="mt-0.5 p-1.5 rounded-2xl border border-[var(--spectral-violet-border)] bg-[var(--kiro-purple-soft)]">
                <Mascot role="necromancer" size={36} />
              </div>
              <div className="space-y-1">
                <h1 className="font-serif-ritual text-3xl md:text-4xl font-bold tracking-tight text-bone">
                  Recorded Run History
                </h1>
                <p className="text-xs md:text-sm text-ash">
                  Published resurrection runs. Real recorded runs replayed exactly as they happened.
                </p>
              </div>
            </div>
          </div>
        </header>

        <section>
          <HistoryList />
        </section>

        <footer className="space-y-4 pt-4">
          <hr aria-hidden="true" className="border-0 border-t border-[var(--border-hairline)] my-0" />
          <p className="text-xs text-dust text-center">
            Skeleton sessions run on Kiro CLI. Git-Graveyard is an independent project.
          </p>
        </footer>
      </PageShell>
    </main>
    </RitualStageTransition>
  );
}
