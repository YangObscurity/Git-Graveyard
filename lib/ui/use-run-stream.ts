"use client";

// Live view of one run: load the stored event log, then follow the SSE stream
// from the last stored seq. Both paths feed the same idempotent reducer, so a
// reconnect or an overlapping replay never applies an event twice.

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  clearLiveRunStreamSnapshot,
  reportLiveRunStreamSnapshot,
} from "@/lib/ui-debug";
import { eventStreamUrl, fetchRunEvents } from "./api";
import {
  applyRunEvents,
  createRunView,
  openAsks,
  pendingApprovals,
  type RunView,
} from "./run-model";

export interface RunStream {
  view: RunView;
  /** True until the stored log has been read (or failed to load). */
  loading: boolean;
  /** The live stream dropped and the browser is retrying. */
  reconnecting: boolean;
  /** Plain-words load failure, or null. */
  loadError: string | null;
  /**
   * Highest event sequence applied so far. Sent back to the server as the
   * `Last-Event-ID` (via the `lastEventId` query param) so a reconnect resumes
   * cleanly after this seq without replaying or dropping events.
   */
  lastEventSeq: number;
  /**
   * Read events newer than the last applied seq. Called after a user action so
   * its recorded event shows even while the stream is reconnecting. Does
   * nothing before the component has mounted.
   */
  refresh: () => Promise<void>;
  /** Every event applied so far, de-duplicated by seq and in seq order. */
  events: readonly unknown[];
}

export interface UseRunStreamOptions {
  /** Events already in hand (tests, replay, debug lab). Applied first. */
  initialEvents?: readonly unknown[];
  /** Set false to render from initialEvents only, with no network. */
  live?: boolean;
}

function isValidStreamEvent(ev: unknown): ev is { seq: number; kind: string } {
  if (!ev || typeof ev !== "object") return false;
  const rec = ev as { seq?: unknown; kind?: unknown };
  return (
    typeof rec.seq === "number" &&
    Number.isFinite(rec.seq) &&
    typeof rec.kind === "string" &&
    rec.kind.trim().length > 0
  );
}

function eventSeq(ev: unknown): number | null {
  return isValidStreamEvent(ev) ? ev.seq : null;
}

interface StreamReducerState {
  log: readonly unknown[];
  view: RunView;
  maxSeq: number;
}

function createInitialStreamState(seed?: readonly unknown[]): StreamReducerState {
  const initial: StreamReducerState = {
    log: [],
    view: createRunView(),
    maxSeq: Number.NEGATIVE_INFINITY,
  };
  return seed && seed.length > 0 ? streamStateReducer(initial, seed) : initial;
}

/**
 * Maintains one canonical seq-ordered log and derives RunView from that exact
 * order. In-order appends reduce incrementally; out-of-order backfills rebuild
 * the view from the sorted log so live view and replay never diverge.
 */
function streamStateReducer(
  state: StreamReducerState,
  incoming: readonly unknown[]
): StreamReducerState {
  const valid = incoming.filter(isValidStreamEvent);
  if (valid.length === 0) return state;

  // Fast append path: incoming batch is already strictly increasing past maxSeq.
  let canFastAppend = true;
  let prevSeq = state.maxSeq;
  for (const ev of valid) {
    if (ev.seq <= prevSeq) {
      canFastAppend = false;
      break;
    }
    prevSeq = ev.seq;
  }

  if (canFastAppend) {
    const nextLog = state.log.length === 0 ? valid.slice() : [...state.log, ...valid];
    const nextView = applyRunEvents(state.view, valid);
    return {
      log: nextLog,
      view: nextView,
      maxSeq: prevSeq,
    };
  }

  const bySeq = new Map<number, unknown>();
  for (const ev of state.log) {
    const s = eventSeq(ev);
    if (s !== null) bySeq.set(s, ev);
  }
  let changed = false;
  let hasOutOfOrderInsert = false;
  let nextMaxSeq = state.maxSeq;
  const appended: unknown[] = [];

  for (const ev of valid) {
    if (!bySeq.has(ev.seq)) {
      bySeq.set(ev.seq, ev);
      changed = true;
      if (ev.seq < state.maxSeq) {
        hasOutOfOrderInsert = true;
      } else {
        appended.push(ev);
      }
      if (ev.seq > nextMaxSeq) {
        nextMaxSeq = ev.seq;
      }
    }
  }

  if (!changed) return state;

  const nextLog = [...bySeq.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, ev]) => ev);
  const nextView = hasOutOfOrderInsert
    ? applyRunEvents(createRunView(), nextLog)
    : applyRunEvents(state.view, appended);

  return {
    log: nextLog,
    view: nextView,
    maxSeq: nextMaxSeq,
  };
}

