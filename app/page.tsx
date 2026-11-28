import { GateView } from "@/components/GateView";

export default function Home() {
  return (
    <main className="min-h-[calc(100vh-4rem)] bg-transparent text-[var(--fg-bone)] px-4 sm:px-6 py-5 md:py-7">
      <div className="max-w-6xl mx-auto">
        <GateView />
      </div>
    </main>
  );
}
