import React from "react";
import { PageShell } from "@/components/ui/PageShell";
import { RitualStageTransition } from "@/components/ui/RitualStageTransition";
import { AdminDashboard } from "@/components/AdminDashboard";

export const dynamic = "force-dynamic";

export default function AdminPage() {
  return (
    <RitualStageTransition>
    <main className="crypt-page min-h-[calc(100vh-4rem)] bg-transparent text-bone py-6 md:py-8">
      <PageShell className="space-y-8">
        {/* The dashboard renders only the sign-in state until an Admin is signed in. */}
        <AdminDashboard />
      </PageShell>
    </main>
    </RitualStageTransition>
  );
}