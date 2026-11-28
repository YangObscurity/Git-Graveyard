import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { formatReplayReadout, nextDelayMs } from "@/lib/ui/replay-clock";

describe("replay-clock: formatReplayReadout", () => {
  it("formats 0 of N at cursor 0 and clamps out-of-range cursors", () => {
    const events = [
      { seq: 1, ts: Date.UTC(2026, 10, 22, 12, 43) },
      { seq: 2, ts: Date.UTC(2026, 10, 22, 12, 44) },
    ];
    assert.equal(formatReplayReadout(events, 0), "0 of 2");
    assert.equal(formatReplayReadout(events, -5), "0 of 2");
    assert.equal(formatReplayReadout([], 0), "0 of 0");
  });

  it("formats start (+0m), minutes, and hours in UTC MM-DD HH:mm", () => {
    const startTs = Date.UTC(2026, 10, 22, 12, 43); // 2026-11-22 12:43 UTC
    const events = Array.from({ length: 92 }, (_, idx) => {
      const seq = idx + 1;
      if (seq === 34) {
        return { seq, ts: Date.UTC(2026, 10, 22, 14, 12) }; // +1h 29m
      }
      if (seq === 10) {
        return { seq, ts: startTs + 15 * 60_000 }; // +15m
      }
      if (seq === 92) {
        return { seq, ts: startTs + 120 * 60_000 }; // +2h 0m
      }
      return { seq, ts: startTs };
    });

    assert.equal(
      formatReplayReadout(events, 1),
      "1 of 92 · #1 at 11-22 12:43 (+0m)"
    );
    assert.equal(
      formatReplayReadout(events, 10),
      "10 of 92 · #10 at 11-22 12:58 (+15m)"
    );
    assert.equal(
      formatReplayReadout(events, 34),
      "34 of 92 · #34 at 11-22 14:12 (+1h 29m)"
    );
    assert.equal(
      formatReplayReadout(events, 999),
      "92 of 92 · #92 at 11-22 14:43 (+2h 0m)"
    );
  });

  it("does not invent timestamp when ts is missing", () => {
    const events = [{ seq: 7 }];
    assert.equal(formatReplayReadout(events, 1), "1 of 1 · #7 (Not reported)");
  });
});

describe("replay-clock: nextDelayMs", () => {
  const base = 1_795_000_000_000;
  const events = [
    { seq: 1, ts: base },
    { seq: 2, ts: base + 1200 },
    { seq: 3, ts: base + 25_000 },
    { seq: 4, ts: base + 25_000 },
  ];

  it("uses evenStepMs / speed for even pacing", () => {
    assert.equal(nextDelayMs(events, 0, { pacing: "even", speed: 1 }), 600);
    assert.equal(nextDelayMs(events, 1, { pacing: "even", speed: 2 }), 300);
    assert.equal(
      nextDelayMs(events, 2, { pacing: "even", speed: 4, evenStepMs: 800 }),
      200
    );
  });

  it("clamps real pacing timestamp gaps to maxGapMs and scales by speed", () => {
    assert.equal(nextDelayMs(events, 0, { pacing: "real", speed: 1 }), 0);
    assert.equal(nextDelayMs(events, 1, { pacing: "real", speed: 1 }), 1200);
    assert.equal(nextDelayMs(events, 1, { pacing: "real", speed: 2 }), 600);
    assert.equal(nextDelayMs(events, 1, { pacing: "real", speed: 4 }), 300);

    // 23800ms gap clamped to default 4000ms
    assert.equal(nextDelayMs(events, 2, { pacing: "real", speed: 1 }), 4000);
    assert.equal(
      nextDelayMs(events, 2, { pacing: "real", speed: 2, maxGapMs: 3000 }),
      1500
    );

    // Identical timestamps produce 0ms delay
    assert.equal(nextDelayMs(events, 3, { pacing: "real", speed: 1 }), 0);
  });

  it("returns 0 at or past the end of events", () => {
    assert.equal(nextDelayMs(events, events.length, { pacing: "even", speed: 1 }), 0);
    assert.equal(nextDelayMs(events, events.length + 5, { pacing: "real", speed: 2 }), 0);
  });
});