export function useRunStream(
  runId: string,
  options: UseRunStreamOptions = {}
): RunStream {
  const { initialEvents, live = true } = options;

  // Seeding in the initializer makes initialEvents visible to the first
  // render, which is what server-side rendering and tests see.
  const [streamState, apply] = useReducer(
    streamStateReducer,
    initialEvents,
    createInitialStreamState
  );
  const { view, log: events } = streamState;
  const [loading, setLoading] = useState<boolean>(live);
  const [reconnecting, setReconnecting] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const lastSeqRef = useRef(view.lastSeq);
  lastSeqRef.current = view.lastSeq;
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!mountedRef.current || !live || !runId) return;
    const result = await fetchRunEvents(runId, lastSeqRef.current + 1);
    if (mountedRef.current && result.ok) apply(result.events);
  }, [runId, live]);

  useEffect(() => {
    if (!live || !runId) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    let source: EventSource | null = null;

    async function start() {
      setLoadError(null);
      const stored = await fetchRunEvents(runId, 1);
      if (cancelled) return;

      let resumeFrom = lastSeqRef.current;
      if (stored.ok) {
        apply(stored.events);
        for (const ev of stored.events) {
          if (typeof ev.seq === "number" && ev.seq > resumeFrom) resumeFrom = ev.seq;
        }
      } else {
        setLoadError(
          stored.status === 404
            ? "Run not found."
            : "Could not read the stored event log. Live events will still appear."
        );
      }
      setLoading(false);

      if (typeof EventSource === "undefined") return;
      try {
        // Resume after the last applied seq so the server replays nothing the
        // client already has. On a later drop the browser re-requests this URL
        // and attaches the native Last-Event-ID header, which the server uses to
        // resume from the newest applied event.
        source = new EventSource(eventStreamUrl(runId, resumeFrom));
      } catch {
        setReconnecting(true);
        return;
      }
      source.onopen = () => {
        if (!cancelled) setReconnecting(false);
      };
      source.onmessage = (message) => {
        if (cancelled) return;
        try {
          apply([JSON.parse(message.data)]);
        } catch {
          // Keepalive or malformed line.
        }
      };
      source.onerror = () => {
        // EventSource retries on its own and re-sends Last-Event-ID (the id of
        // the last event it delivered), so the server resumes without replay.
        if (!cancelled) setReconnecting(true);
      };
    }

    start();

    return () => {
      cancelled = true;
      if (source) source.close();
    };
  }, [runId, live]);

  // Publish client-side stream telemetry to the UI debug store without
  // issuing any extra network calls or affecting SSR.
  useEffect(() => {
    if (!runId) return;
    reportLiveRunStreamSnapshot(runId, {
      runId,
      loading,
      reconnecting,
      loadError,
      lastSeq: view.lastSeq,
      phase: view.phase,
      outcome: view.outcome,
      pactStatus: view.pact.approved
        ? "approved"
        : view.pact.version !== null
        ? "draft"
        : "none",
      pactVersion: view.pact.version,
      skeletonCount: view.skeletons.length,
      pendingApprovalsCount: pendingApprovals(view).length,
      openAsksCount: openAsks(view).length,
      taskCount: view.tasks.length,
      updatedAt: Date.now(),
    });
  }, [runId, loading, reconnecting, loadError, view]);

  useEffect(() => {
    if (!runId) return;
    return () => {
      clearLiveRunStreamSnapshot(runId);
    };
  }, [runId]);

  return { view, loading, reconnecting, loadError, lastEventSeq: view.lastSeq, refresh, events };
}
