export type ReplayPacing = "real" | "even";
export type ReplaySpeed = 1 | 2 | 4;

export interface ReplayClockOptions {
  pacing: ReplayPacing;
  speed: ReplaySpeed | number;
  evenStepMs?: number;
  maxGapMs?: number;
}

const DEFAULT_EVEN_STEP_MS = 600;
const DEFAULT_MAX_GAP_MS = 4000;
const MS_PER_MINUTE = 60_000;

function readSeq(event: unknown): number | null {
  if (!event || typeof event !== "object") return null;
  const seq = (event as { seq?: unknown }).seq;
  return typeof seq === "number" && Number.isFinite(seq) ? seq : null;
}

function readTs(event: unknown): number | null {
  if (!event || typeof event !== "object") return null;
  const ts = (event as { ts?: unknown }).ts;
  if (typeof ts !== "number" || !Number.isFinite(ts)) return null;
  return Number.isNaN(new Date(ts).getTime()) ? null : ts;
}

function clampCursor(length: number, cursor: number): number {
  if (!Number.isFinite(cursor)) return 0;
  return Math.max(0, Math.min(length, Math.floor(cursor)));
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatUtcMinute(ts: number): string {
  const d = new Date(ts);
  const mm = pad2(d.getUTCMonth() + 1);
  const dd = pad2(d.getUTCDate());
  const hh = pad2(d.getUTCHours());
  const min = pad2(d.getUTCMinutes());
  return `${mm}-${dd} ${hh}:${min}`;
}

function formatElapsed(elapsedMs: number): string {
  const safeMs = Math.max(0, elapsedMs);
  const totalMinutes = Math.floor(safeMs / MS_PER_MINUTE);
  if (totalMinutes < 60) {
    return `+${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `+${hours}h ${minutes}m`;
}

function firstEventTs(events: readonly unknown[], limit: number): number | null {
  for (let i = 0; i < limit; i++) {
    const ts = readTs(events[i]);
    if (ts !== null) return ts;
  }
  return null;
}

/**
 * Formats the replay clock position and timestamp readout, e.g.
 * `"34 of 92 · #34 at 11-22 14:12 (+1h 29m)"`, or `"0 of N"` at cursor 0.
 */
export function formatReplayReadout(
  events: readonly unknown[],
  cursor: number
): string {
  const total = events.length;
  const pos = clampCursor(total, cursor);
  if (pos === 0 || total === 0) {
    return `0 of ${total}`;
  }

  const current = events[pos - 1];
  const seq = readSeq(current);
  const seqLabel = seq !== null ? `#${seq}` : "Not reported";
  const ts = readTs(current);
  if (ts === null) {
    return `${pos} of ${total} · ${seqLabel} (Not reported)`;
  }

  const firstTs = firstEventTs(events, pos);
  const elapsed = firstTs !== null ? formatElapsed(ts - firstTs) : "+0m";
  return `${pos} of ${total} · ${seqLabel} at ${formatUtcMinute(ts)} (${elapsed})`;
}

/**
 * Computes the delay in milliseconds before advancing from `cursor` to the next event.
 */
export function nextDelayMs(
  events: readonly unknown[],
  cursor: number,
  options: ReplayClockOptions
): number {
  const pos = clampCursor(events.length, cursor);
  if (pos >= events.length) return 0;

  const speed =
    typeof options.speed === "number" && Number.isFinite(options.speed) && options.speed > 0
      ? options.speed
      : 1;
  const evenStepMs =
    typeof options.evenStepMs === "number" &&
    Number.isFinite(options.evenStepMs) &&
    options.evenStepMs >= 0
      ? options.evenStepMs
      : DEFAULT_EVEN_STEP_MS;
  const maxGapMs =
    typeof options.maxGapMs === "number" &&
    Number.isFinite(options.maxGapMs) &&
    options.maxGapMs >= 0
      ? options.maxGapMs
      : DEFAULT_MAX_GAP_MS;

  if (options.pacing === "even") {
    return evenStepMs / speed;
  }

  if (pos === 0) {
    return 0;
  }

  const curTs = readTs(events[pos - 1]);
  const nextTs = readTs(events[pos]);
  if (curTs === null || nextTs === null) {
    return evenStepMs / speed;
  }

  const clampedGap = Math.max(0, Math.min(maxGapMs, nextTs - curTs));
  return clampedGap / speed;
}
