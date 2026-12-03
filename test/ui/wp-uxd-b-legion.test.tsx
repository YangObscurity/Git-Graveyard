import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";

import { LegionDashboard } from "@/components/LegionDashboard";
import { ReplayStage } from "@/components/replay/ReplayStage";
import {
  TaskGraph,
  computeTaskGraphLayout,
  type TaskNode,
} from "@/components/TaskGraph";
import { LegionApprovalCard } from "@/components/LegionApprovalCard";
import { LegionAskCard } from "@/components/LegionAskCard";
import {
  LegionNecromancerChannel,
  computeChannelScrollState,
  type ChannelEntry,
} from "@/components/LegionNecromancerChannel";
import { ChannelGraph } from "@/components/channels/ChannelGraph";
import { buildChannelGraph } from "@/lib/ui/crypt-map-model";
import { REPLAY_STAGE_MULTI_TASK_EVENTS } from "@/lib/debug/ui-fixtures";
import { buildRunView, type RunEvent } from "@/lib/ui/run-model";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

function makeTasksEvents(taskCount: number): RunEvent[] {
  const events: RunEvent[] = [
    { seq: 1, ts: 1_000, kind: "run.phase", actor: "necromancer", data: { phase: "legion" } },
    {
      seq: 2,
      ts: 2_000,
      kind: "pact.drafted",
      actor: "planner",
      data: {
        tasks: Array.from({ length: taskCount }, (_, idx) => ({
          id: `T${idx + 1}`,
          title: `Task ${idx + 1}`,
          role: "bonesetter",
        })),
      },
    },
  ];
  for (let i = 1; i <= taskCount; i++) {
    events.push({
      seq: 2 + i * 2 - 1,
      ts: 2_000 + i * 1000,
      kind: "task.state",
      actor: "scheduler",
      taskId: `T${i}`,
      data: { taskId: `T${i}`, state: i === 1 ? "running" : "pending", dependencies: [] },
    });
    events.push({
      seq: 2 + i * 2,
      ts: 2_500 + i * 1000,
      kind: "skeleton.raised",
      actor: "necromancer",
      skeletonId: `skel-${i}`,
      taskId: `T${i}`,
      data: { role: "bonesetter", taskIds: [`T${i}`] },
    });
  }
  return events;
}

describe("WP-UXD-B E01 & E06: fixed stage row height & aligned 12-column 7/5 split", () => {
  it("applies fixed 560px/640px row height classes and identical 7/5 split across ReplayStage and LegionDashboard", () => {
    const smallHtml = render(
      <LegionDashboard runId="run-small" initialEvents={makeTasksEvents(2)} />
    );
    const largeHtml = render(
      <LegionDashboard runId="run-large" initialEvents={makeTasksEvents(12)} />
    );

    for (const html of [smallHtml, largeHtml]) {
      assert.match(
        html,
        /data-testid="replay-stage-panes"[^>]*class="[^"]*grid-cols-1 lg:grid-cols-12 gap-6[^"]*lg:h-\[560px\] 2xl:h-\[640px\]/
      );
      // CryptMap and ChannelGraph share the 7/5 split and bounded height classes
      assert.ok(html.includes("lg:col-span-7 min-w-0 min-h-0 h-full"));
      assert.ok(html.includes("lg:col-span-5 min-w-0 min-h-0 h-full"));
      assert.match(
        html,
        /data-testid="crypt-map"[^>]*class="[^"]*lg:h-full min-h-0 overflow-hidden/
      );
      assert.match(
        html,
        /data-testid="channel-graph"[^>]*class="[^"]*lg:h-full min-h-0 overflow-hidden/
      );

      // Lower workspace row uses the exact same 12-col gap-6 and 7/5 split
      assert.ok(html.includes('class="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start"'));
      assert.ok(html.includes('class="lg:col-span-7 space-y-6 min-w-0"'));
      assert.ok(html.includes('class="lg:col-span-5 space-y-6 min-w-0 lg:sticky'));
    }
  });

  it("renders ChannelGraph zoom controls alongside preserveAspectRatio scaling", () => {
    const graph = buildChannelGraph(
      REPLAY_STAGE_MULTI_TASK_EVENTS,
      REPLAY_STAGE_MULTI_TASK_EVENTS.length
    );
    const html = render(<ChannelGraph graph={graph} />);
    assert.ok(html.includes('data-testid="channel-zoom-out"'));
    assert.ok(html.includes('data-testid="channel-zoom-fit"'));
    assert.ok(html.includes('data-testid="channel-zoom-in"'));
    assert.ok(html.includes('preserveAspectRatio="xMidYMid meet"'));
  });
});

