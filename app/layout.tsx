import type { Metadata } from "next";
import "./globals.css";
import "../styles/accessibility.css";
import "../styles/motion.css";
import { fontVariableClasses } from "./fonts";
import { CryptNav } from "@/components/ui/CryptNav";
import { UiDebugBootstrap } from "@/components/ui/UiDebugBootstrap";
import { SkipLink } from "@/components/a11y/SkipLink";
import {
  AriaAnnouncerProvider,
  AccessibilityControls,
} from "@/components/a11y/AriaAnnouncer";

export const metadata: Metadata = {
  title: "Git-Graveyard",
  description: "Resurrect abandoned GitHub repositories",
  icons: { icon: "/icon.svg", shortcut: "/icon.svg" },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className={`dark ${fontVariableClasses}`}>
      <body className="crypt-bg-atmosphere text-bone antialiased min-h-screen font-body selection:bg-[var(--kiro-purple)] selection:text-white flex flex-col">
        <AriaAnnouncerProvider>
          <SkipLink />
          <CryptNav />
          <div id="main-content" tabIndex={-1} className="flex-1 outline-none">
            {children}
          </div>
          <aside
            aria-label="Accessibility controls and live announcements"
            className="border-t border-white/10 bg-[#0b0d11]/95"
          >
            <AccessibilityControls />
          </aside>
          <UiDebugBootstrap />
        </AriaAnnouncerProvider>
      </body>
    </html>
  );
}
