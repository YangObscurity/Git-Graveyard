import React from "react";
import { HistoryList } from "@/components/HistoryList";
import { CryptOrnament } from "@/components/ui/CryptOrnament";

export default function HistoryPage() {
  return (
    <main className="crypt-page min-h-[calc(100vh-4rem)] bg-transparent text-bone p-4 sm:p-6 md:p-8">
      <div className="max-w-6xl mx-auto space-y-8">
        <header className="crypt-panel-engraved rounded-2xl p-6 md:p-7">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-4">
              <div className="mt-0.5 p-2.5 rounded-xl border border-[var(--necromancy-emerald-border)] bg-emerald-950/40 text-[var(--necromancy-emerald-bright)]">
                <CryptOrnament kind="arch-sigil" className="w-6 h-6" />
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
          <CryptOrnament kind="divider" />
          <p className="text-xs text-dust text-center">
            Skeleton sessions run on Kiro CLI. Git-Graveyard is an independent project.
          </p>
        </footer>
      </div>
    </main>
  );
}