describe("WP-UXD-B E07: TaskGraph adapts to width with auto-fill grid or full-width DAG", () => {
  it("uses an auto-fill minmax(200px,1fr) grid when tasks have no dependencies", () => {
    const tasks: TaskNode[] = [
      { taskId: "T1", state: "merged", attempt: 1, verdict: "approve", dependencies: [] },
      { taskId: "T2", state: "running", attempt: 1, verdict: null, dependencies: [] },
      { taskId: "T3", state: "pending", dependencies: [] },
    ];
    const html = render(<TaskGraph tasks={tasks} />);
    assert.ok(html.includes('data-layout-mode="grid"'));
    assert.ok(html.includes("grid-cols-[repeat(auto-fill,minmax(200px,1fr))]"));
    assert.ok(html.includes('data-testid="task-graph-node-T1"'));
    assert.ok(html.includes('data-testid="task-graph-node-T2"'));
    assert.ok(html.includes('data-testid="task-graph-node-T3"'));
  });

  it("uses full-width left-to-right DAG positioning when dependencies exist", () => {
    const tasks: TaskNode[] = [
      { taskId: "T1", state: "merged", attempt: 1, verdict: "approve", dependencies: [] },
      { taskId: "T2", state: "in_review", attempt: 2, verdict: null, dependencies: ["T1"] },
    ];
    const html = render(<TaskGraph tasks={tasks} />);
    assert.ok(html.includes('data-layout-mode="dag"'));
    assert.ok(html.includes('data-testid="task-graph-edge-T1-T2"'));
  });
});

describe("WP-UXD-B E08: sticky Needs-you with min-height and roomy Approval/Ask cards", () => {
  it("reserves minimum height on Needs-you and keeps inbox badge inside Needs-you so approvals do not shift neighbors", () => {
    const clearEvents = makeTasksEvents(2);
    const pendingEvents: RunEvent[] = [
      ...clearEvents,
      {
        seq: 10,
        ts: 10_000,
        kind: "approval.requested",
        actor: "necromancer",
        skeletonId: "skel-1",
        data: { approvalId: "ap-1", argv: ["npm", "test"], cwd: "/repo/a/very/long/path" },
      },
    ];

    const clearHtml = render(<LegionDashboard runId="run-clear" initialEvents={clearEvents} />);
    const pendingHtml = render(<LegionDashboard runId="run-pend" initialEvents={pendingEvents} />);

    assert.match(
      clearHtml,
      /data-testid="legion-needs-you"[^>]*class="[^"]*lg:min-h-\[340px\]/
    );
    assert.match(
      pendingHtml,
      /data-testid="legion-needs-you"[^>]*class="[^"]*lg:min-h-\[340px\]/
    );

    // Inbox badge sits inside legion-needs-you (after legion-needs-you opens), never above the 2-col grid
    const needsYouIdx = pendingHtml.indexOf('data-testid="legion-needs-you"');
    const tasksIdx = pendingHtml.indexOf('data-testid="legion-task-views"');
    const inboxIdx = pendingHtml.indexOf('data-testid="legion-inbox-badge"');
    const needsYouCloseIdx = pendingHtml.indexOf("</section>", needsYouIdx);
    assert.ok(needsYouIdx > -1 && tasksIdx > -1 && inboxIdx > -1 && needsYouCloseIdx > needsYouIdx);
    assert.ok(tasksIdx < needsYouIdx);
    assert.ok(
      needsYouIdx < inboxIdx && inboxIdx < needsYouCloseIdx,
      "inbox badge stays inside Needs-you instead of pushing the 2-col row down"
    );
  });

  it("renders ApprovalCard with command, reason, single meta line, nowrap buttons, and Deny-and-lay-to-rest in a menu", () => {
    const now = 1_700_000_000_000;
    const html = render(
      <LegionApprovalCard
        approval={{
          approvalId: "ap-compact",
          command: "npm run lint -- --fix",
          cwd: "/workspace/packages/core/src",
          riskClass: "workspace-write",
          reason: "Format files before verification",
          skeletonId: "skel-1",
          expiresAt: now + 297_000,
          status: "pending",
        }}
        referenceTimeMs={now}
      />
    );

    assert.ok(html.includes("npm run lint -- --fix"));
    assert.ok(html.includes("Format files before verification"));
    assert.ok(html.includes('data-testid="approval-meta-line"'));
    assert.ok(html.includes('data-testid="approval-more-menu"'));
    assert.ok(html.includes("whitespace-nowrap"));
    assert.ok(html.includes("Approve once"));
    assert.ok(html.includes("Approve pattern"));
    assert.ok(html.includes("Deny and lay to rest"));
    assert.ok(!html.includes("Working Directory:"));
  });

  it("keeps AskCard submit button non-wrapping", () => {
    const html = render(
      <LegionAskCard ask={{ askId: "ask-nowrap", question: "Continue?" }} />
    );
    assert.match(html, /type="submit"[^>]*whitespace-nowrap shrink-0/);
  });
});

