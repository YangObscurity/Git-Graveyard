import React from "react";

export default function AppLoading() {
  return (
    <main
      data-testid="app-route-loading"
      aria-label="Loading page"
      className="crypt-page min-h-[calc(100vh-4rem)] bg-transparent text-bone p-4 sm:p-6 md:p-8"
    >
      <p role="status" className="sr-only">
        Loading page...
      </p>
      <div
        aria-busy="true"
        className="max-w-6xl mx-auto space-y-6 motion-safe:animate-pulse"
      >
        <div className="crypt-panel-engraved rounded-2xl p-6 space-y-3">
          <div className="h-6 w-56 rounded-lg bg-white/10" />
          <div className="h-4 w-80 max-w-full rounded-lg bg-white/5" />
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="crypt-panel rounded-2xl h-44 bg-white/[0.03]" />
          <div className="crypt-panel rounded-2xl h-44 bg-white/[0.03]" />
        </div>
      </div>
    </main>
  );
}
