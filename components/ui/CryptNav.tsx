"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Mascot } from "./Mascot";
import { PageShell } from "./PageShell";
import { fetchRunSummary } from "@/lib/ui/api";
import { onRunPhase } from "@/lib/ui/run-phase-bus";
import {
  canOpenStage,
  repoFromUrl,
  routes,
  runIdFromPath,
  stageLockedReason,
  type RunStage,
} from "@/lib/ui/run-routes";
import { glossary } from "@/lib/copy/glossary";

export interface CryptNavProps {
  currentPath?: string;
  runId?: string;
  /** Run phase when the caller already knows it (tests, debug lab). */
  runPhase?: string;
}

type NavStage =
  | "gate"
  | "tomb"
  | "pact"
  | "legion"
  | "relic"
  | "history"
  | "replay"
  | "built-with-kiro"
  | "admin"
  | "debug";

type PipelineKey = "gate" | "tomb" | "pact" | "legion" | "relic";

const PIPELINE_STAGES: readonly { key: PipelineKey; label: string }[] = [
  { key: "gate", label: "I. GATE" },
  { key: "tomb", label: "II. TOMB" },
  { key: "pact", label: "III. PACT" },
  { key: "legion", label: "IV. LEGION" },
  { key: "relic", label: "V. RELIQUARY" },
];

function resolveActiveStage(pathname: string): NavStage {
  if (pathname.startsWith("/tomb")) return "tomb";
  if (pathname.startsWith("/runs/") && pathname.includes("/pact")) return "pact";
  if (pathname.startsWith("/runs/") && pathname.includes("/legion")) return "legion";
  if (pathname.startsWith("/runs/") && pathname.includes("/relic")) return "relic";
  if (pathname.startsWith("/history")) return "history";
  if (pathname.startsWith("/replay")) return "replay";
  if (pathname.startsWith("/built-with-kiro")) return "built-with-kiro";
  if (pathname.startsWith("/admin")) return "admin";
  if (pathname.startsWith("/debug")) return "debug";
  return "gate";
}

function getStageIndex(stage: NavStage): number {
  return PIPELINE_STAGES.findIndex((s) => s.key === stage);
}

/**
 * Directional transition type for a pipeline stage link. Moving to a stage that
 * precedes the active one is a "back" move; everything else moves "forward".
 * When no pipeline stage is active (`activeIndex === -1`, e.g. a utility page)
 * the Gate is reached by going back and every other stage by going forward.
 * Exported so the direction is unit-testable without a DOM/Link harness.
 */
export function stageTransitionTypes(
  idx: number,
  activeIndex: number,
  key: PipelineKey
): string[] {
  if (activeIndex === -1) {
    return key === "gate" ? ["ritual-back"] : ["ritual-forward"];
  }
  return idx < activeIndex ? ["ritual-back"] : ["ritual-forward"];
}

/**
 * Directional transition type for the brand link, which always returns to the
 * Gate: a "back" move unless we are already on the Gate (no transition needed).
 * Exported so the direction is unit-testable without a DOM/Link harness.
 */
export function brandTransitionTypes(activeStage: NavStage): string[] | undefined {
  return activeStage === "gate" ? undefined : ["ritual-back"];
}

interface StageLink {
  href: string | null;
  lockedReason: string | null;
}

