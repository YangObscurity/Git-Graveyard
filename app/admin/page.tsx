import React from "react";
import { RitualStageTransition } from "@/components/ui/RitualStageTransition";
import { AdminDashboard } from "@/components/AdminDashboard";

export const dynamic = "force-dynamic";

export default function AdminPage() {
  return (
    <RitualStageTransition>
    <main className="crypt-page min-h-[calc(100vh-4rem)] bg-transparent text-bone p-4 sm:p-6 md:p-8">
      <div className="max-w-6xl mx-auto space-y-8">
        {/* The dashboard renders only the sign-in state until an Admin is signed in. */}
        <AdminDashboard />
      </div>
    </main>
    </RitualStageTransition>
  );
}