describe("WP-UXD-B E11 & F02: tooltip pin hint, no orphan helper band, height-locked done banner", () => {
  it("removes 'Following live run stream' and 'Synchronized replay stage' and moves pin hint into CryptMap header tooltip", () => {
    const liveHtml = render(
      <ReplayStage
        events={REPLAY_STAGE_MULTI_TASK_EVENTS}
        live
        reducedMotion
      />
    );
    assert.ok(!liveHtml.includes("Following live run stream"));
    assert.ok(!liveHtml.includes("Synchronized replay stage"));

    const cryptIdx = liveHtml.indexOf('data-testid="crypt-map"');
    const hintIdx = liveHtml.indexOf('data-testid="replay-stage-pin-hint"');
    assert.ok(cryptIdx > -1 && hintIdx > cryptIdx, "pin hint tooltip lives inside CryptMap header");
    assert.ok(
      liveHtml.includes('title="Click a resident, plot, node, or roster row to pin focus"')
    );
  });

  it("places both Step 4 guidance and legion-done-banner in a height-locked min-h-[76px] slot", () => {
    const runningHtml = render(
      <LegionDashboard runId="run-r" initialEvents={makeTasksEvents(1)} />
    );
    const doneHtml = render(
      <LegionDashboard
        runId="run-d"
        initialEvents={[
          ...makeTasksEvents(1),
          { seq: 10, ts: 10_000, kind: "run.done", actor: "necromancer", data: { outcome: "resurrected" } },
        ]}
      />
    );

    assert.match(runningHtml, /data-testid="legion-guidance-slot"[^>]*min-h-\[76px\]/);
    assert.match(doneHtml, /data-testid="legion-guidance-slot"[^>]*min-h-\[76px\]/);
    assert.match(doneHtml, /data-testid="legion-done-banner"[^>]*min-h-\[76px\]/);
  });
});

