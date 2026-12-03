import { GateView } from "@/components/GateView";
import { PageShell } from "@/components/ui/PageShell";
import { RitualStageTransition } from "@/components/ui/RitualStageTransition";

export default function Home() {
  return (
    <RitualStageTransition>
    <main className="min-h-[calc(100vh-4rem)] bg-transparent text-[var(--fg-bone)] py-5 md:py-7">
      <PageShell>
        <GateView />
      </PageShell>
    </main>
    </RitualStageTransition>
  );
}
