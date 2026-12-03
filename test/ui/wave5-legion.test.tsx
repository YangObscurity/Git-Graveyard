/**
 * Wave 5: Legion attention, SSE reconnect, Necromancer/Skeleton recovery,
 * Skeleton card controls, run-end states, and the synchronized Task graph/table
 * (Tasks 24.1-24.3).
 *
 * Every state is rendered with renderToStaticMarkup (no DOM, no network) or
 * asserted through the exported pure model helpers.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { LegionDashboard } from "@/components/LegionDashboard";
import { LegionRunHeader } from "@/components/LegionRunHeader";
import {
  LegionSkeletonCard,
  SkeletonInterruptConfirm,
  type SkeletonData,
} from "@/components/LegionSkeletonCard";
import { LayToRestModal } from "@/components/LayToRestModal";
import { TaskGraph, type TaskNode } from "@/components/TaskGraph";
import { TaskTable } from "@/components/TaskTable";
import { eventStreamUrl } from "@/lib/ui/api";
import {
  applyRunEvents,
  buildRunView,
  lastEventIdParam,
  needsUserCount,
  reconnectBannerText,
  recoveryOutcomeLabel,
  type RunEvent,
} from "@/lib/ui/run-model";

function createMinimalDomEnv() {
  type Listener = (ev: FakeEvent) => void;
  interface FakeEvent {
    type: string;
    key?: string;
    shiftKey: boolean;
    repeat: boolean;
    target: unknown;
    currentTarget: unknown;
    defaultPrevented: boolean;
    propagationStopped: boolean;
    preventDefault(): void;
    stopPropagation(): void;
  }

  class FakeNode {
    nodeType: number;
    ownerDocument: FakeDocument;
    parentNode: FakeElement | null = null;
    childNodes: FakeNode[] = [];
    constructor(nodeType: number, doc: FakeDocument) {
      this.nodeType = nodeType;
      this.ownerDocument = doc;
    }
  }

  class FakeText extends FakeNode {
    data: string;
    constructor(text: string, doc: FakeDocument) {
      super(3, doc);
      this.data = text;
    }
    get textContent(): string {
      return this.data;
    }
    set textContent(v: string) {
      this.data = String(v);
    }
    set nodeValue(v: string) {
      this.data = String(v);
    }
    get nodeValue(): string {
      return this.data;
    }
  }

  class FakeElement extends FakeNode {
    tagName: string;
    nodeName: string;
    localName: string;
    namespaceURI = "http://www.w3.org/1999/xhtml";
    style: {
      [key: string]: unknown;
      setProperty(name: string, val: string): void;
      removeProperty(name: string): string;
      getPropertyValue(name: string): string;
    } = {
      setProperty(name: string, val: string) {
        this[name] = String(val);
      },
      removeProperty(name: string) {
        const prev = typeof this[name] === "string" ? this[name] : "";
        delete this[name];
        return prev;
      },
      getPropertyValue(name: string) {
        return typeof this[name] === "string" ? this[name] : "";
      },
    };
    attributes = new Map<string, string>();
    listeners = new Map<string, Set<Listener>>();
    disabled = false;
    tabIndex = -1;
    inert = false;
    constructor(tag: string, doc: FakeDocument) {
      super(1, doc);
      this.localName = tag.toLowerCase();
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
    }
    get id(): string {
      return this.attributes.get("id") ?? "";
    }
    set id(v: string) {
      this.setAttribute("id", v);
    }
    get className(): string {
      return this.attributes.get("class") ?? "";
    }
    set className(v: string) {
      this.setAttribute("class", v);
    }
    selected = false;
    defaultSelected = false;
    get options(): FakeElement[] {
      const opts: FakeElement[] = [];
      const walk = (node: FakeElement) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (child.localName === "option") opts.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return opts;
    }
    set textContent(v: string) {
      this.childNodes = v ? [new FakeText(String(v), this.ownerDocument)] : [];
      if (this.childNodes[0]) this.childNodes[0].parentNode = this;
    }
    get textContent(): string {
      return this.childNodes
        .map((c) => ("textContent" in c ? (c as { textContent: string }).textContent : ""))
        .join("");
    }
    appendChild<T extends FakeNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      if (idx < 0) return this.appendChild(child);
      child.parentNode = this;
      this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild<T extends FakeNode>(child: T): T {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    setAttribute(name: string, value: string): void {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === "disabled") this.disabled = true;
      if (name === "tabindex") this.tabIndex = Number(str);
      if (name === "inert") this.inert = true;
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name);
      if (name === "disabled") this.disabled = false;
      if (name === "inert") this.inert = false;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    addEventListener(type: string, fn: Listener): void {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: Listener): void {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev: FakeEvent): boolean {
      let cur: FakeElement | null = this;
      while (cur) {
        ev.currentTarget = cur;
        const set = cur.listeners.get(ev.type);
        if (set) {
          for (const fn of [...set]) fn(ev);
        }
        if (ev.propagationStopped) break;
        cur = cur.parentNode;
      }
      return !ev.defaultPrevented;
    }
    focus(): void {
      this.ownerDocument.activeElement = this;
    }
    get value(): string {
      return this.attributes.get("value") ?? "";
    }
    set value(v: string) {
      this.attributes.set("value", String(v));
    }
    get defaultValue(): string {
      return this.attributes.get("value") ?? "";
    }
    set defaultValue(v: string) {
      if (!this.attributes.has("value")) this.attributes.set("value", String(v));
    }
    getElementById(id: string): FakeElement | null {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) {
          if (child.id === id) return child;
          const found = child.getElementById(id);
          if (found) return found;
        }
      }
      return null;
    }
    querySelectorAll(selector: string): FakeElement[] {
      const results: FakeElement[] = [];
      const walk = (node: FakeElement) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (selector.includes("button")) {
              const tag = child.localName;
              const isControl =
                ((tag === "button" || tag === "input" || tag === "select" || tag === "textarea") &&
                  !child.disabled) ||
                (tag === "a" && child.hasAttribute("href")) ||
                (child.hasAttribute("tabindex") && child.getAttribute("tabindex") !== "-1");
              if (isControl && child.getAttribute("aria-hidden") !== "true") {
                results.push(child);
              }
            }
            walk(child);
          }
        }
      };
      walk(this);
      return results;
    }
    findByTestId(testId: string): FakeElement | null {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) {
          if (child.getAttribute("data-testid") === testId) return child;
          const found = child.findByTestId(testId);
          if (found) return found;
        }
      }
      return null;
    }
    findButtonByText(text: string, opts?: { excludeDisabled?: boolean }): FakeElement | null {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) {
          if (
            child.localName === "button" &&
            child.textContent.trim() === text &&
            (!opts?.excludeDisabled || !child.disabled)
          ) {
            return child;
          }
          const found = child.findButtonByText(text, opts);
          if (found) return found;
        }
      }
      return null;
    }
    findByAttribute(name: string, value: string): FakeElement | null {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) {
          if (child.getAttribute(name) === value) return child;
          const found = child.findByAttribute(name, value);
          if (found) return found;
        }
      }
      return null;
    }
  }

  class FakeDocument {
    nodeType = 9;
    activeElement: FakeElement | null = null;
    body: FakeElement;
    documentElement: FakeElement;
    defaultView: unknown = null;
    oninput = null;
    onchange = null;
    onsubmit = null;
    listeners = new Map<string, Set<Listener>>();
    constructor() {
      this.documentElement = new FakeElement("html", this);
      this.body = new FakeElement("body", this);
      this.documentElement.appendChild(this.body);
      this.activeElement = this.body;
    }
    createElement(tag: string): FakeElement {
      return new FakeElement(tag, this);
    }
    createElementNS(_ns: string, tag: string): FakeElement {
      return new FakeElement(tag, this);
    }
    createTextNode(text: string): FakeText {
      return new FakeText(text, this);
    }
    createComment(_text: string): FakeNode {
      return new FakeNode(8, this);
    }
    addEventListener(type: string, fn: Listener): void {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: Listener): void {
      this.listeners.get(type)?.delete(fn);
    }
    getElementById(id: string): FakeElement | null {
      return this.documentElement.getElementById(id);
    }
    querySelector(_selector: string): FakeElement | null {
      // No modal is open in these harnesses; the Escape guard can look up a
      // dialog without crashing.
      return null;
    }
  }

  const doc = new FakeDocument();
  const winListeners = new Map<string, Set<Listener>>();
  const win = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeElement,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener(type: string, fn: Listener) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: Listener) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: FakeEvent) {
      ev.currentTarget = win;
      for (const fn of [...(winListeners.get(ev.type) ?? [])]) fn(ev);
      return !ev.defaultPrevented;
    },
  };
  doc.defaultView = win;

  function makeEvent(
    type: string,
    target: unknown,
    opts: { key?: string; shiftKey?: boolean; repeat?: boolean } = {}
  ): FakeEvent {
    return {
      type,
      key: opts.key,
      shiftKey: opts.shiftKey ?? false,
      repeat: opts.repeat ?? false,
      target,
      currentTarget: target,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
    };
  }

  return { doc, win, makeEvent, FakeElement };
}

async function withMountedEnv(
  fn: (ctx: {
    doc: ReturnType<typeof createMinimalDomEnv>["doc"];
    win: ReturnType<typeof createMinimalDomEnv>["win"];
    makeEvent: ReturnType<typeof createMinimalDomEnv>["makeEvent"];
    container: ReturnType<ReturnType<typeof createMinimalDomEnv>["doc"]["createElement"]>;
    createRoot: typeof import("react-dom/client").createRoot;
    flushRafs: () => Promise<void>;
  }) => Promise<void>
) {
  const { doc, win, makeEvent, FakeElement } = createMinimalDomEnv();
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const prevHtmlElement = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
  const prevActEnv = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const prevRaf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  const prevCancelRaf = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");

  let nextRafId = 1;
  const rafQueue = new Map<number, () => void>();
  const flushRafs = async () => {
    await React.act(async () => {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb();
    });
  };

  Object.defineProperty(globalThis, "window", { configurable: true, value: win });
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: FakeElement });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    configurable: true,
    value: true,
  });
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value: (cb: () => void) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
  });
  Object.defineProperty(globalThis, "cancelAnimationFrame", {
    configurable: true,
    value: (id: number) => {
      rafQueue.delete(id);
    },
  });

  const { createRoot } = await import("react-dom/client");
  const container = doc.createElement("div");
  doc.body.appendChild(container);

  try {
    await fn({ doc, win, makeEvent, container, createRoot, flushRafs });
  } finally {
    rafQueue.clear();
    const restore = (key: string, desc: PropertyDescriptor | undefined) => {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    };
    restore("window", prevWindow);
    restore("document", prevDocument);
    restore("HTMLElement", prevHtmlElement);
    restore("IS_REACT_ACT_ENVIRONMENT", prevActEnv);
    restore("requestAnimationFrame", prevRaf);
    restore("cancelAnimationFrame", prevCancelRaf);
  }
}

let seq = 0;
function ev(
  kind: string,
  data: Record<string, unknown> = {},
  extra: Partial<RunEvent> = {}
): RunEvent {
  seq += 1;
  return { seq, ts: 1_000_000 + seq * 1000, kind, actor: "test", data, ...extra };
}

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

function baseSkeleton(overrides: Partial<SkeletonData> = {}): SkeletonData {
  return {
    skeletonId: "sk-1",
    role: "soul-stitcher",
    state: "running",
    taskIds: ["T1"],
    attempt: 1,
    currentToolCall: { tool: "sandbox_exec", startedAt: 1_000_000 },
    toolCallsCount: 2,
    logs: [],
    elapsedSeconds: 10,
    credits: null,
    worktree: "wt-1",
    lastEvent: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Task 24.1: Attention, SSE reconnect & recovery
// ---------------------------------------------------------------------------

describe("Task 24.1 attention: inbox badge and You slot when waiting for the user", () => {
  it("counts approvals and open questions as needing the user", () => {
    seq = 0;
    const view = buildRunView([
      ev("run.phase", { phase: "legion" }),
      ev("approval.requested", { approvalId: "ap-1", argv: ["npm", "i"] }, { skeletonId: "sk-1" }),
      ev("ask.raised", { askId: "ask-1", question: "Keep it?" }, { skeletonId: "sk-1" }),
    ]);
    assert.equal(needsUserCount(view), 2);
  });

  it("renders an inbox badge and populates the You slot", () => {
    seq = 0;
    const events = [
      ev("run.phase", { phase: "legion" }),
      ev("approval.requested", { approvalId: "ap-1", argv: ["npm", "i"] }, { skeletonId: "sk-1" }),
      ev("ask.raised", { askId: "ask-1", question: "Keep it?" }, { skeletonId: "sk-1" }),
    ];
    const html = render(<LegionDashboard runId="run-attn" initialEvents={events} />);
    assert.ok(html.includes('data-testid="legion-inbox-badge"'));
    assert.ok(html.includes("Inbox:"));
    assert.ok(html.includes("[You]"));
    assert.ok(/\[!\]\s*2 actions/.test(html));
  });

  it("shows no inbox badge when nothing needs the user", () => {
    seq = 0;
    const html = render(
      <LegionDashboard runId="run-clear" initialEvents={[ev("run.phase", { phase: "legion" })]} />
    );
    assert.ok(!html.includes('data-testid="legion-inbox-badge"'));
    assert.equal(needsUserCount(buildRunView([])), 0);
  });
});

describe("Task 24.1 SSE reconnect: banner text and Last-Event-ID tracking", () => {
  it("formats the reconnect banner with the last applied seq", () => {
    assert.equal(reconnectBannerText(7), "Reconnecting... showing events up to #7");
    assert.equal(reconnectBannerText(0), "Reconnecting... showing events up to #0");
  });

  it("derives the Last-Event-ID resume value from the last seq", () => {
    assert.equal(lastEventIdParam(7), "7");
    assert.equal(lastEventIdParam(0), null);
    assert.ok(eventStreamUrl("run-1", 5).includes("lastEventId=5"));
    assert.ok(!eventStreamUrl("run-1", 0).includes("lastEventId"));
  });

  it("tracks the latest received event sequence on the view", () => {
    seq = 0;
    const view = buildRunView([
      ev("run.phase", { phase: "legion" }),
      ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-1" }),
      ev("skeleton.log", { text: "hello" }, { skeletonId: "sk-1" }),
    ]);
    assert.equal(view.lastSeq, 3);
    assert.equal(lastEventIdParam(view.lastSeq), "3");
  });

  it("the header shows RECONNECTING while the stream is down", () => {
    const html = render(<LegionRunHeader runId="run-1" phase="legion" isReconnecting />);
    assert.ok(html.includes("RECONNECTING"));
  });
});

describe("Task 24.1 recovery: Recovering then resumed or restarted", () => {
  it("marks the run recovering on a worker restart and clears on the next Skeleton activity", () => {
    seq = 0;
    const base = buildRunView([
      ev("run.phase", { phase: "legion" }),
      ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-1" }),
    ]);
    const recovering = applyRunEvents(base, [ev("system.worker_restart", { restarted: true })]);
    assert.equal(recovering.recovering, true);
    const stillRecovering = applyRunEvents(recovering, [
      ev("skeleton.state", { state: "recovering" }, { skeletonId: "sk-1" }),
    ]);
    assert.equal(stillRecovering.recovering, true);
    const done = applyRunEvents(stillRecovering, [
      ev("skeleton.tool_call", { tool: "shell" }, { skeletonId: "sk-1" }),
    ]);
    assert.equal(done.recovering, false);
  });

  it("does not react to recovery event kinds the backend never emits", () => {
    seq = 0;
    const recovering = buildRunView([
      ev("run.phase", { phase: "legion" }),
      ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-1" }),
      ev("system.worker_restart", { restarted: true }),
      ev("system.recovery_complete", {}),
    ]);
    assert.equal(recovering.recovering, true);
  });

  it("derives a resumed outcome when a recovering Skeleton becomes active again", () => {
    seq = 0;
    const view = applyRunEvents(
      buildRunView([
        ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-1" }),
        ev("skeleton.state", { state: "recovering", reason: "crash" }, { skeletonId: "sk-1" }),
      ]),
      [ev("skeleton.state", { state: "running" }, { skeletonId: "sk-1" })]
    );
    assert.equal(view.skeletons[0].recoveryOutcome, "resumed");
    assert.equal(view.skeletons[0].state, "running");
    assert.equal(recoveryOutcomeLabel("resumed"), "Resumed the same session");
  });

  it("does not claim recovery when a recovering Skeleton fails", () => {
    seq = 0;
    const view = buildRunView([
      ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-1" }),
      ev("skeleton.state", { state: "recovering" }, { skeletonId: "sk-1" }),
      ev("skeleton.state", { state: "failed", terminal: true }, { skeletonId: "sk-1" }),
    ]);
    assert.equal(view.skeletons[0].recoveryOutcome ?? null, null);
  });

  it("derives a restarted outcome when a fresh session is raised for a recovering Skeleton", () => {
    seq = 0;
    const view = applyRunEvents(
      buildRunView([
        ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-1" }),
        ev("skeleton.state", { state: "recovering" }, { skeletonId: "sk-1" }),
      ]),
      [ev("skeleton.raised", { role: "bonesetter" }, { skeletonId: "sk-1" })]
    );
    assert.equal(view.skeletons[0].recoveryOutcome, "restarted");
    assert.equal(recoveryOutcomeLabel("restarted"), "Restarted from its last commit");
    assert.equal(recoveryOutcomeLabel(null), null);
  });

  it("shows Recovering on an affected card, then the recovery outcome", () => {
    const recoveringCard = render(
      <LegionSkeletonCard skeleton={baseSkeleton({ state: "running" })} recovering />
    );
    assert.ok(recoveringCard.includes("Recovering"));

    const resumedCard = render(
      <LegionSkeletonCard skeleton={baseSkeleton({ recoveryOutcome: "resumed" })} />
    );
    assert.ok(resumedCard.includes("Resumed the same session"));

    const restartedCard = render(
      <LegionSkeletonCard skeleton={baseSkeleton({ recoveryOutcome: "restarted" })} />
    );
    assert.ok(restartedCard.includes("Restarted from its last commit"));
  });
});

// ---------------------------------------------------------------------------
// Task 24.2: Skeleton card controls, silent timer & run-end states
// ---------------------------------------------------------------------------

describe("Task 24.2 builder vs warden card actions", () => {
  it("a builder card exposes Send instruction, Interrupt, Re-raise and Lay to rest", () => {
    const html = render(<LegionSkeletonCard skeleton={baseSkeleton({ role: "bonesetter" })} />);
    assert.ok(html.includes("Send instruction"));
    assert.ok(html.includes("Interrupt"));
    assert.ok(html.includes("Re-raise"));
    assert.ok(html.includes("Lay to rest"));
    assert.ok(!html.includes("Add review focus"));
  });

  it("a warden card exposes Add review focus instead of Send instruction", () => {
    const html = render(
      <LegionSkeletonCard skeleton={baseSkeleton({ role: "warden", state: "auditing" })} />
    );
    assert.ok(html.includes("Add review focus"));
    assert.ok(!html.includes("Send instruction"));
  });
});

describe("Task 24.2 disabled actions expose an accessible reason", () => {
  it("a disabled Send instruction button carries a title explaining why", () => {
    const html = render(
      <LegionSkeletonCard skeleton={baseSkeleton({ state: "completed" })} runDone />
    );
    // The button is disabled and its title states the reason.
    assert.ok(/disabled=""[^>]*title="Run has concluded"/.test(html));
    assert.ok(html.includes("Run has concluded"));
  });

  it("a disabled Interrupt button explains there is no active tool call", () => {
    const html = render(
      <LegionSkeletonCard skeleton={baseSkeleton({ currentToolCall: null })} />
    );
    assert.ok(html.includes("No active tool call to interrupt"));
  });
});

describe("Task 24.2 interrupt warning and lay-to-rest modal", () => {
  it("the interrupt confirmation warns the running output will be lost", () => {
    const html = render(
      <SkeletonInterruptConfirm skeletonId="sk-1" onConfirm={() => {}} onCancel={() => {}} />
    );
    assert.ok(html.includes("Interrupt now"));
    assert.ok(/output so far will be lost/.test(html));
  });

  it("the lay-to-rest modal offers keep, discard and cancel", () => {
    const html = render(
      <LayToRestModal
        skeletonId="sk-1"
        role="bonesetter"
        onKeep={() => {}}
        onDiscard={() => {}}
        onCancel={() => {}}
      />
    );
    assert.ok(html.includes('data-testid="lay-to-rest-modal"'));
    assert.ok(html.includes("Keep its commits"));
    assert.ok(html.includes("Discard its work"));
    assert.ok(html.includes("Cancel"));
  });
});

describe("Task 24.2 silent timer", () => {
  it("shows a neutral idle badge below the stall threshold, not an amber warning", () => {
    const html = render(
      <LegionSkeletonCard skeleton={baseSkeleton({ silentSeconds: 125, isSilent: true })} />
    );
    assert.ok(html.includes("idle 2m"));
    assert.ok(!html.includes("Silent for 02:05"));
    assert.ok(!html.includes('data-ui-state="silent"'));
  });

  it("shows the amber Silence warning only after the real stall threshold", () => {
    const html = render(
      <LegionSkeletonCard skeleton={baseSkeleton({ silentSeconds: 660, isSilent: true })} />
    );
    assert.ok(html.includes("Silent for 11:00"));
    assert.ok(html.includes('data-ui-state="silent"'));
    assert.ok(html.includes('data-ui-variant="amber"'));
  });

  it("does not show the silent or idle badge before the threshold", () => {
    const html = render(
      <LegionSkeletonCard skeleton={baseSkeleton({ silentSeconds: 30, isSilent: false })} />
    );
    assert.ok(!html.includes("Silent for"));
    assert.ok(!html.includes("idle "));
  });

  it("never shows the silence warning on a finished skeleton", () => {
    const html = render(
      <LegionSkeletonCard
        skeleton={baseSkeleton({
          state: "completed",
          silentSeconds: 10_000,
          isSilent: true,
        })}
        runDone
      />
    );
    assert.ok(!html.includes("Silent for"));
    assert.ok(!html.includes("idle "));
  });
});

describe("Task 24.2 run-level error and partial state", () => {
  it("shows a plain-English error summary with evidence links", () => {
    seq = 0;
    const events = [
      ev("run.phase", { phase: "legion" }),
      ev("run.done", { outcome: "error", reason: "Fatal quarantine" }),
    ];
    const html = render(<LegionDashboard runId="run-err" initialEvents={events} />);
    assert.ok(html.includes("Run-level error occurred:"));
    assert.ok(html.includes("Fatal quarantine"));
    assert.ok(html.includes("View kept event evidence log"));
    assert.ok(html.includes("View kept artifacts and commit state"));
  });

  it("shows the explicit partial run state", () => {
    seq = 0;
    const events = [
      ev("run.phase", { phase: "legion" }),
      ev("task.merged", { taskId: "T1" }, { taskId: "T1" }),
      ev("run.done", { outcome: "partial" }),
    ];
    const html = render(<LegionDashboard runId="run-partial" initialEvents={events} />);
    assert.ok(html.includes("Run status: partial"));
    assert.ok(/Some tasks merged successfully/.test(html));
  });
});

// ---------------------------------------------------------------------------
// Task 24.3: Synchronized Task graph & accessible Task table
// ---------------------------------------------------------------------------

const SAMPLE_TASKS: TaskNode[] = [
  { taskId: "T1", state: "merged", attempt: 1, verdict: "approve", dependencies: [] },
  { taskId: "T2", state: "in_review", attempt: 2, verdict: null, dependencies: ["T1"] },
  { taskId: "T3", state: "failed", attempt: 1, verdict: "reject", dependencies: ["T1"] },
];

describe("Task 24.3 TaskGraph renders nodes, edges, attempts and verdicts", () => {
  it("draws a node per task and an edge per dependency", () => {
    const html = render(<TaskGraph tasks={SAMPLE_TASKS} />);
    assert.ok(html.includes('data-testid="task-graph"'));
    assert.ok(html.includes('data-testid="task-graph-node-T1"'));
    assert.ok(html.includes('data-testid="task-graph-node-T2"'));
    assert.ok(html.includes('data-testid="task-graph-node-T3"'));
    assert.ok(html.includes('data-testid="task-graph-edge-T1-T2"'));
    assert.ok(html.includes('data-testid="task-graph-edge-T1-T3"'));
    assert.ok(html.includes("Warden: approve"));
    assert.ok(html.includes("attempt 2"));
  });

  it("marks the selected node with aria-pressed", () => {
    const html = render(<TaskGraph tasks={SAMPLE_TASKS} selectedTaskId="T2" />);
    assert.ok(/data-testid="task-graph-node-T2"[^>]*aria-pressed="true"/.test(html));
    assert.ok(/data-testid="task-graph-node-T1"[^>]*aria-pressed="false"/.test(html));
  });
});

describe("Task 24.3 TaskTable carries identical data and is keyboard navigable", () => {
  it("renders a row per task with state, attempt, dependencies and verdict", () => {
    const html = render(<TaskTable tasks={SAMPLE_TASKS} />);
    assert.ok(html.includes('data-testid="task-table"'));
    assert.ok(html.includes('data-testid="task-table-row-T1"'));
    assert.ok(html.includes('data-testid="task-table-select-T2"'));
    assert.ok(html.includes("approve"));
    assert.ok(html.includes("reject"));
    // T2 depends on T1.
    assert.ok(/T2[\s\S]*T1/.test(html));
  });

  it("marks the selected row and its select button", () => {
    const html = render(<TaskTable tasks={SAMPLE_TASKS} selectedTaskId="T2" />);
    assert.ok(/data-testid="task-table-row-T2"[^>]*aria-selected="true"/.test(html));
    assert.ok(/data-testid="task-table-select-T2"[^>]*aria-pressed="true"/.test(html));
  });

  it("graph and table expose the same tasks, attempts and verdicts", () => {
    const graph = render(<TaskGraph tasks={SAMPLE_TASKS} selectedTaskId="T3" />);
    const table = render(<TaskTable tasks={SAMPLE_TASKS} selectedTaskId="T3" />);
    for (const t of SAMPLE_TASKS) {
      assert.ok(graph.includes(t.taskId), `graph missing ${t.taskId}`);
      assert.ok(table.includes(t.taskId), `table missing ${t.taskId}`);
      const verdict = t.verdict || "pending";
      assert.ok(graph.includes(verdict), `graph missing verdict ${verdict}`);
      assert.ok(table.includes(verdict), `table missing verdict ${verdict}`);
    }
    // The same selection is reflected in both views.
    assert.ok(/aria-pressed="true"/.test(graph));
    assert.ok(/aria-selected="true"/.test(table));
  });
});

describe("Task 24.3 dashboard toggle preserves the selected task across views", () => {
  it("renders an accessible graph/table switch and defaults to the graph", () => {
    seq = 0;
    const events = [
      ev("run.phase", { phase: "legion" }),
      ev("task.state", { taskId: "T1", state: "merged", verdict: "approve" }),
      ev(
        "task.state",
        { taskId: "T2", state: "in_review", attempt: 2, dependencies: ["T1"] },
        { taskId: "T2", attempt: 2 }
      ),
    ];
    const html = render(<LegionDashboard runId="run-tasks" initialEvents={events} />);
    assert.ok(html.includes('data-testid="legion-task-views"'));
    assert.ok(html.includes('data-testid="task-view-graph"'));
    assert.ok(html.includes('data-testid="task-view-table"'));
    // Graph is the default view.
    assert.ok(/data-testid="task-view-graph"[^>]*aria-pressed="true"/.test(html));
    assert.ok(html.includes('data-testid="task-graph"'));
    // The task data reached the view model with its dependency and verdict.
    assert.ok(html.includes("T1"));
    assert.ok(html.includes("approve"));
  });


// ---------------------------------------------------------------------------
// WP-UI-POLISH-B: live collapsible header timeline + interactive workspace moved
// directly below CryptMap & ChannelGraph (Issues #6 and #8).
// ---------------------------------------------------------------------------

describe("LegionDashboard layout: interactive workspace lifted below the maps (Issue #8)", () => {
  it("renders the workspace inside the stage, after CryptMap/ChannelGraph and before the Roster", () => {
    seq = 0;
    const events = [
      ev("run.phase", { phase: "legion" }),
      ev("task.state", { taskId: "T1", state: "running", dependencies: [] }),
      ev("skeleton.raised", { role: "bonesetter", taskIds: ["T1"] }, { skeletonId: "sk-1" }),
      ev(
        "approval.requested",
        { approvalId: "ap-1", argv: ["npm", "test"] },
        { skeletonId: "sk-1" }
      ),
    ];
    const html = render(<LegionDashboard runId="run-layout" initialEvents={events} />);

    const stageIdx = html.indexOf('data-testid="legion-stage"');
    const cryptIdx = html.indexOf('data-testid="crypt-map"');
    const channelIdx = html.indexOf('data-testid="channel-graph"');
    const controlsIdx = html.indexOf('data-ui-element="legion-controls"');
    const needsYouIdx = html.indexOf('data-testid="legion-needs-you"');
    const tasksIdx = html.indexOf('data-testid="legion-task-views"');
    const rosterIdx = html.indexOf('data-testid="roster-panel"');

    for (const [name, idx] of [
      ["legion-stage", stageIdx],
      ["crypt-map", cryptIdx],
      ["channel-graph", channelIdx],
      ["legion-controls", controlsIdx],
      ["legion-needs-you", needsYouIdx],
      ["legion-task-views", tasksIdx],
      ["roster-panel", rosterIdx],
    ] as const) {
      assert.ok(idx > -1, `${name} must render`);
    }

    assert.ok(stageIdx < cryptIdx, "the maps stay inside the stage");
    assert.ok(cryptIdx < channelIdx, "CryptMap precedes ChannelGraph");
    assert.ok(channelIdx < controlsIdx, "Command Controls sit immediately below the maps");
    assert.ok(channelIdx < needsYouIdx, "Needs you sits immediately below the maps");
    assert.ok(controlsIdx < rosterIdx, "Command Controls render ahead of the Roster");
    assert.ok(needsYouIdx < rosterIdx, "Needs you renders ahead of the Roster");
    assert.ok(tasksIdx < rosterIdx, "Tasks render ahead of the Roster");

    // Static / replay mode is NOT live, so the inline Timeline deck still renders.
    assert.ok(html.includes('data-testid="replay-timeline"'));
  });
});

describe("LegionDashboard live: header timeline toggle & no duplicate inline Timeline (Issue #6)", () => {
  const liveEvents: RunEvent[] = [
    { seq: 1, ts: 1_000, kind: "run.phase", actor: "test", data: { phase: "legion" } },
    {
      seq: 2,
      ts: 2_000,
      kind: "task.state",
      actor: "test",
      data: { taskId: "T1", state: "running", dependencies: [] },
    },
    {
      seq: 3,
      ts: 3_000,
      kind: "skeleton.raised",
      actor: "test",
      skeletonId: "sk-1",
      data: { role: "bonesetter", taskIds: ["T1"] },
    },
    {
      seq: 4,
      ts: 4_000,
      kind: "approval.requested",
      actor: "test",
      skeletonId: "sk-1",
      data: { approvalId: "ap-1", argv: ["npm", "test"] },
    },
  ];

  it("renders the live stage with a collapsed header timeline toggle and no inline bottom Timeline", async () => {
    const prevFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    const prevEventSource = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async () => ({ ok: true, status: 200, json: async () => liveEvents }),
    });
    // Keep the stream deterministic: no EventSource => the dashboard renders from
    // the stored log only, exactly as a reconnected client would.
    Object.defineProperty(globalThis, "EventSource", {
      configurable: true,
      value: undefined,
    });

    try {
      await withMountedEnv(async ({ container, createRoot }) => {
        const root = createRoot(container as unknown as HTMLElement);
        try {
          await React.act(async () => {
            root.render(<LegionDashboard runId="run-live-w5" />);
          });
          // Flush the stored-events fetch so the run view turns live.
          await React.act(async () => {
            await Promise.resolve();
          });
          await React.act(async () => {
            await Promise.resolve();
          });
          await React.act(async () => {
            await Promise.resolve();
          });

          assert.ok(
            container.findByAttribute("data-testid", "legion-stage"),
            "the live stage renders once events stream in"
          );

          const toggle = container.findByAttribute(
            "data-testid",
            "legion-header-timeline-toggle"
          );
          assert.ok(toggle, "the header timeline toggle renders for a live run");
          assert.equal(
            toggle!.getAttribute("aria-expanded"),
            "false",
            "the live timeline starts collapsed"
          );

          assert.equal(
            container.findByAttribute("data-testid", "replay-timeline"),
            null,
            "the live stage omits the redundant inline bottom Timeline"
          );
        } finally {
          // Unmount so the dashboard's 1s interval is cleared and the test
          // process can exit cleanly.
          await React.act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      if (prevFetch) Object.defineProperty(globalThis, "fetch", prevFetch);
      else Reflect.deleteProperty(globalThis, "fetch");
      if (prevEventSource)
        Object.defineProperty(globalThis, "EventSource", prevEventSource);
      else Reflect.deleteProperty(globalThis, "EventSource");
    }
  });
});

});