describe("WP-UXD-B E10: NecromancerChannel scroll fade mask & N-new pill", () => {
  it("computes scroll fade and near-bottom state accurately", () => {
    assert.deepEqual(
      computeChannelScrollState({ scrollHeight: 800, scrollTop: 100, clientHeight: 384 }),
      { canScrollDown: true, isNearBottom: false }
    );
    assert.deepEqual(
      computeChannelScrollState({ scrollHeight: 800, scrollTop: 410, clientHeight: 384 }),
      { canScrollDown: false, isNearBottom: true }
    );
  });

  it("shows bottom fade mask when scrolled up and surfaces an N-new pill when new entries arrive", async () => {
    // Minimal fake DOM to test mounted scroll + N-new pill behavior in React 19
    type Listener = (ev: { type: string }) => void;
    class MiniEl {
      nodeType = 1;
      tagName: string;
      localName: string;
      nodeName: string;
      namespaceURI = "http://www.w3.org/1999/xhtml";
      style: Record<string, string> = {};
      attributes = new Map<string, string>();
      listeners = new Map<string, Set<Listener>>();
      childNodes: MiniEl[] = [];
      parentNode: MiniEl | null = null;
      scrollTop = 0;
      scrollHeight = 900;
      clientHeight = 360;
      tabIndex = 0;
      disabled = false;
      constructor(tag: string) {
        this.localName = tag.toLowerCase();
        this.tagName = tag.toUpperCase();
        this.nodeName = this.tagName;
      }
      get ownerDocument() {
        return fakeDoc;
      }
      setAttribute(k: string, v: string) {
        this.attributes.set(k, String(v));
      }
      getAttribute(k: string) {
        return this.attributes.get(k) ?? null;
      }
      removeAttribute(k: string) {
        this.attributes.delete(k);
      }
      set className(v: string) {
        this.setAttribute("class", v);
      }
      get className() {
        return this.attributes.get("class") ?? "";
      }
      appendChild(c: MiniEl) {
        c.parentNode = this;
        this.childNodes.push(c);
        return c;
      }
      insertBefore(c: MiniEl, ref: MiniEl | null) {
        c.parentNode = this;
        if (!ref) {
          this.childNodes.push(c);
          return c;
        }
        const i = this.childNodes.indexOf(ref);
        if (i === -1) this.childNodes.push(c);
        else this.childNodes.splice(i, 0, c);
        return c;
      }
      removeChild(c: MiniEl) {
        const i = this.childNodes.indexOf(c);
        if (i !== -1) this.childNodes.splice(i, 1);
        c.parentNode = null;
        return c;
      }
      addEventListener(type: string, fn: Listener) {
        let s = this.listeners.get(type);
        if (!s) {
          s = new Set();
          this.listeners.set(type, s);
        }
        s.add(fn);
      }
      removeEventListener(type: string, fn: Listener) {
        this.listeners.get(type)?.delete(fn);
      }
      dispatch(type: string) {
        let cur: MiniEl | null = this;
        const ev = {
          type,
          target: this,
          currentTarget: this as MiniEl,
          defaultPrevented: false,
          propagationStopped: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {
            this.propagationStopped = true;
          },
        };
        while (cur) {
          ev.currentTarget = cur;
          for (const fn of [...(cur.listeners.get(type) ?? [])]) fn(ev);
          if (ev.propagationStopped) break;
          cur = cur.parentNode;
        }
      }
      find(pred: (el: MiniEl) => boolean): MiniEl | null {
        if (pred(this)) return this;
        for (const c of this.childNodes) {
          if (c.nodeType === 1) {
            const hit = c.find(pred);
            if (hit) return hit;
          }
        }
        return null;
      }
      get textContent(): string {
        return this.childNodes.map((c) => c.textContent ?? "").join("");
      }
      set textContent(v: string) {
        this.childNodes = [];
        if (v) {
          const t = { nodeType: 3, data: v, textContent: v, nodeValue: v, parentNode: this } as unknown as MiniEl;
          this.childNodes.push(t);
        }
      }
    }

    const fakeWin = { HTMLIFrameElement: class {} };
    const docListeners = new Map<string, Set<Listener>>();
    const fakeDoc = {
      defaultView: fakeWin,
      createElement: (tag: string) => new MiniEl(tag),
      createElementNS: (_ns: string, tag: string) => new MiniEl(tag),
      createTextNode: (text: string) =>
        ({ nodeType: 3, data: text, textContent: text, nodeValue: text, parentNode: null }) as unknown as MiniEl,
      addEventListener: (type: string, fn: Listener) => {
        let s = docListeners.get(type);
        if (!s) {
          s = new Set();
          docListeners.set(type, s);
        }
        s.add(fn);
      },
      removeEventListener: (type: string, fn: Listener) => {
        docListeners.get(type)?.delete(fn);
      },
      activeElement: null,
    };

    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevHtmlEl = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
    const prevActDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT"
    );

    Object.defineProperty(globalThis, "document", { configurable: true, value: fakeDoc });
    Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWin });
    Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: MiniEl });
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

    const container = new MiniEl("div");
    (fakeDoc as Record<string, unknown>).body = container;
    const root = createRoot(container as unknown as HTMLElement);

    const baseEntries: ChannelEntry[] = [
      { id: "e1", seq: 1, ts: 1000, kind: "message.sent", type: "message", text: "One" },
      { id: "e2", seq: 2, ts: 2000, kind: "message.sent", type: "message", text: "Two" },
    ];

    try {
      await React.act(async () => {
        root.render(<LegionNecromancerChannel entries={baseEntries} />);
      });

      const listEl = container.find((el) => el.getAttribute("role") === "region")!;
      assert.ok(listEl, "channel list region renders");
      // On initial mount, auto-scrolled to bottom
      assert.equal(listEl.scrollTop, 900);

      // User scrolls up away from the bottom
      listEl.scrollTop = 100;
      await React.act(async () => {
        listEl.dispatch("scroll");
      });
      assert.ok(
        container.find((el) => el.getAttribute("data-testid") === "channel-scroll-fade"),
        "bottom fade mask appears when content overflows below viewport"
      );

      // New entry arrives while user is scrolled up -> N new pill appears and scrollTop stays at 100
      await React.act(async () => {
        root.render(
          <LegionNecromancerChannel
            entries={[
              ...baseEntries,
              { id: "e3", seq: 3, ts: 3000, kind: "ask.raised", type: "ask", text: "Three" },
            ]}
          />
        );
      });
      assert.equal(listEl.scrollTop, 100, "does not hijack user scroll position while reading history");
      const newPill = container.find(
        (el) => el.getAttribute("data-testid") === "channel-new-pill"
      );
      assert.ok(newPill, "N new pill renders");
      assert.ok(newPill.textContent.includes("1 new"));

      // Clicking the N new pill jumps to bottom and clears the pill
      await React.act(async () => {
        newPill.dispatch("click");
      });
      assert.equal(listEl.scrollTop, 900);
      assert.equal(
        container.find((el) => el.getAttribute("data-testid") === "channel-new-pill"),
        null
      );
    } finally {
      await React.act(async () => {
        root.unmount();
      });
      const restorations: Array<[string, PropertyDescriptor | undefined]> = [
        ["document", prevDoc],
        ["window", prevWin],
        ["HTMLElement", prevHtmlEl],
        ["IS_REACT_ACT_ENVIRONMENT", prevActDesc],
      ];
      for (const [key, desc] of restorations) {
        if (desc) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          delete (globalThis as Record<string, unknown>)[key];
        }
      }
    }
  });
});

