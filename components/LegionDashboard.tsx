"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  postApproval,
  postAskAnswer,
  postControl,
  postSkeletonAction,
  type ApiResult,
  type ApprovalDecision,
} from "@/lib/ui/api";
import {
  activeRunningCommand,
  elapsedSeconds as runElapsedSeconds,
  mergedTaskCount,
  openAsks,
  pendingApprovals as selectPendingApprovals,
  reconnectBannerText,
  skeletonElapsedSeconds,
} from "@/lib/ui/run-model";
import { announceRunPhase } from "@/lib/ui/run-phase-bus";
import { rememberInviteCode } from "@/lib/ui/invite-session";
import { describeOutcome, routes } from "@/lib/ui/run-routes";
import { useRunStream } from "@/lib/ui/use-run-stream";
import { ReplayStage } from "@/components/replay/ReplayStage";
import { Timeline } from "@/components/replay/Timeline";
import { nextDelayMs, type ReplayPacing, type ReplaySpeed } from "@/lib/ui/replay-clock";
import { LegionWaitingRoomCard } from "./LegionWaitingRoomCard";
import { LegionSkeletonCard, type SkeletonData } from "./LegionSkeletonCard";
import { LegionApprovalCard } from "./LegionApprovalCard";
import { LegionAskCard } from "./LegionAskCard";
import { LegionRunHeader, scrollToNeedsYouSlot } from "./LegionRunHeader";
import { LegionNecromancerChannel } from "./LegionNecromancerChannel";
import { LegionRunControls } from "./LegionRunControls";
import { TaskGraph, type TaskNode } from "./TaskGraph";
import { TaskTable } from "./TaskTable";
import { SealBadge } from "./ui/SealBadge";
import { StateGlyph } from "./ui/StateGlyph";
import { StatusPill } from "./ui/StatusPill";
import { StageActionBar } from "./ui/StageActionBar";

export interface LegionDashboardHandlers {
  handlePauseRun: () => Promise<void>;
  handleResumeRun: () => Promise<void>;
  handleStopRun: () => Promise<void>;
  handleCancelQueuedRun: () => Promise<void>;
  handleKillRun: () => Promise<void>;
  handleApprovalDecision: (
    approvalId: string,
    decision: "approve_once" | "approve_pattern" | "deny" | "deny_and_lay_to_rest"
  ) => Promise<void>;
  handleInterrupt: (skeletonId: string) => Promise<void>;
  handleReraise: (skeletonId: string) => Promise<void>;
  handleLayToRest: (skeletonId: string, choice?: "keep" | "discard") => Promise<void>;
  handleSendInstruction: (skeletonId: string, instruction?: string) => Promise<void>;
  handleAddReviewFocus: (skeletonId: string, focus?: string) => Promise<void>;
  handleAnswerAsk: (askId: string, answer: string) => Promise<boolean>;
}

export interface LegionDashboardProps {
  runId: string;
  isAdmin?: boolean;
  initialEvents?: unknown[];
  handlersRef?: { current: LegionDashboardHandlers | null };
}

/** A Skeleton that has reported nothing for this long is shown as silent. */
const SILENT_AFTER_SECONDS = 120;

function capNumber(
  caps: Record<string, unknown> | null,
  key: string
): number | null {
  const value = caps?.[key];
  return typeof value === "number" && value > 0 ? value : null;
}

/**
 * Extracts the sequence number at which each Skeleton was raised from the
 * recorded event stream so live-streamed Skeletons can be distinguished from
 * Skeletons already present in the initial snapshot.
 */
export function extractSkeletonRaisedSeqMap(
  events: readonly unknown[]
): Map<string, number> {
  const raisedSeqById = new Map<string, number>();
  for (const raw of events) {
    if (!raw || typeof raw !== "object") continue;
    const ev = raw as {
      seq?: unknown;
      kind?: unknown;
      skeletonId?: unknown;
      data?: { skeletonId?: unknown } | null;
    };
    if (typeof ev.seq !== "number" || !Number.isFinite(ev.seq)) continue;
    // Only a real `skeleton.raised` event seeds the baseline: a later event that
    // merely mentions an already-known Skeleton must not shift its raise point.
    if (ev.kind !== "skeleton.raised") continue;
    const rawId =
      typeof ev.skeletonId === "string" && ev.skeletonId.trim()
        ? ev.skeletonId
        : typeof ev.data?.skeletonId === "string" && ev.data.skeletonId.trim()
        ? ev.data.skeletonId
        : null;
    if (!rawId) continue;
    const prev = raisedSeqById.get(rawId);
    if (prev === undefined || ev.seq < prev) {
      raisedSeqById.set(rawId, ev.seq);
    }
  }
  return raisedSeqById;
}

/**
 * Returns true only when a Skeleton was raised after the initial snapshot's
 * baseline sequence during live streaming (never on initial load or replay).
 */
export function isSkeletonNewlyRaised(
  skeletonId: string,
  raisedSeqMap: ReadonlyMap<string, number>,
  mountLastSeq: number | null,
  isReplayOrStatic: boolean
): boolean {
  if (isReplayOrStatic || mountLastSeq === null) return false;
  const raisedSeq = raisedSeqMap.get(skeletonId);
  if (raisedSeq === undefined) return false;
  return raisedSeq > mountLastSeq;
}