export function CryptNav({ currentPath, runId, runPhase }: CryptNavProps = {}) {
  let hookPathname: string | null = null;
  try {
    hookPathname = usePathname();
  } catch {
    hookPathname = null;
  }

  const pathname = currentPath ?? hookPathname ?? "/";
  const activeStage = resolveActiveStage(pathname);
  const activeIndex = getStageIndex(activeStage);
  // Brand link returns to the Gate: a "back" move unless we are already there.
  const brandTransition = brandTransitionTypes(activeStage);
  const pathRunId = runId || runIdFromPath(pathname) || undefined;

  const [uiDebugParam, setUiDebugParam] = useState(false);
  const [navPending, setNavPending] = useState(false);
  // A run announced by the screen itself (the Tombstone follows a run that is
  // named in its query string, not its path). Cleared on navigation.
  const [announced, setAnnounced] = useState<{
    path: string;
    runId: string;
    phase: string;
  } | null>(null);
  // What the server says about the run: phase and source repository.
  const [runInfo, setRunInfo] = useState<{
    runId: string;
    phase: string | null;
    repoUrl: string | null;
  } | null>(null);

  const announcedHere = announced && announced.path === pathname ? announced : null;
  const resolvedRunId = pathRunId ?? announcedHere?.runId;

  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const pathRunIdRef = useRef(pathRunId);
  pathRunIdRef.current = pathRunId;
  const navTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setNavPending(false);
    if (navTimerRef.current) {
      clearTimeout(navTimerRef.current);
      navTimerRef.current = null;
    }
  }, [pathname]);

  useEffect(() => {
    return () => {
      if (navTimerRef.current) clearTimeout(navTimerRef.current);
    };
  }, []);

  function markNavigating(targetHref: string, e: React.MouseEvent<HTMLAnchorElement>) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    if (targetHref === pathname) return;
    setNavPending(true);
    if (navTimerRef.current) clearTimeout(navTimerRef.current);
    navTimerRef.current = setTimeout(() => {
      setNavPending(false);
      navTimerRef.current = null;
    }, 15000);
  }

  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get("uiDebug") === "1") {
        setUiDebugParam(true);
      }
    } catch {
      // Ignore query parsing errors
    }
  }, []);

  // Screens that follow a run live report its phase as it changes. Subscribed
  // once on mount via refs so client navigations never open a re-subscribe gap.
  useEffect(() => {
    return onRunPhase((notice) => {
      const activePathRunId = pathRunIdRef.current;
      if (activePathRunId && notice.runId !== activePathRunId) return;
      setAnnounced({
        path: pathnameRef.current,
        runId: notice.runId,
        phase: notice.phase,
      });
    });
  }, []);

  useEffect(() => {
    if (!resolvedRunId) {
      setRunInfo(null);
      return;
    }
    let cancelled = false;
    fetchRunSummary(resolvedRunId).then((result) => {
      if (cancelled || !result.ok) return;
      setRunInfo({
        runId: resolvedRunId,
        phase: result.summary.phase,
        repoUrl: result.summary.url,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [resolvedRunId]);

  // The live announcement is newer than the one-off fetch.
  const knownPhase =
    runPhase ??
    (announcedHere?.runId === resolvedRunId ? announcedHere?.phase : null) ??
    (runInfo?.runId === resolvedRunId ? runInfo?.phase : null) ??
    null;
  const repo =
    runInfo?.runId === resolvedRunId ? repoFromUrl(runInfo?.repoUrl) : null;
  const showUiLab = process.env.NODE_ENV !== "production" || uiDebugParam;

  function resolveStage(key: PipelineKey): StageLink {
    if (key === "gate") return { href: routes.gate(), lockedReason: null };
    if (key === "tomb") {
      if (!repo) return { href: null, lockedReason: null };
      const baseTomb = routes.tomb(repo.owner, repo.repo);
      return {
        href: resolvedRunId
          ? `${baseTomb}?run=${encodeURIComponent(resolvedRunId)}`
          : baseTomb,
        lockedReason: null,
      };
    }
    if (!resolvedRunId) return { href: null, lockedReason: null };
    const stage: RunStage = key;
    if (!canOpenStage(stage, knownPhase)) {
      return { href: null, lockedReason: stageLockedReason(stage, knownPhase) };
    }
    return { href: routes[stage](resolvedRunId), lockedReason: null };
  }

  return (
    <header
      data-ui-element="crypt-nav"
      data-ui-state={activeStage}
      data-ui-variant={resolvedRunId ? "with-run" : "global"}
      data-run-phase={knownPhase ?? undefined}
      style={{ viewTransitionName: "crypt-nav" }}
      className="sticky top-0 z-40 border-b border-white/20 bg-[var(--kiro-purple)] text-[var(--kiro-on-purple)] shadow-[0_8px_28px_-12px_rgba(144,70,255,0.55)]"
    >
      <PageShell className="h-16 flex items-center justify-between gap-3">
        {/* Left Cluster: Brand Sigil */}
        <Link
          href="/"
          prefetch={true}
          transitionTypes={brandTransition}
          onClick={(e) => markNavigating("/", e)}
          className="flex items-center gap-2.5 whitespace-nowrap group transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white rounded-lg"
        >
          <Mascot role="necromancer" size={28} />
          <span className="text-sm font-bold tracking-wider text-white">
            GIT-GRAVEYARD
          </span>
          <span className="hidden sm:inline-flex items-center px-2.5 py-0.5 rounded-full border border-white/30 bg-[#5c23b8] text-xs tracking-wider text-white uppercase">
            v0.1 · CRYPT
          </span>
        </Link>

        {/* Center Cluster: 5-Stage Ritual Stepper */}
        <nav
          aria-label="Ritual pipeline stages"
          className="hidden lg:flex items-center gap-1 text-xs font-mono whitespace-nowrap"
        >
          {PIPELINE_STAGES.map((stage, idx) => {
            const isActive = activeStage === stage.key;
            const isCompleted = activeIndex > idx;
            const { href, lockedReason } = resolveStage(stage.key);
            const stageTransition = stageTransitionTypes(idx, activeIndex, stage.key);

            const stageClasses = isActive
              ? "px-3 py-1.5 rounded-xl border border-white bg-[#13141a] text-white font-semibold shadow-sm"
              : href && isCompleted
              ? "px-3 py-1.5 rounded-xl border border-transparent text-white hover:bg-[var(--kiro-purple-hover)] hover:border-white/35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
              : href
              ? "px-3 py-1.5 rounded-xl border border-transparent text-white hover:bg-[var(--kiro-purple-hover)] hover:border-white/35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
              : "px-3 py-1.5 rounded-xl border border-dashed border-white/40 bg-[#6b21cc]/75 text-white cursor-not-allowed";

            return (
              <React.Fragment key={stage.key}>
                {idx > 0 && (
                  <span aria-hidden="true" className="text-white px-0.5">
                    →
                  </span>
                )}
                {href && !isActive ? (
                  <Link
                    href={href}
                    prefetch={true}
                    data-nav-stage={stage.key}
                    transitionTypes={stageTransition}
                    onClick={(e) => markNavigating(href, e)}
                    title={stage.key === "relic" ? glossary.Reliquary : undefined}
                    className={`${stageClasses} transition-colors`}
                  >
                    {stage.label}
                  </Link>
                ) : (
                  <span
                    data-nav-stage={stage.key}
                    aria-current={isActive ? "step" : undefined}
                    aria-disabled={!isActive && !href ? true : undefined}
                    title={lockedReason ?? undefined}
                    className={stageClasses}
                  >
                    {stage.label}
                  </span>
                )}
              </React.Fragment>
            );
          })}

          {activeStage === "replay" && (
            <>
              <span aria-hidden="true" className="text-white px-1">
                ·
              </span>
              <span
                aria-current="page"
                className="px-3 py-1.5 rounded-xl border border-white bg-[#13141a] text-white font-semibold"
              >
                REPLAY
              </span>
            </>
          )}
        </nav>

        {/* Right Cluster: Utility Links */}
        <div className="flex items-center gap-2 text-xs font-mono whitespace-nowrap">
          <Link
            href={routes.builtWithKiro()}
            prefetch={true}
            data-nav-link="built-with-kiro"
            transitionTypes={["ritual-forward"]}
            onClick={(e) => markNavigating(routes.builtWithKiro(), e)}
            aria-current={activeStage === "built-with-kiro" ? "page" : undefined}
            className={`px-3.5 py-1.5 rounded-full border font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white ${
              activeStage === "built-with-kiro"
                ? "border-white bg-white text-[#13141a] shadow-sm"
                : "border-white/80 bg-[#5c23b8] text-white hover:bg-[#491996]"
            }`}
          >
            Built with Kiro
          </Link>

          <Link
            href={routes.admin()}
            data-nav-link="admin"
            transitionTypes={["ritual-forward"]}
            onClick={(e) => markNavigating(routes.admin(), e)}
            aria-current={activeStage === "admin" ? "page" : undefined}
            className={`px-3 py-1.5 rounded-xl border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white ${
              activeStage === "admin"
                ? "border-white bg-[#13141a] text-white font-semibold shadow-sm"
                : "border-white/30 bg-[var(--kiro-purple-hover)] text-white hover:bg-[#5c23b8] hover:border-white/50"
            }`}
          >
            Admin
          </Link>

          <Link
            href={routes.history()}
            prefetch={true}
            data-nav-link="history"
            transitionTypes={["ritual-forward"]}
            onClick={(e) => markNavigating(routes.history(), e)}
            aria-current={activeStage === "history" ? "page" : undefined}
            className={`px-3 py-1.5 rounded-xl border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white ${
              activeStage === "history"
                ? "border-white bg-[#13141a] text-white font-semibold shadow-sm"
                : "border-white/30 bg-[var(--kiro-purple-hover)] text-white hover:bg-[#5c23b8] hover:border-white/50"
            }`}
          >
            History
          </Link>

          {showUiLab && (
            <Link
              href="/debug/ui"
              transitionTypes={["ritual-forward"]}
              onClick={(e) => markNavigating("/debug/ui", e)}
              aria-current={activeStage === "debug" ? "page" : undefined}
              className={`px-2.5 py-1.5 rounded-xl border text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white ${
                activeStage === "debug"
                  ? "border-white bg-[#13141a] text-white font-semibold shadow-sm"
                  : "border-white/30 bg-[#5c23b8] text-white hover:bg-[#491996] hover:border-white/50"
              }`}
            >
              UI Lab
            </Link>
          )}
        </div>
      </PageShell>
      {navPending && (
        <div
          data-testid="crypt-nav-pending"
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 bg-white/80 motion-safe:animate-pulse"
        />
      )}
      <span role="status" aria-live="polite" className="sr-only">
        {navPending ? "Navigating to page..." : ""}
      </span>
    </header>
  );
}
