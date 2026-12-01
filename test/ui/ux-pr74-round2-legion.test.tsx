/**
 * Round-2 follow-up coverage for the Legion cards and run controls.
 *
 *  - LegionAskCard / LegionApprovalCard: a non-finite `expiresAt` must never
 *    drive the render-time windowState comparison into an infinite loop.
 *  - LegionSkeletonCard: the interrupt confirmation exposes a stable id so the
 *    stale-interrupt focus reclaim can tell focus is inside the confirmation.
 *  - LegionRunControls: only the latest control request may clear the pending
 *    indicator, so an older Stop settling after Kill+Stop cannot wipe the newer
 *    Stop's pending state.
 *
 * Rendered through React SSR (no DOM) plus exported pure helpers, matching the
 * wave5/wave6 Legion suites.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { LegionAskCard } from "@/components/LegionAskCard";
import { LegionApprovalCard } from "@/components/LegionApprovalCard";
import {
  SkeletonInterruptConfirm,
  resolveInterruptConfirmRoot,
  type InterruptConfirmLookup,
} from "@/components/LegionSkeletonCard";
import { resolvePendingActionAfterSettle } from "@/components/LegionRunControls";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

describe("PR74 round 2: Legion expiry guards", () => {
  it("LegionAskCard does not throw when ask.expiresAt is NaN", () => {
    assert.doesNotThrow(() => {
      render(
        <LegionAskCard
          ask={{ askId: "ask-nan", question: "Proceed?", expiresAt: Number.NaN }}
        />
      );
    });
  });

  it("LegionAskCard does not throw when the expiresAt prop is NaN", () => {
    assert.doesNotThrow(() => {
      render(
        <LegionAskCard
          ask={{ askId: "ask-nan-prop", question: "Proceed?" }}
          expiresAt={Number.NaN}
        />
      );
    });
  });

  it("LegionAskCard does not throw when ask.expiresAt is Infinity", () => {
    assert.doesNotThrow(() => {
      render(
        <LegionAskCard
          ask={{
            askId: "ask-inf",
            question: "Proceed?",
            expiresAt: Number.POSITIVE_INFINITY,
          }}
        />
      );
    });
  });

  it("LegionApprovalCard does not throw when expiresAt is NaN", () => {
    assert.doesNotThrow(() => {
      render(
        <LegionApprovalCard
          approval={{
            approvalId: "appr-nan",
            command: "npm test",
            expiresAt: Number.NaN,
            status: "pending",
          }}
        />
      );
    });
  });

  it("LegionApprovalCard does not throw when expiresAt is Infinity", () => {
    assert.doesNotThrow(() => {
      render(
        <LegionApprovalCard
          approval={{
            approvalId: "appr-inf",
            command: "npm test",
            expiresAt: Number.POSITIVE_INFINITY,
            status: "pending",
          }}
        />
      );
    });
  });

  it("LegionApprovalCard still renders a real deadline as a countable remaining time", () => {
    const now = 1_700_000_000_000;
    const html = render(
      <LegionApprovalCard
        approval={{
          approvalId: "appr-ok",
          command: "npm test",
          expiresAt: now + 90_000,
          status: "pending",
        }}
        referenceTimeMs={now}
      />
    );
    assert.ok(html.includes("Expires in 1m 30s"));
    assert.ok(html.includes('data-testid="approval-remaining-bar"'));
  });
});

describe("PR74 round 2: interrupt confirmation focus root", () => {
  it("renders the interrupt confirmation root with the resolvable id and data-testid", () => {
    const html = render(
      <SkeletonInterruptConfirm
        skeletonId="sk-int"
        onConfirm={() => {}}
        onCancel={() => {}}
      />
    );
    assert.ok(html.includes('id="skeleton-interrupt-confirm-sk-int"'));
    assert.ok(html.includes('data-testid="skeleton-interrupt-confirm-sk-int"'));
  });

  it("resolveInterruptConfirmRoot prefers the id, then the collapse wrapper, then the data-testid", () => {
    const confirmEl = { marker: "confirm" } as unknown as Element;
    const collapseEl = { marker: "collapse" } as unknown as Element;
    const testIdEl = { marker: "testid" } as unknown as Element;

    const byConfirmId: InterruptConfirmLookup = {
      getElementById: (id) =>
        id === "skeleton-interrupt-confirm-sk" ? confirmEl : null,
      querySelector: () => null,
    };
    assert.equal(resolveInterruptConfirmRoot(byConfirmId, "sk"), confirmEl);

    const byCollapseId: InterruptConfirmLookup = {
      getElementById: (id) =>
        id === "skeleton-interrupt-collapse-sk" ? collapseEl : null,
      querySelector: () => null,
    };
    assert.equal(resolveInterruptConfirmRoot(byCollapseId, "sk"), collapseEl);

    const byTestId: InterruptConfirmLookup = {
      getElementById: () => null,
      querySelector: (selector) =>
        selector === '[data-testid="skeleton-interrupt-confirm-sk"]'
          ? testIdEl
          : null,
    };
    assert.equal(resolveInterruptConfirmRoot(byTestId, "sk"), testIdEl);

    assert.equal(resolveInterruptConfirmRoot(null, "sk"), null);
  });
});

describe("PR74 round 2: run-control pending settling", () => {
  it("only the latest control request clears the pending action", () => {
    // The newest request settles and clears its own action.
    assert.equal(
      resolvePendingActionAfterSettle({ requestId: 3, action: "stop" }, 3, "stop"),
      null
    );
    assert.equal(
      resolvePendingActionAfterSettle({ requestId: 2, action: "kill" }, 2, "kill"),
      null
    );

    // An older Stop settling after Stop -> Kill -> Stop must NOT wipe the newer
    // Stop's pending state.
    assert.equal(
      resolvePendingActionAfterSettle({ requestId: 1, action: "stop" }, 3, "stop"),
      "stop"
    );

    // An older Stop settling after a forced Kill must leave the Kill pending.
    assert.equal(
      resolvePendingActionAfterSettle({ requestId: 1, action: "stop" }, 2, "kill"),
      "kill"
    );

    // A newer-than-visible request settling leaves the visible action alone.
    assert.equal(
      resolvePendingActionAfterSettle({ requestId: 2, action: "kill" }, 2, "stop"),
      "stop"
    );

    // Nothing pending stays null.
    assert.equal(
      resolvePendingActionAfterSettle({ requestId: 5, action: "pause" }, 5, null),
      null
    );
  });
});