describe("WP-PR86-FIX1: TaskGraph layout fit & pact.revised planner retirement", () => {
  it("fits 4-col DAG at 1000px and 3-col DAG at 700px inside container content width", () => {
    const fourColTasks: TaskNode[] = [
      { taskId: "T1", state: "merged", dependencies: [] },
      { taskId: "T2", state: "merged", dependencies: ["T1"] },
      { taskId: "T3", state: "running", dependencies: ["T2"] },
      { taskId: "T4", state: "pending", dependencies: ["T3"] },
    ];
    const threeColTasks: TaskNode[] = fourColTasks.slice(0, 3);

    const fourLayout = computeTaskGraphLayout(fourColTasks, 1000);
    const threeLayout = computeTaskGraphLayout(threeColTasks, 700);
    assert.ok(
      fourLayout.width <= 960,
      `expected 4-col layout width <= 960 at containerWidth=1000, got ${fourLayout.width}`
    );
    assert.ok(
      threeLayout.width <= 660,
      `expected 3-col layout width <= 660 at containerWidth=700, got ${threeLayout.width}`
    );
  });

  it("finishes the active Planner skeleton when pact.revised is emitted by planner", () => {
    const events: RunEvent[] = [
      { seq: 1, ts: 1000, kind: "run.phase", actor: "necromancer", data: { phase: "plan" } },
      {
        seq: 2,
        ts: 2000,
        kind: "skeleton.raised",
        actor: "necromancer",
        skeletonId: "skel-planner-2",
        data: { role: "planner", taskIds: [] },
      },
      {
        seq: 3,
        ts: 5000,
        kind: "pact.revised",
        actor: "planner",
        data: { pactVersion: 2, tasks: [{ id: "T1", title: "Retry fix" }] },
      },
    ];
    const view = buildRunView(events);
    const planner = view.skeletons.find((s) => s.skeletonId === "skel-planner-2");
    assert.ok(planner, "planner skeleton exists");
    assert.equal(planner!.state, "done");
    assert.equal(planner!.endedAt, 5000);
  });
});
