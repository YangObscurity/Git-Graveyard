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

function reducer(view: RunView, events: readonly unknown[]): RunView {
  return applyRunEvents(view, events);
}

function eventSeq(ev: unknown): number | null {
  const seq = (ev as { seq?: unknown } | null)?.seq;
  return typeof seq === "number" && Number.isFinite(seq) ? seq : null;
}

/** Accumulates raw events by seq so views that replay them see one ordered log. */
function eventLogReducer(log: readonly unknown[], incoming: readonly unknown[]): readonly unknown[] {
  const fresh = incoming.filter((ev) => eventSeq(ev) !== null);
  if (fresh.length === 0) return log;
  const bySeq = new Map<number, unknown>();
  for (const ev of log) bySeq.set(eventSeq(ev) as number, ev);
  let changed = false;
  for (const ev of fresh) {
    const seq = eventSeq(ev) as number;
    if (!bySeq.has(seq)) {
      bySeq.set(seq, ev);
      changed = true;
    }
  }
  if (!changed) return log;
  return [...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, ev]) => ev);
}

export function useRunStream(
  runId: string,
  options: UseRunStreamOptions = {}
): RunStream {
  const { initialEvents, live = true } = options;

  // Seeding in the initializer makes initialEvents visible to the first
  // render, which is what server-side rendering and tests see.
  const [view, applyView] = useReducer(reducer, initialEvents, (seed) =>
    applyRunEvents(createRunView(), seed ?? [])
  );
  const [events, applyLog] = useReducer(eventLogReducer, initialEvents, (seed) =>
    eventLogReducer([], seed ?? [])
  );
  const apply = useCallback((incoming: readonly unknown[]) => {
    applyView(incoming);
    applyLog(incoming);
  }, []);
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