export function LegionDashboard({
  runId,
  isAdmin = false,
  initialEvents,
  handlersRef,
}: LegionDashboardProps) {
  // The run's event log is the single source of state for this screen: stored
  // events first, then the live stream, de-duplicated by seq.
  const { view, loading, reconnecting, loadError, refresh, events: streamEvents } = useRunStream(runId, {
    initialEvents,
  });

  const streamEventsRef = useRef(streamEvents);
  streamEventsRef.current = streamEvents;

  const [actionError, setActionError] = useState<string | null>(null);
  const [controlAuthRequired, setControlAuthRequired] = useState<boolean>(false);
  const [unlockDraft, setUnlockDraft] = useState<string>("");
  const [now, setNow] = useState<number>(() => Date.now());
  // Synchronized task views: the same tasks render as a graph or a table, and
  // the selected task is preserved when the user toggles between them.
  const [taskView, setTaskView] = useState<"graph" | "table">("graph");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const mountLastSeqRef = useRef<number | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const [headerHeight, setHeaderHeight] = useState<number>(120);

  useEffect(() => {
    const el = headerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const rectH =
        typeof el.getBoundingClientRect === "function"
          ? el.getBoundingClientRect().height
          : 0;
      const h = Math.ceil(rectH || el.offsetHeight || 0);
      if (h > 0) setHeaderHeight(h);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Live/stage playback synchronization. The header owns the single collapsible
  // timeline; the stage mirrors the same cursor/playing/pacing/speed so both stay
  // in lockstep and the page never renders two transport decks at once.
  const [liveTimelineOpen, setLiveTimelineOpen] = useState(false);
  const [stageCursor, setStageCursor] = useState<number>(0);
  const [stagePlaying, setStagePlaying] = useState<boolean>(false);
  const [stagePacing, setStagePacing] = useState<ReplayPacing>("even");
  const [stageSpeed, setStageSpeed] = useState<ReplaySpeed>(1);
  const [isFollowingLive, setIsFollowingLive] = useState<boolean>(true);

  // A run with no events yet is shown as queued (its first event is run.queued).
  const phase: string = view.phase === "unknown" ? "queued" : view.phase;
  const isDone = phase === "done";
  const outcome = describeOutcome(view.outcome);
  const isReplayOrStatic = initialEvents !== undefined || isDone;

  // The live stage only exists once a non-queued run has streamed events.
  const hasLiveStage = phase !== "queued" && streamEvents.length > 0;
  // While following live (or before a manual scrub in static/replay mode) the
  // cursor tracks the tail; a manual scrub pins it to the chosen position.
  const effectiveStageCursor = isFollowingLive
    ? streamEvents.length
    : Math.min(stageCursor, streamEvents.length);
  const handleStageCursorChange = (next: number) => {
    setStagePlaying(false);
    setStageCursor(next);
    setIsFollowingLive(next >= streamEvents.length);
  };
  const handleToggleStagePlay = () => {
    const nextPlaying = !stagePlaying;
    if (nextPlaying) {
      setIsFollowingLive(false);
      if (effectiveStageCursor >= streamEvents.length && streamEvents.length > 0) {
        setStageCursor(0);
      }
      setStagePlaying(true);
    } else {
      setStagePlaying(false);
    }
  };
  const handleJumpLive = () => {
    setStagePlaying(false);
    setIsFollowingLive(true);
    setStageCursor(streamEvents.length);
  };

  // Drive the shared stage cursor while the header Play control is active on a
  // live run. The timer advances one event at a time using the same replay clock
  // as autoplay elsewhere; it must not route through handleStageCursorChange or
  // playback would stop after a single step. It reads the stream through a ref so
  // arriving live events never reset an in-flight playback step.
  useEffect(() => {
    if (!stagePlaying) return;
    const eventsNow = streamEventsRef.current;
    if (effectiveStageCursor >= eventsNow.length) {
      setStagePlaying(false);
      return;
    }
    const delay = Math.max(
      16,
      nextDelayMs(eventsNow, effectiveStageCursor, {
        pacing: stagePacing,
        speed: stageSpeed,
      })
    );
    const timer = setTimeout(() => {
      const latestLen = streamEventsRef.current.length;
      setStageCursor((prev) => Math.min(latestLen, prev + 1));
    }, delay);
    return () => clearTimeout(timer);
  }, [stagePlaying, effectiveStageCursor, stagePacing, stageSpeed]);

  // Baseline the snapshot seq after the first loaded snapshot so only live
  // Skeletons raised at seq > mountLastSeqRef animate in.
  useEffect(() => {
    if (isReplayOrStatic) return;
    if (!loading && mountLastSeqRef.current === null) {
      mountLastSeqRef.current = view.lastSeq;
    }
  }, [isReplayOrStatic, loading, view.lastSeq]);

  const raisedSeqMap = useMemo(
    () => extractSkeletonRaisedSeqMap(streamEvents),
    [streamEvents]
  );

  const pendingApprovals = selectPendingApprovals(view);
  const asksOpen = openAsks(view);
  const needsUserCount = pendingApprovals.length + asksOpen.length;

  // One-second tick for the run clock and silence detection.
  useEffect(() => {
    if (isDone) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isDone]);

  // Tab title when something needs the user (Requirement 37.4). The previous
  // title is restored on unmount or when the needs-user state clears.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const previous = document.title;
    document.title =
      needsUserCount > 0
        ? `[Action Needed] Legion - Git-Graveyard`
        : `Git-Graveyard: Legion - ${runId}`;
    return () => {
      document.title = previous;
    };
  }, [needsUserCount, runId]);

  // Let the nav stepper follow the run.
  useEffect(() => {
    if (view.phase !== "unknown") {
      announceRunPhase({ runId, phase: view.phase, outcome: view.outcome });
    }
  }, [runId, view.phase, view.outcome]);

  // Every action posts to the backend; the recorded event then arrives on the
  // stream (or through refresh) and updates the view. Nothing is assumed to
  // have happened until the log says so.
  async function act(request: Promise<ApiResult<unknown>>): Promise<boolean> {
    setActionError(null);
    const result = await request;
    if (!result.ok) {
      setActionError(result.message);
      if (result.status === 401 || result.status === 403) {
        setControlAuthRequired(true);
      }
      return false;
    }
    setControlAuthRequired(false);
    await refresh();
    return true;
  }

  const handleUnlockControls = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = unlockDraft.trim();
    if (!clean) return;
    rememberInviteCode(runId, clean);
    setUnlockDraft("");
    setControlAuthRequired(false);
    setActionError(null);
  };

  const handleCancelQueuedRun = async () => {
    await act(postControl(runId, "stop", "Failed to cancel queued run"));
  };

  const handleApprovalDecision = async (
    approvalId: string,
    decision: ApprovalDecision
  ) => {
    await act(postApproval(runId, approvalId, decision));
  };

  const handlePauseRun = async () => {
    await act(postControl(runId, "pause", "Failed to pause run"));
  };

  const handleResumeRun = async () => {
    await act(postControl(runId, "resume", "Failed to resume run"));
  };

  const handleStopRun = async () => {
    await act(postControl(runId, "stop", "Failed to stop run"));
  };

  const handleKillRun = async () => {
    await act(postControl(runId, "kill", "Failed to kill run"));
  };

  const handleLayToRest = async (
    skeletonId: string,
    choice: "keep" | "discard" = "keep"
  ) => {
    await act(
      postSkeletonAction(
        runId,
        skeletonId,
        { action: "lay_to_rest", choice },
        "Failed to lay skeleton to rest"
      )
    );
  };

  const handleReraise = async (skeletonId: string) => {
    await act(
      postSkeletonAction(runId, skeletonId, { action: "reraise" }, "Failed to reraise skeleton")
    );
  };

  const handleInterrupt = async (skeletonId: string) => {
    await act(
      postSkeletonAction(runId, skeletonId, { action: "interrupt" }, "Failed to interrupt skeleton")
    );
  };

  const handleSendInstruction = async (skeletonId: string, instruction?: string) => {
    const text = instruction?.trim();
    if (!text) {
      setActionError("Write the instruction before sending it.");
      return;
    }
    await act(
      postSkeletonAction(
        runId,
        skeletonId,
        { action: "send_instruction", instruction: text },
        "Failed to send instruction"
      )
    );
  };

  const handleAddReviewFocus = async (skeletonId: string, focus?: string) => {
    const text = focus?.trim();
    if (!text) {
      setActionError("Write the review focus before adding it.");
      return;
    }
    await act(
      postSkeletonAction(
        runId,
        skeletonId,
        { action: "add_review_focus", focus: text },
        "Failed to add review focus"
      )
    );
  };

  const handleAnswerAsk = async (askId: string, answer: string): Promise<boolean> => {
    const text = answer.trim();
    if (!text) {
      setActionError("Write an answer before sending it.");
      return false;
    }
    return act(postAskAnswer(runId, askId, text));
  };

  if (handlersRef) {
    handlersRef.current = {
      handlePauseRun,
      handleResumeRun,
      handleStopRun,
      handleCancelQueuedRun,
      handleKillRun,
      handleApprovalDecision,
      handleInterrupt,
      handleReraise,
      handleLayToRest,
      handleSendInstruction,
      handleAddReviewFocus,
      handleAnswerAsk,
    };
  }

  const referenceTimeMs = isReplayOrStatic ? (view.lastEventTs ?? now) : now;
  const elapsedSeconds = runElapsedSeconds(view, referenceTimeMs);

  // Skeleton cards, Exhumer first (Requirement 37.3)
  const isStarting = phase === "exhume" || phase === "plan";
  const skeletonList: SkeletonData[] = view.skeletons
    .map((skel): SkeletonData => {
      const lastTs = skel.lastEvent?.ts;
      const silentSeconds =
        skel.state === "running" && typeof lastTs === "number" && !isDone
          ? Math.max(0, Math.floor((referenceTimeMs - lastTs) / 1000))
          : 0;
      return {
        ...skel,
        elapsedSeconds: skeletonElapsedSeconds(skel, referenceTimeMs),
        silentSeconds,
        isSilent: silentSeconds >= SILENT_AFTER_SECONDS,
      };
    })
    .sort((a, b) => {
      if (a.role.toLowerCase() === "exhumer") return -1;
      if (b.role.toLowerCase() === "exhumer") return 1;
      return a.skeletonId.localeCompare(b.skeletonId);
    });

  // While the sandbox is being prepared the Exhumer has not been raised as a
  // Skeleton yet; its card shows the baseline commands the log has recorded.
  if (isStarting && !skeletonList.some((s) => s.role.toLowerCase() === "exhumer")) {
    skeletonList.unshift({
      skeletonId: "exhumer",
      role: "exhumer",
      state: "starting",
      taskIds: [],
      attempt: 1,
      sessionId: null,
      modelId: null,
      currentToolCall: null,
      toolCallsCount: 0,
      logs: [],
      commands: view.commands,
      elapsedSeconds,
      credits: null,
      worktree: "exhume",
      lastEvent: null,
      silentSeconds: 0,
      isSilent: false,
    });
  }

  const youActionDescription =
    pendingApprovals.length > 0
      ? `Approval required: ${pendingApprovals[0].command}`
      : asksOpen.length > 0
      ? `Question waiting: ${asksOpen[0].question}`
      : null;

  const dashboardUiState:
    | "loading"
    | "queued"
    | "running"
    | "paused"
    | "completed"
    | "failed"
    | "stopped" =
    loading && view.lastSeq === 0
      ? "loading"
      : isDone
      ? view.outcome === "cancelled" || view.outcome === "killed"
        ? "stopped"
        : outcome.tone === "crimson"
        ? "failed"
        : "completed"
      : view.paused
      ? "paused"
      : phase === "queued"
      ? "queued"
      : "running";

  // The run does not exist: nothing to steer.
  if (!loading && view.lastSeq === 0 && loadError === "Run not found.") {
    return (
      <section
        data-testid="legion-run-not-found"
        data-ui-element="legion-dashboard"
        data-ui-state="failed"
        data-run-id={runId}
        className="crypt-panel-engraved rounded-2xl p-6 sm:p-8 border-l-4 border-l-[var(--crimson-seal)] space-y-5"
      >
        <div className="flex items-start gap-4">
          <div className="space-y-2">
            <StatusPill
              tone="crimson"
              label="Not found"
              icon={<StateGlyph family="fail" variant="seal-broken" />}
              uiState="failed"
            />
            <h1 className="t-h2 text-xl sm:text-2xl font-bold text-[var(--fg-bone)]">
              Run not found
            </h1>
          </div>
        </div>
        <p className="text-sm text-[var(--fg-parchment)] leading-relaxed">
          No run with the ID {runId} is recorded here. Check the link, or pick a
          run from History.
        </p>
        <div className="flex flex-wrap gap-3">
          <Link
            href={routes.history()}
            transitionTypes={["ritual-back"]}
            className="crypt-btn-primary"
          >
            Open History
          </Link>
          <Link
            href={routes.gate()}
            transitionTypes={["ritual-back"]}
            className="crypt-btn-ghost"
          >
            Return to Gate
          </Link>
        </div>
      </section>
    );
  }

  const doneAccent =
    outcome.tone === "emerald"
      ? {
          border: "border-[var(--state-risen-border)]",
          seal: "text-[var(--state-risen-fg)]",
        }
      : outcome.tone === "amber"
      ? {
          border: "border-[var(--arcane-amber-border)]",
          seal: "text-[var(--state-wait-fg)]",
        }
      : outcome.tone === "crimson"
      ? {
          border: "border-[var(--crimson-seal-border)]",
          seal: "text-[var(--state-fail-fg)]",
        }
      : {
          border: "border-[var(--border-engraved)]",
          seal: "text-[var(--fg-ash)]",
        };

  const tasksTotal = view.tasks.length > 0 ? view.tasks.length : undefined;
  const runningCommand = activeRunningCommand(view);

  // The graph and table render this exact list, so they always agree.
  const taskNodes: TaskNode[] = view.tasks.map((t) => ({
    taskId: t.taskId,
    state: t.state,
    attempt: t.attempt,
    verdict: t.verdict ?? null,
    dependencies: t.dependencies ?? [],
  }));

  const interactiveWorkspace = (
    <>
      {/* Run Controls */}
      <LegionRunControls
        runId={runId}
        isPaused={view.paused}
        isAdmin={isAdmin}
        phase={phase}
        disabled={isDone}
        onPause={handlePauseRun}
        onResume={handleResumeRun}
        onStop={handleStopRun}
        onKill={handleKillRun}
      />

      {/* Queued-only fallback inbox badge (in active runs it lives inside Needs you header to prevent layout shift) */}
      {phase === "queued" && needsUserCount > 0 && (
        <div
          data-testid="legion-inbox-badge"
          className="crypt-enter crypt-notice crypt-notice--wait rounded-xl text-sm text-[var(--state-wait-fg)] items-center justify-between flex-wrap"
        >
          <div className="flex items-center gap-2.5 flex-wrap">
            <StatusPill
              tone="amber"
              pulse
              label={`Inbox: ${needsUserCount}`}
              icon={<StateGlyph family="wait" variant="flame" />}
              uiState="needs-user"
            />
            <span>
              {needsUserCount} item{needsUserCount === 1 ? "" : "s"} need your attention.
            </span>
          </div>
          <a
            href="#needs-you-slot"
            onClick={(e) => {
              if (scrollToNeedsYouSlot()) {
                e.preventDefault();
              }
            }}
            className="text-xs font-semibold text-[var(--fg-bone)] underline underline-offset-4"
          >
            Jump to Needs you
          </a>
        </div>
      )}

      {/* SSE Down / Reconnecting Indicator */}
      {reconnecting && (
        <div className="crypt-enter crypt-notice crypt-notice--wait rounded-xl text-sm text-[var(--state-wait-fg)] items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2.5">
            <StateGlyph family="wait" variant="hourglass" />
            <span className="font-mono text-xs">{reconnectBannerText(view.lastSeq)}</span>
          </div>
          <StatusPill tone="amber" pulse label="Offline" uiState="reconnecting" />
        </div>
      )}

      {/* Load or action error, in plain words */}
      {(loadError || actionError) && (
        <div
          data-testid="legion-error-notice"
          role="alert"
          className="crypt-enter crypt-notice crypt-notice--fail rounded-xl flex-col items-stretch p-4 text-sm text-[var(--state-fail-fg)] space-y-2.5"
        >
          {loadError && <p>{loadError}</p>}
          {actionError && <p>{actionError}</p>}
          {controlAuthRequired && (
            <form
              data-testid="legion-unlock-form"
              onSubmit={handleUnlockControls}
              className="flex flex-wrap items-center gap-2.5 pt-1"
            >
              <input
                type="password"
                value={unlockDraft}
                onChange={(e) => setUnlockDraft(e.target.value)}
                placeholder="Enter invite code for this run"
                data-testid="legion-unlock-code-input"
                aria-label="Invite code for run controls"
                className="crypt-input flex-1 min-w-[220px] max-w-sm text-xs"
              />
              <button
                type="submit"
                data-testid="legion-unlock-submit"
                disabled={!unlockDraft.trim()}
                className="crypt-btn-primary crypt-btn-sm"
              >
                Save invite code
              </button>
            </form>
          )}
        </div>
      )}

      {/* Run Recovering Banner */}
      {view.recovering && !isDone && (
        <div className="kiro-panel rounded-2xl p-4 text-sm text-[var(--fg-bone)] flex items-center gap-3">
          <StateGlyph family="kiro" variant="session" />
          <span>
            The Necromancer is recovering after a restart. Recovering state is indicated on affected cards.
          </span>
        </div>
      )}

      {/* The Pact needs the user before any builder starts */}
      {(phase === "plan" || phase === "pact_review") && (
        <div
          data-testid="legion-pact-cta"
          className="crypt-panel-engraved rounded-2xl border-[var(--arcane-amber-border)] p-5 sm:p-6 flex flex-col md:flex-row md:items-center md:justify-between gap-4"
        >
          <div className="space-y-1">
            <h2 className="t-h3 text-base sm:text-lg font-bold text-[var(--fg-bone)]">
              {phase === "pact_review"
                ? "The Pact is waiting for your approval"
                : "The Planner is writing the Pact"}
            </h2>
            <p className="text-sm text-[var(--fg-ash)]">
              {phase === "pact_review"
                ? "No Skeleton starts until you approve the Pact. Read it, edit it, then approve or stop."
                : "You can open the Pact now and watch it being drafted."}
            </p>
          </div>
          <Link
            href={routes.pact(runId)}
            transitionTypes={["ritual-back"]}
            className={`${
              phase === "pact_review" ? "crypt-btn-primary" : "crypt-btn-ghost"
            } shrink-0`}
          >
            Open the Pact
          </Link>
        </div>
      )}

      {/* Partial State Banner */}
      {view.outcome === "partial" && (
        <div className="crypt-notice crypt-notice--wait rounded-xl text-sm text-[var(--state-wait-fg)]">
          <StateGlyph family="wait" variant="hourglass" />
          <span>
            Run status: partial. Some tasks merged successfully, while other tasks failed or were abandoned.
          </span>
        </div>
      )}

      {/* Run-level Error Banner */}
      {view.error && (
        <div className="crypt-notice crypt-notice--fail rounded-xl flex-col items-stretch p-4 sm:p-5 space-y-2.5 text-sm">
          <div className="flex items-center gap-2 font-bold text-[var(--state-fail-fg)]">
            <StateGlyph family="fail" variant="cross" />
            <span>Run-level error occurred:</span>
          </div>
          <div className="text-[var(--fg-parchment)]">{view.error}</div>
          <div className="pt-1 flex flex-wrap gap-4 text-xs">
            <a
              href={routes.eventLog(runId)}
              className="text-[var(--state-risen-fg)] underline underline-offset-4"
            >
              View kept event evidence log
            </a>
            <Link
              href={routes.relic(runId)}
              transitionTypes={["ritual-forward"]}
              className="text-[var(--state-risen-fg)] underline underline-offset-4"
            >
              View kept artifacts and commit state
            </Link>
          </div>
        </div>
      )}

      {/* Waiting Room: when queued, ONE waiting-room card and NO Skeleton cards */}
      {phase === "queued" ? (
        <LegionWaitingRoomCard
          position={view.queuePosition}
          ahead={
            typeof view.queuePosition === "number"
              ? Math.max(0, view.queuePosition - 1)
              : null
          }
          runId={runId}
          onCancel={handleCancelQueuedRun}
        />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Column: Sandbox notice, Task Graph/Table, Skeleton Cards */}
          <div className="lg:col-span-7 space-y-6 min-w-0">
            {/* Starting / Sandbox Preparing State */}
            {phase === "exhume" && (
              <div className="crypt-notice crypt-notice--wait rounded-xl text-sm text-[var(--state-wait-fg)]">
                <StateGlyph family="wait" variant="flame" />
                <span>
                  Preparing the sandbox... The Exhumer is establishing the baseline environment.
                </span>
              </div>
            )}

            {/* Synchronized Task Graph / Table */}
            {taskNodes.length > 0 && (
              <section className="space-y-3" data-testid="legion-task-views">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <h2 className="t-h3 text-sm sm:text-base font-bold text-[var(--fg-bone)] uppercase tracking-wider">
                    Tasks ({taskNodes.length})
                  </h2>
                  <div
                    role="group"
                    aria-label="Task view"
                    className="crypt-segmented"
                  >
                    <button
                      type="button"
                      data-testid="task-view-graph"
                      aria-pressed={taskView === "graph"}
                      onClick={() => React.startTransition(() => setTaskView("graph"))}
                    >
                      Graph
                    </button>
                    <button
                      type="button"
                      data-testid="task-view-table"
                      aria-pressed={taskView === "table"}
                      onClick={() => React.startTransition(() => setTaskView("table"))}
                    >
                      Table
                    </button>
                  </div>
                </div>
                <div key={taskView} className="crypt-tab-panel">
                  {taskView === "graph" ? (
                    <TaskGraph
                      tasks={taskNodes}
                      selectedTaskId={selectedTaskId}
                      onSelectTask={(taskId) =>
                        setSelectedTaskId((prev) => (prev === taskId ? null : taskId))
                      }
                    />
                  ) : (
                    <TaskTable
                      tasks={taskNodes}
                      selectedTaskId={selectedTaskId}
                      onSelectTask={(taskId) =>
                        setSelectedTaskId((prev) => (prev === taskId ? null : taskId))
                      }
                    />
                  )}
                </div>
              </section>
            )}

            {/* Skeleton Cards */}
            <section className="space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="t-h3 text-sm sm:text-base font-bold text-[var(--fg-bone)] uppercase tracking-wider">
                  Skeleton Cards ({skeletonList.length})
                </h2>
              </div>

              {skeletonList.length === 0 ? (
                <div className="crypt-panel rounded-2xl text-sm text-[var(--fg-ash)] p-8 text-center">
                  {phase === "pact_review"
                    ? "No Skeleton has been raised yet. Builders start after the Pact is approved."
                    : "No active Skeletons in the Legion right now."}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4">
                  {skeletonList.map((skel) => {
                    const newlyRaised = isSkeletonNewlyRaised(
                      skel.skeletonId,
                      raisedSeqMap,
                      mountLastSeqRef.current,
                      isReplayOrStatic
                    );
                    const linkedToSelectedTask = Boolean(
                      selectedTaskId && skel.taskIds.includes(selectedTaskId)
                    );
                    return (
                      <LegionSkeletonCard
                        key={skel.skeletonId}
                        skeleton={skel}
                        runDone={isDone}
                        recovering={view.recovering}
                        isNewlyRaised={newlyRaised}
                        isSelectedTask={linkedToSelectedTask}
                        onInterrupt={handleInterrupt}
                        onReraise={handleReraise}
                        onLayToRest={handleLayToRest}
                        onSendInstruction={handleSendInstruction}
                        onAddReviewFocus={handleAddReviewFocus}
                      />
                    );
                  })}
                </div>
              )}
            </section>
          </div>

          {/* Right Column: Sticky Needs you slot + Necromancer Channel */}
          <div className="lg:col-span-5 space-y-6 min-w-0 lg:sticky lg:top-[calc(4rem+var(--legion-header-h,120px)+0.75rem)] lg:max-h-[calc(100vh-4rem-var(--legion-header-h,120px)-1.5rem)] lg:overflow-y-auto lg:p-1 lg:-m-1">
            <section
              id={needsUserCount > 0 ? "needs-you-slot" : undefined}
              tabIndex={-1}
              data-testid="legion-needs-you"
              aria-label="Needs you"
              style={{
                scrollMarginTop: "calc(4rem + var(--legion-header-h, 120px) + 1rem)",
              }}
              className={`crypt-panel rounded-2xl p-4 sm:p-5 space-y-4 outline-none lg:min-h-[340px] flex flex-col ${
                needsUserCount > 0
                  ? "border-[var(--arcane-amber-border)] shadow-[var(--shadow-slab),var(--glow-amber)]"
                  : ""
              }`}
            >
              <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] pb-3">
                <div className="flex items-center gap-2.5 flex-wrap min-w-0">
                  <h2 className="t-h3 text-base sm:text-lg font-bold text-[var(--fg-bone)]">
                    Needs you
                  </h2>
                  {phase !== "queued" && needsUserCount > 0 && (
                    <span
                      data-testid="legion-inbox-badge"
                      className="inline-flex items-center px-2 py-0.5 rounded-full border border-[var(--arcane-amber-border)] bg-[var(--arcane-amber-dim)] text-xs font-mono text-[var(--state-wait-fg)] whitespace-nowrap"
                    >
                      Inbox: {needsUserCount}
                    </span>
                  )}
                </div>
                <StatusPill
                  tone={needsUserCount > 0 ? "amber" : "neutral"}
                  pulse={needsUserCount > 0}
                  label={needsUserCount > 0 ? `${needsUserCount} open` : "Clear"}
                  icon={
                    <StateGlyph
                      family={needsUserCount > 0 ? "wait" : "idle"}
                      variant={needsUserCount > 0 ? "flame" : "check"}
                    />
                  }
                  uiState={needsUserCount > 0 ? "needs-user" : "clear"}
                />
              </div>

              {needsUserCount === 0 && (
                <div className="crypt-well rounded-xl p-4 text-xs text-[var(--fg-ash)] text-center flex-1 flex items-center justify-center">
                  Nothing needs your decision right now.
                </div>
              )}

              {/* Pending Approval Cards */}
              {pendingApprovals.length > 0 && (
                <div className="space-y-3">
                  <h3 className="text-xs font-bold text-[var(--state-wait-fg)] uppercase tracking-wider">
                    Pending Approvals ({pendingApprovals.length})
                  </h3>
                  {pendingApprovals.map((appr) => (
                    <LegionApprovalCard
                      key={appr.approvalId}
                      approval={appr}
                      onDecision={handleApprovalDecision}
                      referenceTimeMs={referenceTimeMs}
                    />
                  ))}
                </div>
              )}

              {/* Open questions for the user */}
              {asksOpen.length > 0 && (
                <div className="space-y-3" data-testid="legion-open-asks">
                  <h3 className="text-xs font-bold text-[var(--state-wait-fg)] uppercase tracking-wider">
                    Questions for You ({asksOpen.length})
                  </h3>
                  {asksOpen.map((ask) => (
                    <LegionAskCard
                      key={ask.askId}
                      ask={ask}
                      expiresAt={ask.expiresAt}
                      onAnswer={handleAnswerAsk}
                      referenceTimeMs={referenceTimeMs}
                    />
                  ))}
                </div>
              )}
            </section>

            {/* Necromancer Channel */}
            <LegionNecromancerChannel
              entries={view.channel}
              runDone={isDone}
              baselineSeq={isReplayOrStatic ? null : mountLastSeqRef.current}
            />
          </div>
        </div>
      )}
    </>
  );

  return (
    <div
      data-ui-element="legion-dashboard"
      data-ui-state={dashboardUiState}
      data-ui-variant={isAdmin ? "admin" : "viewer"}
      data-run-id={runId}
      data-run-phase={phase}
      style={{ "--legion-header-h": `${headerHeight}px` } as React.CSSProperties}
      className="space-y-6 text-[var(--fg-bone)]"
    >
      {/* Run Header */}
      <LegionRunHeader
        headerRef={headerRef}
        runId={runId}
        phase={phase}
        isReconnecting={reconnecting}
        latestToolCall={view.latestToolCall}
        activeCommand={
          runningCommand
            ? {
                command: runningCommand.command,
                skeletonId: runningCommand.skeletonId,
                step: runningCommand.step,
              }
            : null
        }
        pendingActionsCount={needsUserCount}
        pendingActionDescription={youActionDescription}
        canScrollToNeedsYou={needsUserCount > 0}
        elapsedSeconds={elapsedSeconds}
        tasksMerged={tasksTotal ? mergedTaskCount(view) : undefined}
        tasksTotal={tasksTotal}
        toolCallsUsed={view.toolCalls}
        toolCallsCap={capNumber(view.caps, "maxToolCalls")}
        wallClockMinutes={Math.floor(elapsedSeconds / 60)}
        wallClockCapMinutes={capNumber(view.caps, "maxMinutes")}
        creditsUsed={null}
        creditsCap={capNumber(view.caps, "maxCredits")}
        budgetPercent={view.latestBudgetPercent?.percent ?? null}
        budgetPercents={
          Object.keys(view.budgetPercents).length > 0 ? view.budgetPercents : null
        }
        timelineToggle={
          hasLiveStage && !isReplayOrStatic
            ? {
                open: liveTimelineOpen,
                onToggle: () => setLiveTimelineOpen((v) => !v),
                label: liveTimelineOpen ? "Hide timeline" : "Timeline",
              }
            : undefined
        }
        timelineSlot={
          hasLiveStage && !isReplayOrStatic ? (
            <Timeline
              events={streamEvents}
              cursor={effectiveStageCursor}
              onCursorChange={handleStageCursorChange}
              playing={stagePlaying}
              onTogglePlay={handleToggleStagePlay}
              pacing={stagePacing}
              onPacingChange={setStagePacing}
              speed={stageSpeed}
              onSpeedChange={setStageSpeed}
              live={true}
              isFollowingLive={isFollowingLive}
              onJumpLive={handleJumpLive}
            />
          ) : undefined
        }
      />

      {/* Run concluded or Step 4 guidance in a height-locked slot so state changes never shift the stage */}
      <div
        data-testid="legion-guidance-slot"
        className="min-h-[76px] [&>[data-ui-element='stage-action-bar']]:min-h-[76px]"
      >
        {isDone ? (
          <div
            data-testid="legion-done-banner"
            className={`crypt-panel-engraved rounded-2xl border-l-4 ${doneAccent.border} px-4 py-3.5 sm:px-5 sm:py-4 min-h-[76px] flex flex-col md:flex-row md:items-center md:justify-between gap-3`}
          >
            <div className="flex items-center gap-3 min-w-0">
              <SealBadge
                variant={outcome.tone === "emerald" ? "check" : "shield"}
                size={24}
                className="shrink-0"
              />
              <div className="flex flex-col sm:flex-row sm:items-baseline sm:gap-2.5 min-w-0">
                <h2 className="t-h3 text-sm sm:text-base font-bold text-[var(--fg-bone)] whitespace-nowrap">
                  Run Concluded ({outcome.label})
                </h2>
                <p className="text-xs sm:text-sm text-[var(--fg-ash)] truncate">
                  The run has ended. The cards below remain readable.
                </p>
              </div>
            </div>
            <div className="shrink-0">
              <Link
                href={routes.relic(runId)}
                transitionTypes={["ritual-forward"]}
                className="crypt-btn-primary crypt-btn-sm rounded-xl whitespace-nowrap"
              >
                Open the Reliquary
              </Link>
            </div>
          </div>
        ) : needsUserCount > 0 ? (
          <StageActionBar
            testId="legion-next-step"
            stepLabel="Step 4 of 5 · Action Needed"
            tone="amber"
            statusText={`${needsUserCount} pending item${needsUserCount === 1 ? "" : "s"} waiting for your decision below.`}
            primaryAction={
              <button
                type="button"
                onClick={() => scrollToNeedsYouSlot()}
                className="crypt-btn-primary crypt-btn-sm rounded-xl whitespace-nowrap"
              >
                Jump to Needs you ↓
              </button>
            }
          />
        ) : phase === "queued" ? (
          <StageActionBar
            testId="legion-next-step"
            stepLabel="Step 4 of 5 · Queued"
            tone="amber"
            statusText="Waiting in the admission queue before Exhume starts."
          />
        ) : phase === "exhume" ? (
          <StageActionBar
            testId="legion-next-step"
            stepLabel="Step 4 of 5 · Exhuming"
            tone="amber"
            statusText="Running sandbox baseline checks before drafting the Pact."
          />
        ) : phase === "plan" ? (
          <StageActionBar
            testId="legion-next-step"
            stepLabel="Step 4 of 5 · Drafting Pact"
            tone="purple"
            statusText="Drafting the repair Pact from baseline evidence."
          />
        ) : phase === "pact_review" ? (
          <StageActionBar
            testId="legion-next-step"
            stepLabel="Step 3 of 5 · Review Pact"
            tone="amber"
            statusText="The repair Pact is ready for your approval before Skeletons launch."
            primaryAction={
              <Link
                href={routes.pact(runId)}
                transitionTypes={["ritual-forward"]}
                className="crypt-btn-primary crypt-btn-sm rounded-xl whitespace-nowrap"
              >
                Open the Pact →
              </Link>
            }
          />
        ) : view.paused ? (
          <StageActionBar
            testId="legion-next-step"
            stepLabel="Step 4 of 5 · Paused"
            tone="amber"
            statusText="The run is paused. Resume below when ready to continue."
          />
        ) : (
          <StageActionBar
            testId="legion-next-step"
            stepLabel="Step 4 of 5 · Legion Active"
            tone="purple"
            statusText="Skeletons are repairing the repository in an isolated sandbox. No action needed right now."
          />
        )}
      </div>

      {hasLiveStage ? (
        <section data-testid="legion-stage" aria-label="Live run stage">
          <ReplayStage
            events={streamEvents}
            live={!isReplayOrStatic}
            hideTimeline={!isReplayOrStatic}
            afterPanesSlot={interactiveWorkspace}
            isFollowingLive={!isReplayOrStatic ? isFollowingLive : false}
            onIsFollowingLiveChange={!isReplayOrStatic ? setIsFollowingLive : undefined}
            cursor={effectiveStageCursor}
            onCursorChange={handleStageCursorChange}
            playing={stagePlaying}
            onPlayingChange={(next) => {
              if (next) {
                setIsFollowingLive(false);
                if (effectiveStageCursor >= streamEvents.length && streamEvents.length > 0) {
                  setStageCursor(0);
                }
              }
              setStagePlaying(next);
            }}
            pacing={stagePacing}
            onPacingChange={setStagePacing}
            speed={stageSpeed}
            onSpeedChange={setStageSpeed}
          />
        </section>
      ) : (
        interactiveWorkspace
      )}


    </div>
  );
}

export default LegionDashboard;
