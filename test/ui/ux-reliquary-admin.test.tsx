/**
 * UX Reliquary, History, Built with Kiro, and Admin interaction coverage.
 *
 * Combines SSR markup contracts (locked markup, ARIA attributes, motion
 * primitive wiring, fail-closed Admin boundaries, redline checks), pure helper
 * tests, and mounted React 19 `createRoot` + `React.act` behavioral tests
 * covering modal focus traps, Escape/backdrop `.is-closing` dismissal,
 * focus restore, Redact collapse restore, Show/Hide toggle, live-region
 * announcements, and copy timer repeat-reset.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

import { ReliquaryView } from "@/components/ReliquaryView";
import {
  ReliquaryBeforeAfterTable,
  OUTPUT_MODAL_FOCUSABLE_SELECTOR,
  OUTPUT_COPY_RESET_MS,
  MODAL_CLOSE_ANIMATION_MS,
  getOutputModalFocusableElements,
  outputModalBackdropCloses,
  outputModalClosesOnEscape,
  outputModalNextFocusIndex,
  copyOutputValue,
} from "@/components/ReliquaryBeforeAfterTable";
import { ReliquaryDiffViewer } from "@/components/ReliquaryDiffViewer";
import { ReliquaryArtifactDownloads } from "@/components/ReliquaryArtifactDownloads";
import { ReliquaryTaskLedger } from "@/components/ReliquaryTaskLedger";
import { OpenInKiroHandoff } from "@/components/OpenInKiroHandoff";
import { HistoryList } from "@/components/HistoryList";
import { BuiltWithKiroView } from "@/components/BuiltWithKiroView";
import { BuiltWithKiroEvidence } from "@/components/BuiltWithKiroEvidence";
import { AdminDashboard } from "@/components/AdminDashboard";
import {
  KillSwitchModal,
  KILL_SWITCH_CLOSE_MS,
  KILL_SWITCH_FOCUSABLE_SELECTOR,
  getKillSwitchFocusableElements,
  killSwitchAffectedSummary,
  killSwitchBackdropCloses,
  computeKillSwitchPhraseProgress,
  killSwitchPhraseLiveAnnouncement,
} from "@/components/KillSwitchModal";
import {
  AriaAnnouncer,
  AriaAnnouncerProvider,
  announcePolite,
  subscribeAnnouncements,
} from "@/components/a11y/AriaAnnouncer";
import type { EvidenceBundle } from "@/lib/evidence/evidence-service";

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.."
);

function readComponent(name: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, "components", `${name}.tsx`), "utf8");
}

const MOTION_CSS = fs.readFileSync(
  path.join(REPO_ROOT, "styles/motion.css"),
  "utf8"
);

// ---------------------------------------------------------------------------
// Minimal React 19 Node DOM test harness (restores globals in try/finally)
// ---------------------------------------------------------------------------

interface FakeEvent {
  type: string;
  key?: string;
  shiftKey?: boolean;
  target: unknown;
  currentTarget: unknown;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

function createMinimalDomEnv() {
  type Listener = (ev: FakeEvent) => void;

  class FakeNode {
    nodeType: number;
    parentNode: FakeElement | null = null;
    childNodes: FakeNode[] = [];
    ownerDocument: FakeDocument;
    constructor(nodeType: number, ownerDocument: FakeDocument) {
      this.nodeType = nodeType;
      this.ownerDocument = ownerDocument;
    }
    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null;
    }
    get lastChild(): FakeNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
    }
    get previousSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] ?? null : null;
    }
  }

  class FakeText extends FakeNode {
    nodeValue: string;
    constructor(text: string, doc: FakeDocument) {
      super(3, doc);
      this.nodeValue = text;
    }
    set data(val: string) {
      this.nodeValue = String(val);
    }
    get data(): string {
      return this.nodeValue;
    }
    get textContent(): string {
      return this.nodeValue;
    }
    set textContent(val: string) {
      this.nodeValue = String(val);
    }
  }

  class FakeElement extends FakeNode {
    tagName: string;
    localName: string;
    style: Record<string, string> = {};
    attributes = new Map<string, string>();
    listeners = new Map<string, Set<Listener>>();
    disabled = false;
    tabIndex = 0;

    constructor(tag: string, doc: FakeDocument) {
      super(1, doc);
      this.localName = tag.toLowerCase();
      this.tagName = tag.toUpperCase();
    }

    get id(): string {
      return this.attributes.get("id") ?? "";
    }
    set id(val: string) {
      this.setAttribute("id", val);
    }
    get type(): string {
      return this.attributes.get("type") ?? (this.localName === "button" ? "submit" : "text");
    }
    set type(val: string) {
      this.setAttribute("type", String(val));
    }
    get nodeName(): string {
      return this.tagName;
    }
    get className(): string {
      return this.attributes.get("class") ?? "";
    }
    set className(val: string) {
      this.setAttribute("class", val);
    }
    set textContent(val: string) {
      this.childNodes = val ? [new FakeText(String(val), this.ownerDocument)] : [];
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
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name);
      if (name === "disabled") this.disabled = false;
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
    attachEvent(_type: string, _fn: Listener): void {}
    detachEvent(_type: string, _fn: Listener): void {}
    dispatchEvent(ev: FakeEvent): boolean {
      let cur: FakeElement | null = this;
      while (cur) {
        ev.currentTarget = cur;
        const set = cur.listeners.get(ev.type);
        if (set) {
          for (const fn of [...set]) {
            fn(ev);
          }
        }
        if (ev.propagationStopped) break;
        cur = cur.parentNode;
      }
      return !ev.defaultPrevented;
    }
    focus(): void {
      this.ownerDocument.activeElement = this;
    }
    contains(other: unknown): boolean {
      let cur: FakeNode | null = other instanceof FakeNode ? other : null;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get value(): string {
      return this.attributes.get("value") ?? "";
    }
    set value(val: string) {
      this.attributes.set("value", String(val));
    }
    get defaultValue(): string {
      return this.attributes.get("value") ?? "";
    }
    set defaultValue(val: string) {
      if (!this.attributes.has("value")) {
        this.attributes.set("value", String(val));
      }
    }
    get checked(): boolean {
      return this.attributes.has("checked");
    }
    set checked(val: boolean) {
      if (val) this.attributes.set("checked", "");
      else this.attributes.delete("checked");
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
      const matchFocusable =
        selector === OUTPUT_MODAL_FOCUSABLE_SELECTOR ||
        selector === KILL_SWITCH_FOCUSABLE_SELECTOR;
      const walk = (node: FakeElement) => {
        for (const child of node.childNodes) {
          if (child instanceof FakeElement) {
            if (matchFocusable) {
              const tag = child.localName;
              const isControl =
                ((tag === "button" || tag === "input" || tag === "select" || tag === "textarea") &&
                  !child.disabled) ||
                (tag === "a" && child.hasAttribute("href")) ||
                (child.hasAttribute("tabindex") && child.getAttribute("tabindex") !== "-1");
              if (isControl) results.push(child);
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
    findByRole(role: string): FakeElement | null {
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) {
          if (child.getAttribute("role") === role) return child;
          const found = child.findByRole(role);
          if (found) return found;
        }
      }
      return null;
    }
    findByTag(tagName: string): FakeElement | null {
      const targetTag = tagName.toLowerCase();
      for (const child of this.childNodes) {
        if (child instanceof FakeElement) {
          if (child.localName === targetTag) return child;
          const found = child.findByTag(targetTag);
          if (found) return found;
        }
      }
      return null;
    }
  }

  class FakeDocument {
    nodeType = 9;
    oninput: unknown = null;
    onchange: unknown = null;
    activeElement: FakeElement | null = null;
    body: FakeElement;
    documentElement: FakeElement;
    defaultView: unknown = null;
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
    createComment(text: string): FakeNode {
      const n = new FakeNode(8, this);
      void text;
      return n;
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
    attachEvent(_type: string, _fn: Listener): void {}
    detachEvent(_type: string, _fn: Listener): void {}
    getElementById(id: string): FakeElement | null {
      return this.documentElement.getElementById(id);
    }
  }

  const doc = new FakeDocument();
  const winListeners = new Map<string, Set<Listener>>();
  const win = {
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeElement,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    matchMedia: () => ({ matches: false }),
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
      for (const fn of [...(winListeners.get(ev.type) ?? [])]) {
        fn(ev);
      }
      return !ev.defaultPrevented;
    },
  };
  doc.defaultView = win;

  function makeEvent(
    type: string,
    target: unknown,
    opts: { key?: string; shiftKey?: boolean } = {}
  ): FakeEvent {
    return {
      type,
      key: opts.key,
      shiftKey: opts.shiftKey ?? false,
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

  return { doc, win, winListeners, makeEvent, FakeElement };
}

async function withMountedDom<T>(
  fn: (env: ReturnType<typeof createMinimalDomEnv> & {
    copiedTexts: string[];
    setInputValue: (input: ReturnType<typeof createMinimalDomEnv>["doc"]["body"], val: string) => void;
    clickEl: (el: ReturnType<typeof createMinimalDomEnv>["doc"]["body"]) => Promise<void>;
    submitForm: (form: ReturnType<typeof createMinimalDomEnv>["doc"]["body"]) => Promise<void>;
    flushRafs: () => Promise<void>;
  }) => Promise<T>
): Promise<T> {
  const env = createMinimalDomEnv();
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevSelf = Object.getOwnPropertyDescriptor(globalThis, "self");
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevActEnv = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  const prevHTMLElement = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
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

  const copiedTexts: string[] = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: env.win });
  Object.defineProperty(globalThis, "self", { configurable: true, value: env.win });
  Object.defineProperty(globalThis, "document", { configurable: true, value: env.doc });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: env.FakeElement });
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
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (v: string) => {
          copiedTexts.push(v);
        },
      },
    },
  });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    configurable: true,
    value: true,
  });

  const setInputValue = (
    input: ReturnType<typeof createMinimalDomEnv>["doc"]["body"],
    val: string
  ) => {
    input.focus();
    input.dispatchEvent(env.makeEvent("focusin", input));
    const protoSetter = Object.getOwnPropertyDescriptor(
      env.FakeElement.prototype,
      "value"
    )?.set;
    if (protoSetter) {
      protoSetter.call(input, val);
    } else {
      input.value = val;
    }
    input.dispatchEvent(env.makeEvent("input", input));
    input.dispatchEvent(env.makeEvent("keyup", input));
    input.dispatchEvent(env.makeEvent("change", input));
  };

  const clickEl = async (el: ReturnType<typeof createMinimalDomEnv>["doc"]["body"]) => {
    await React.act(async () => {
      el.dispatchEvent(env.makeEvent("click", el));
      await Promise.resolve();
    });
  };

  const submitForm = async (form: ReturnType<typeof createMinimalDomEnv>["doc"]["body"]) => {
    await React.act(async () => {
      form.dispatchEvent(env.makeEvent("submit", form));
      await Promise.resolve();
    });
  };

  try {
    return await fn({ ...env, copiedTexts, setInputValue, clickEl, submitForm, flushRafs });
  } finally {
    const restore = (key: string, desc: PropertyDescriptor | undefined) => {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    };
    restore("window", prevWindow);
    restore("self", prevSelf);
    restore("document", prevDocument);
    restore("navigator", prevNavigator);
    restore("IS_REACT_ACT_ENVIRONMENT", prevActEnv);
    restore("HTMLElement", prevHTMLElement);
    restore("requestAnimationFrame", prevRaf);
    restore("cancelAnimationFrame", prevCancelRaf);
  }
}

async function waitMs(ms: number): Promise<void> {
  await React.act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

// ---------------------------------------------------------------------------
// 1. ReliquaryView: outcome stamp, directional View Transitions & reveal
// ---------------------------------------------------------------------------

describe("ReliquaryView UX interactions", () => {
  it("renders SealBadge with stamp, .crypt-enter, and .crypt-reveal sections", () => {
    const html = render(
      <ReliquaryView
        runId="run-ux4-1"
        outcome="resurrected"
        owner="floatdrop"
        repo="gulp-plumber"
        baseSha="32afd5e"
        beforeAfterRows={[
          { label: "Build", key: "build", before: { status: "failed" }, after: { status: "passed" } },
          { label: "Tests", key: "tests_repo", before: { status: "failed" }, after: { status: "passed" } },
        ]}
      />
    );
    assert.ok(html.includes('data-testid="reliquary-outcome-banner"'));
    assert.ok(html.includes("crypt-enter"), "outcome banner carries .crypt-enter");
    assert.ok(html.includes("crypt-seal"));
    assert.ok(html.includes("crypt-stamp is-pressing"), "outcome SealBadge should carry stamp classes");
    assert.ok(html.includes("crypt-reveal"), "sections should carry .crypt-reveal");
  });

  it("renders Reliquary - owner/repo title, compact 96px outcome banner without duplicate run-id chip, and uniform space-y-10 sections", () => {
    const html = render(
      <ReliquaryView
        runId="run-ux4-g01"
        outcome="resurrected"
        owner="opendoor-labs"
        repo="pyfin"
        baseSha="32afd5e"
        beforeAfterRows={[
          { label: "Build", key: "build", before: { status: "failed" }, after: { status: "passed" } },
          { label: "Tests", key: "tests_repo", before: { status: "failed" }, after: { status: "passed" } },
        ]}
      />
    );
    assert.ok(html.includes("Reliquary - opendoor-labs/pyfin"));
    assert.ok(!html.includes("Run: run-ux4-g01"));
    assert.ok(html.includes("min-h-[96px]"));
    assert.ok(!html.includes("graveyard/run-ux4-g01"));
    assert.ok(html.includes('class="space-y-10 font-mono"'));
    assert.ok(!html.includes("<hr "));
  });

  it("wires directional transitionTypes on Replay (forward) and History (back) links", () => {
    const src = readComponent("ReliquaryView");
    assert.ok(src.includes('transitionTypes={["ritual-forward"]}'));
    assert.ok(src.includes('transitionTypes={["ritual-back"]}'));
  });

  it("preserves exact loading copy with .crypt-enter when no initial props are given", () => {
    const html = render(<ReliquaryView runId="run-loading-check" />);
    assert.ok(html.includes("Loading relics for run run-loading-check..."));
    assert.ok(html.includes("crypt-enter"));
  });
});

// ---------------------------------------------------------------------------
// 2. ReliquaryBeforeAfterTable: locked markup, helpers & mounted modal flow
// ---------------------------------------------------------------------------

describe("ReliquaryBeforeAfterTable locked markup and modal semantics", () => {
  it("renders not-run cells as muted dash without exit, time, or dead View output links", () => {
    const emptyHtml = render(<ReliquaryBeforeAfterTable />);
    assert.ok(emptyHtml.includes("—"));
    assert.ok(!emptyHtml.includes("time:"));
    assert.ok(!emptyHtml.includes("View output"));

    const populatedHtml = render(
      <ReliquaryBeforeAfterTable
        installBefore={{ status: "failed", exitCode: 1, duration: 420, output: "err" }}
      />
    );
    assert.ok(populatedHtml.includes('exit: <span class="font-mono text-neutral-200">1</span>'));
    assert.ok(populatedHtml.includes('time: <span class="font-mono text-neutral-200">420ms</span>'));
    assert.ok(populatedHtml.includes("View output"));
  });

  it("focus, backdrop, Escape, and clipboard helpers behave cleanly", async () => {
    assert.ok(OUTPUT_MODAL_FOCUSABLE_SELECTOR.includes("button:not([disabled])"));
    assert.deepEqual(getOutputModalFocusableElements(null), []);
    assert.equal(OUTPUT_COPY_RESET_MS, 2000);
    assert.equal(MODAL_CLOSE_ANIMATION_MS, 240);

    const elA = { hasAttribute: () => false, getAttribute: () => null } as unknown as HTMLElement;
    const elB = { hasAttribute: () => false, getAttribute: () => null } as unknown as HTMLElement;
    const elHidden = { hasAttribute: () => false, getAttribute: () => "true" } as unknown as HTMLElement;
    const container = {
      querySelectorAll: () => [elA, elHidden, elB],
    } as unknown as HTMLElement;
    assert.deepEqual(getOutputModalFocusableElements(container), [elA, elB]);

    const scrim = {} as EventTarget;
    const card = {} as EventTarget;
    assert.equal(outputModalBackdropCloses(scrim, scrim), true);
    assert.equal(outputModalBackdropCloses(card, scrim), false);
    assert.equal(outputModalBackdropCloses(null, scrim), false);

    assert.equal(outputModalClosesOnEscape("Escape"), true);
    assert.equal(outputModalClosesOnEscape("Enter"), false);

    assert.equal(outputModalNextFocusIndex(0, 2, false), 1);
    assert.equal(outputModalNextFocusIndex(1, 2, false), 0);
    assert.equal(outputModalNextFocusIndex(0, 2, true), 1);
    assert.equal(outputModalNextFocusIndex(-1, 3, false), 0);
    assert.equal(outputModalNextFocusIndex(-1, 3, true), 2);
    assert.equal(outputModalNextFocusIndex(0, 0, false), -1);

    const origNav = globalThis.navigator;
    try {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          clipboard: {
            writeText: async (text: string) => {
              assert.equal(text, "sample stdout");
            },
          },
        },
      });
      assert.equal(await copyOutputValue("sample stdout"), "copied");

      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          clipboard: {
            writeText: async () => {
              throw new Error("denied");
            },
          },
        },
      });
      assert.equal(await copyOutputValue("sample stdout"), "failed");
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: origNav,
      });
    }
  });

  it("mounted React 19 modal: traps Tab, copies & re-announces, plays .is-closing on Escape/backdrop, and restores focus", async () => {
    await withMountedDom(async ({ doc, makeEvent, copiedTexts, clickEl }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);

      try {
        await React.act(async () => {
          root.render(
            <ReliquaryBeforeAfterTable
              installBefore={{ status: "failed", exitCode: 1, output: "npm ERR! broken" }}
            />
          );
        });

        const trigger = container.findByTestId("view-output-install-before");
        assert.ok(trigger, "View output button renders");
        trigger.focus();

        // 1. Open dialog -> focus moves to Close button
        await clickEl(trigger);
        const modal = container.findByTestId("output-modal");
        const closeBtn = container.findByTestId("close-output-modal");
        const copyBtn = container.findByTestId("copy-output-button");
        assert.ok(modal && closeBtn && copyBtn);
        assert.ok(modal.className.includes("crypt-modal-scrim"));
        assert.equal(modal.getAttribute("aria-labelledby"), "output-modal-title");
        assert.equal(doc.activeElement, closeBtn);

        // 2. Tab wraps inside dialog
        const tabEv = makeEvent("keydown", closeBtn, { key: "Tab" });
        await React.act(async () => {
          modal.dispatchEvent(tabEv);
        });
        assert.equal(tabEv.defaultPrevented, true);
        assert.equal(doc.activeElement, copyBtn);

        // 3. Copy output updates status + live region; repeat click re-arms
        await clickEl(copyBtn);
        await waitMs(25);
        assert.deepEqual(copiedTexts, ["npm ERR! broken"]);
        assert.equal(copyBtn.getAttribute("data-copy-status"), "copied");
        const liveStatus = modal.findByRole("status");
        assert.ok(liveStatus?.textContent.includes("Copied output"));

        // Repeat click: drive the announcer tick by hand so both the aria-live
        // clear phase and the re-announcement are asserted deterministically.
        let resolveRepeatCopy: ((value: void) => void) | null = null;
        Object.defineProperty(globalThis, "navigator", {
          configurable: true,
          value: {
            clipboard: {
              writeText: (value: string) => {
                copiedTexts.push(value);
                return new Promise<void>((resolve) => {
                  resolveRepeatCopy = resolve;
                });
              },
            },
          },
        });
        const realSetTimeout = globalThis.setTimeout;
        let announceTick: (() => void) | null = null;
        Object.defineProperty(globalThis, "setTimeout", {
          configurable: true,
          writable: true,
          value: (handler: (...args: unknown[]) => void, timeout?: number, ...rest: unknown[]) => {
            if (timeout === 10 && typeof handler === "function") {
              announceTick = handler as () => void;
              return 0 as unknown as ReturnType<typeof setTimeout>;
            }
            return (
              realSetTimeout as (
                h: (...args: unknown[]) => void,
                t?: number,
                ...r: unknown[]
              ) => ReturnType<typeof setTimeout>
            )(handler, timeout, ...rest);
          },
        });
        try {
          await clickEl(copyBtn);
          assert.equal(copiedTexts.length, 2, "the second copy writes to the clipboard");
          assert.ok(
            liveStatus?.textContent.includes("Copied output"),
            "the prior announcement stands while the repeat copy is still pending"
          );

          (resolveRepeatCopy as ((value: void) => void) | null)?.();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
          await React.act(async () => {});
          assert.equal(
            liveStatus?.textContent,
            "",
            "aria-live clears as soon as the repeat copy settles"
          );
          assert.ok(announceTick, "the announcer tick was scheduled after the clear");

          await React.act(async () => {
            announceTick?.();
          });
          assert.ok(
            liveStatus?.textContent.includes("Copied output"),
            "aria-live re-announces the second copy once the announcer tick fires"
          );
        } finally {
          Object.defineProperty(globalThis, "setTimeout", {
            configurable: true,
            writable: true,
            value: realSetTimeout,
          });
        }

        // 4. Escape stops propagation and starts .is-closing transition; reduced-motion closes immediately
        doc.documentElement.setAttribute("data-ui-reduced-motion", "true");
        const escEv = makeEvent("keydown", closeBtn, { key: "Escape" });
        await React.act(async () => {
          modal.dispatchEvent(escEv);
        });
        assert.equal(escEv.propagationStopped, true);
        assert.equal(container.findByTestId("output-modal"), null, "reduced-motion closes immediately");
        assert.equal(doc.activeElement, trigger, "focus restores to trigger button");

        // 5. Non-reduced motion plays .is-closing on scrim & panel before unmounting
        doc.documentElement.removeAttribute("data-ui-reduced-motion");
        await clickEl(trigger);
        const modal2 = container.findByTestId("output-modal");
        assert.ok(modal2);
        await React.act(async () => {
          modal2.dispatchEvent(makeEvent("mousedown", modal2));
        });
        const closingModal = container.findByTestId("output-modal");
        assert.ok(closingModal?.className.includes("is-closing"), "scrim enters .is-closing before unmount");
        await waitMs(MODAL_CLOSE_ANIMATION_MS + 40);
        assert.equal(container.findByTestId("output-modal"), null, "modal unmounts after close animation");
        assert.equal(doc.activeElement, trigger, "focus restores after animated close");
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });
  it("omits View output trigger when a cell has no output and keeps copy-output-button disabled on whitespace output", async () => {
    await withMountedDom(async ({ doc, copiedTexts, clickEl }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);

      try {
        await React.act(async () => {
          root.render(
            <ReliquaryBeforeAfterTable installBefore={{ status: "failed", exitCode: 1 }} />
          );
        });

        assert.equal(
          container.findByTestId("view-output-install-before"),
          null,
          "View output must not render when cell output is absent"
        );

        await React.act(async () => {
          root.render(
            <ReliquaryBeforeAfterTable installBefore={{ status: "failed", exitCode: 1, output: "   " }} />
          );
        });
        assert.equal(
          container.findByTestId("view-output-install-before"),
          null,
          "View output must not render when cell output is whitespace-only"
        );
        assert.equal(copiedTexts.length, 0);

        await React.act(async () => {
          root.render(
            <ReliquaryBeforeAfterTable
              installBefore={{ status: "failed", exitCode: 1, output: "npm ERR!" }}
            />
          );
        });
        const trigger = container.findByTestId("view-output-install-before");
        assert.ok(trigger);
        await clickEl(trigger);
        const copyBtn = container.findByTestId("copy-output-button");
        assert.ok(copyBtn);
        assert.equal(copyBtn.disabled, false);
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("discards a stale clipboard result when the inspected row changes mid-copy", async () => {
    await withMountedDom(async ({ doc, copiedTexts, clickEl }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);
      let resolveClipboard: ((value: void) => void) | null = null;
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          clipboard: {
            writeText: (value: string) => {
              copiedTexts.push(value);
              return new Promise<void>((resolve) => {
                resolveClipboard = resolve;
              });
            },
          },
        },
      });

      try {
        await React.act(async () => {
          root.render(
            <ReliquaryBeforeAfterTable
              installBefore={{ status: "failed", exitCode: 1, output: "before-log" }}
              installAfter={{ status: "passed", exitCode: 0, output: "after-log" }}
            />
          );
        });

        // Start a copy on the Before cell that stays in flight.
        const beforeTrigger = container.findByTestId("view-output-install-before");
        assert.ok(beforeTrigger);
        await clickEl(beforeTrigger);
        const copyBefore = container.findByTestId("copy-output-button");
        assert.ok(copyBefore);
        await clickEl(copyBefore);
        assert.equal(copiedTexts.length, 1, "the first copy request was issued");

        // Switch the dialog to the After cell while the clipboard write is pending.
        const afterTrigger = container.findByTestId("view-output-install-after");
        assert.ok(afterTrigger);
        await clickEl(afterTrigger);
        const copyAfter = container.findByTestId("copy-output-button");
        assert.ok(copyAfter);

        // Settle the stale write; it must not overwrite the new cell's status.
        (resolveClipboard as ((value: void) => void) | null)?.();
        await Promise.resolve();
        await Promise.resolve();
        await React.act(async () => {});
        assert.equal(
          copyAfter.getAttribute("data-copy-status"),
          "idle",
          "a stale copy result does not overwrite the newly opened cell"
        );
        assert.equal(
          container.findByTestId("output-modal")?.findByRole("status")?.textContent ?? "",
          "",
          "a stale copy result is not announced"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

});

// ---------------------------------------------------------------------------
// 3. ReliquaryDiffViewer: copy diff, filters, and mounted lockfile toggle
// ---------------------------------------------------------------------------

describe("ReliquaryDiffViewer copy button, filters, and lockfile fold", () => {
  const sampleDiff = [
    "diff --git a/index.js b/index.js",
    "--- a/index.js",
    "+++ b/index.js",
    "@@ -1,2 +1,2 @@ [Task: T1 | Rule: M2]",
    "-old",
    "+new",
    "diff --git a/package-lock.json b/package-lock.json",
    "--- a/package-lock.json",
    "+++ b/package-lock.json",
    "@@ -1,1 +1,2 @@ [Task: T1 | Rule: M2]",
    "+{\"lockfileVersion\":3}",
  ].join("\n");

  it("renders Copy diff button, file filter buttons with aria-pressed, and .crypt-tab-panel", () => {
    const html = render(<ReliquaryDiffViewer diff={sampleDiff} />);
    assert.ok(html.includes('data-testid="copy-diff-button"'));
    assert.ok(html.includes('data-copy-status="idle"'));
    assert.ok(html.includes('role="status"') && html.includes('aria-live="polite"'));
    assert.ok(html.includes("crypt-tab-panel"));
    assert.ok(html.includes('aria-pressed="true"'));
    assert.ok(html.includes("index.js (1)"));
    assert.ok(html.includes("package-lock.json (1)"));
  });

  it("mounted LockfileDiffHunk toggles aria-expanded & data-open, and Copy diff updates live region", async () => {
    await withMountedDom(async ({ doc, copiedTexts, clickEl }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);

      try {
        await React.act(async () => {
          root.render(<ReliquaryDiffViewer diff={sampleDiff} />);
          await new Promise((r) => setTimeout(r, 25));
        });

        const toggleViewBtn = container.findByTestId("toggle-diff-view");
        if (toggleViewBtn) {
          await clickEl(toggleViewBtn);
        }

        const toggleBtn = container.findByTestId("diff-lockfile-toggle-1");
        assert.ok(toggleBtn);
        assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");
        const panelId = toggleBtn.getAttribute("aria-controls") ?? "";
        const collapseEl = doc.getElementById(panelId);
        assert.ok(collapseEl);
        assert.equal(collapseEl.className, "crypt-collapse");
        assert.equal(collapseEl.getAttribute("data-open"), "false");

        await clickEl(toggleBtn);
        assert.equal(toggleBtn.getAttribute("aria-expanded"), "true");
        assert.equal(collapseEl.getAttribute("data-open"), "true");

        const copyDiffBtn = container.findByTestId("copy-diff-button");
        assert.ok(copyDiffBtn);
        await clickEl(copyDiffBtn);
        assert.equal(copiedTexts.length, 1);
        assert.equal(copyDiffBtn.getAttribute("data-copy-status"), "copied");
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 4. ReliquaryArtifactDownloads: Copy SHA-256, .crypt-enter & encoded URLs
// ---------------------------------------------------------------------------

describe("ReliquaryArtifactDownloads Copy SHA-256 and card transitions", () => {
  it("renders Copy SHA-256 only when sha256 exists, uses fixed 4-col grid + truncated hash, and omits duplicate noTasksMerged banner", () => {
    const html = render(
      <ReliquaryArtifactDownloads
        runId="run/art copy"
        noTasksMerged={true}
        artifacts={[
          {
            id: "report+1",
            name: "Report",
            fileName: "report.md",
            kind: "report",
            size: 512,
            sha256: "abc123def456",
          },
          {
            id: "notes",
            name: "Notes",
            fileName: "notes.txt",
            kind: "certificate",
            size: 64,
            sha256: null,
          },
        ]}
      />
    );
    assert.ok(html.includes("crypt-enter"));
    assert.ok(html.includes("crypt-card-interactive"));
    assert.ok(html.includes("lg:grid-cols-[1fr_auto_auto_auto]"));
    assert.ok(html.includes("truncate"));
    assert.ok(!html.includes("No task merged during this run"));
    assert.ok(html.includes('data-testid="copy-sha-report+1"'));
    assert.ok(!html.includes('data-testid="copy-sha-notes"'), "must omit copy button when sha256 is absent");
    assert.ok(html.includes("/runs/run%2Fart%20copy/relic/download?artifact=report%2B1"));
    assert.ok(html.includes('role="status"') && html.includes('aria-live="polite"'));
  });
});

describe("ReliquaryTaskLedger hides empty columns and truncates long titles", () => {
  it("hides Warden Verdict and Reasons / Evidence columns when empty and truncates task title with tooltip", () => {
    const htmlEmptyCols = render(
      <ReliquaryTaskLedger
        tasks={[
          {
            id: "T1",
            title: "A very long task title that should truncate cleanly on one line with a tooltip",
            state: "failed",
            attempts: 1,
          },
        ]}
      />
    );
    assert.ok(!htmlEmptyCols.includes("Warden Verdict"));
    assert.ok(!htmlEmptyCols.includes("Reasons / Evidence"));
    assert.ok(htmlEmptyCols.includes('title="A very long task title that should truncate cleanly on one line with a tooltip"'));
    assert.ok(htmlEmptyCols.includes("truncate"));

    const htmlPopulatedCols = render(
      <ReliquaryTaskLedger
        tasks={[
          {
            id: "T1",
            title: "Task with verdict",
            state: "merged",
            attempts: 1,
            verdict: "approve",
            reasons: ["Checks passed"],
          },
        ]}
      />
    );
    assert.ok(htmlPopulatedCols.includes("Warden Verdict"));
    assert.ok(htmlPopulatedCols.includes("Reasons / Evidence"));
  });
});

// ---------------------------------------------------------------------------
// 5. OpenInKiroHandoff: collapsed accordion & single Copy commands button
// ---------------------------------------------------------------------------

describe("OpenInKiroHandoff collapsed accordion and Copy commands", () => {
  it("starts collapsed by default, expands on click, and copies all commands with a single button", async () => {
    await withMountedDom(async ({ doc, copiedTexts, clickEl }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);

      try {
        await React.act(async () => {
          root.render(
            <OpenInKiroHandoff
              owner="floatdrop"
              repo="gulp-plumber"
              baseSha="32afd5e"
              runId="live-gulp-plumber-t40"
            />
          );
        });

        const handoff = container.findByTestId("open-in-kiro-handoff");
        const toggle = container.findByTestId("open-in-kiro-toggle");
        const body = container.findByTestId("open-in-kiro-body");
        const copyAll = container.findByTestId("open-in-kiro-copy");
        assert.ok(handoff && toggle && body && copyAll);
        assert.ok(handoff.className.includes("crypt-panel"));
        assert.ok(!handoff.className.includes("kiro-panel"));
        assert.equal(toggle.getAttribute("aria-expanded"), "false");
        assert.equal(body.getAttribute("data-open"), "false");
        assert.equal(container.findByTestId("open-in-kiro-copy-step-0"), null);

        await clickEl(toggle);
        assert.equal(toggle.getAttribute("aria-expanded"), "true");
        assert.equal(body.getAttribute("data-open"), "true");

        await clickEl(copyAll);
        assert.equal(copyAll.getAttribute("data-copy-status"), "copied");
        assert.equal(copiedTexts.length, 1);
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 6. HistoryList: mounted clear search, reset filters, transitions, card hover
// ---------------------------------------------------------------------------

describe("HistoryList clear/reset controls and transitions", () => {
  it("supports search clear, Reset filters, .crypt-card-interactive, and directional Link transitions", async () => {
    const src = readComponent("HistoryList");
    assert.ok(src.includes("React.startTransition"));
    assert.ok(src.includes('transitionTypes={["ritual-forward"]}'));

    await withMountedDom(async ({ doc, setInputValue, clickEl }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);

      try {
        await React.act(async () => {
          root.render(
            <HistoryList
              initialRuns={[
                {
                  runId: "run-hist-1",
                  repository: "floatdrop/gulp-plumber",
                  sha: "32afd5e",
                  outcome: "resurrected",
                  isPublished: true,
                },
              ]}
            />
          );
        });

        const row = container.findByTestId("history-run-run-hist-1");
        assert.ok(row?.className.includes("crypt-card-interactive"));
        assert.ok(!row?.className.includes("transition-all"));
        assert.equal(container.findByTestId("history-clear-search"), null);

        const searchInput = container.findByTag("input");
        assert.ok(searchInput);

        await React.act(async () => {
          setInputValue(searchInput, "nonexistent-repo");
          await Promise.resolve();
        });

        assert.ok(container.findByTestId("history-clear-search"), "Clear Search appears when query non-empty");
        const resetBtn = container.findByTestId("history-reset-filters");
        assert.ok(resetBtn, "Reset filters appears in filtered-empty state");

        await clickEl(resetBtn);
        assert.ok(container.findByTestId("history-run-run-hist-1"), "Reset filters restores runs");
        assert.equal(container.findByTestId("history-clear-search"), null);
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("restores focus to the history search input after Clear search and Reset filters unmount", async () => {
    await withMountedDom(async ({ doc, setInputValue, clickEl, flushRafs }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);

      try {
        await React.act(async () => {
          root.render(
            <HistoryList
              initialRuns={[
                {
                  runId: "run-hist-1",
                  repository: "floatdrop/gulp-plumber",
                  sha: "32afd5e",
                  outcome: "resurrected",
                  isPublished: true,
                },
              ]}
            />
          );
        });

        const searchInput = container.findByTestId("history-search");
        assert.ok(searchInput, "search input renders with data-testid=\"history-search\"");

        // Clear search: the Clear button unmounts, so focus must move back to the input.
        await React.act(async () => {
          setInputValue(searchInput, "nonexistent-repo");
          await Promise.resolve();
        });
        const clearBtn = container.findByTestId("history-clear-search");
        assert.ok(clearBtn, "Clear Search appears when the query is non-empty");
        clearBtn.focus();
        assert.equal(doc.activeElement, clearBtn, "Clear Search button can hold focus");

        await clickEl(clearBtn);
        await flushRafs();
        assert.equal(
          container.findByTestId("history-clear-search"),
          null,
          "Clear Search unmounts once the query clears"
        );
        assert.equal(
          doc.activeElement,
          searchInput,
          "Clicking Clear Search restores document.activeElement to history-search"
        );

        // Reset filters from the filtered-empty state: the Reset button unmounts,
        // so focus must again move back to the search input.
        await React.act(async () => {
          setInputValue(searchInput, "nonexistent-repo");
          await Promise.resolve();
        });
        const resetBtn = container.findByTestId("history-reset-filters");
        assert.ok(resetBtn, "Reset filters appears in the filtered-empty state");
        resetBtn.focus();
        assert.equal(doc.activeElement, resetBtn, "Reset filters button can hold focus");

        await clickEl(resetBtn);
        await flushRafs();
        assert.ok(
          container.findByTestId("history-run-run-hist-1"),
          "Reset filters restores the run rows"
        );
        assert.equal(
          doc.activeElement,
          searchInput,
          "Clicking Reset filters restores document.activeElement to history-search"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 7. BuiltWithKiroView & BuiltWithKiroEvidence: reveal, expand, and copy SHA
// ---------------------------------------------------------------------------

describe("BuiltWithKiroView & BuiltWithKiroEvidence reveals, expand, and commit copy", () => {
  const commits = Array.from({ length: 10 }, (_, idx) => ({
    sha: `abcdef${idx}0123456789abcdef${idx}0123456789abcdef${idx}0`,
    shortSha: `abcdef${idx}`,
    subject: `feat: commit ${idx}`,
    refs: "",
  }));

  const bundle: EvidenceBundle = {
    build: {
      schemaVersion: "v1",
      generatedFromSha: "828c8c9",
      specs: [{ name: "resurrection", path: ".kiro/specs/resurrection/tasks.md" }],
      steering: [{ name: "style", path: ".kiro/steering/style.md", inclusion: "always" }],
      hooks: [{ name: "lint", trigger: "pre-commit" }],
      agents: [],
      commitLinks: commits,
    },
    recentRuns: [],
  };

  it("renders transform-only .crypt-reveal, mounted Show all expansion with .crypt-enter, and Copy SHA", async () => {
    const viewHtml = render(<BuiltWithKiroView bundle={bundle} />);
    assert.ok(viewHtml.includes("crypt-reveal"));

    const revealMatch = MOTION_CSS.match(/@keyframes\s+reveal-rise\s*\{[\s\S]*?\}\s*\}/);
    assert.ok(revealMatch, "reveal-rise keyframe must exist");
    assert.ok(
      /from\s*\{[\s\S]*?\}/.test(revealMatch[0]) && /to\s*\{[\s\S]*?\}/.test(revealMatch[0]),
      "reveal-rise must be inspected across both its from and to frames"
    );
    assert.ok(!/opacity\s*:/.test(revealMatch[0]), "reveal-rise must never animate opacity");

    await withMountedDom(async ({ doc, copiedTexts, clickEl }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);

      try {
        await React.act(async () => {
          root.render(<BuiltWithKiroEvidence bundle={bundle} />);
        });

        const toggleBtn = container.findByTestId("evidence-commits-toggle");
        assert.ok(toggleBtn);
        assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");
        assert.equal(container.findByTestId("copy-commit-sha-abcdef8"), null);

        await clickEl(toggleBtn);
        assert.equal(toggleBtn.getAttribute("aria-expanded"), "true");
        const copyCommit8 = container.findByTestId("copy-commit-sha-abcdef8");
        assert.ok(copyCommit8, "9th commit appears after expanding");
        assert.ok(copyCommit8.parentNode?.className.includes("crypt-enter"), "newly expanded row carries .crypt-enter");

        await clickEl(copyCommit8);
        assert.deepEqual(copiedTexts, [commits[8].sha]);
        assert.equal(copyCommit8.getAttribute("data-copy-status"), "copied");
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 8. AdminDashboard & KillSwitchModal: mounted Show/Hide, collapse, modal flow
// ---------------------------------------------------------------------------

describe("AdminDashboard and KillSwitchModal UX interactions", () => {
  it("unauthenticated renders fail-closed, toggles Show/Hide token, and wires aria-invalid on error", async () => {
    await withMountedDom(async ({ doc, clickEl, submitForm }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);

      try {
        await React.act(async () => {
          root.render(<AdminDashboard authenticated={false} />);
        });

        assert.equal(container.findByTestId("admin-dashboard"), null, "must stay fail-closed when signed out");
        const input = container.findByTestId("admin-token-input");
        const toggle = container.findByTestId("admin-token-toggle");
        const form = container.findByTag("form");
        assert.ok(input && toggle && form);
        assert.equal(input.getAttribute("type"), "password");
        assert.equal(toggle.getAttribute("aria-pressed"), null);
        assert.equal(toggle.getAttribute("aria-label"), "Show admin token");

        await clickEl(toggle);
        assert.equal(input.getAttribute("type"), "text");
        assert.equal(toggle.getAttribute("aria-pressed"), null);
        assert.equal(toggle.getAttribute("aria-label"), "Hide admin token");

        // Submitting empty token sets aria-invalid + aria-describedby="admin-signin-error"
        await submitForm(form);
        const err = container.findByTestId("admin-signin-error");
        assert.ok(err);
        assert.equal(input.getAttribute("aria-invalid"), "true");
        assert.equal(input.getAttribute("aria-describedby"), "admin-signin-error");
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("authenticated Redact collapse restores focus to trigger on Cancel/Escape without premature kill ringing", async () => {
    await withMountedDom(async ({ doc, makeEvent, clickEl, setInputValue }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);

      try {
        await React.act(async () => {
          root.render(
            <AdminDashboard
              authenticated
              actor={{ id: "owner", role: "owner" }}
              inviteCodes={[]}
              activeRunCount={1}
              queuedRunCount={2}
              runs={[
                {
                  runId: "run-adm-1",
                  repository: "owner/repo",
                  phase: "done",
                  outcome: "resurrected",
                  isPublished: false,
                  isRemoved: false,
                },
              ]}
            />
          );
        });

        const killSection = container.findByTestId("admin-kill-switch");
        assert.ok(killSection && !killSection.className.includes("is-ringing"), "must not ring before confirm");

        const redactBtn = container.findByTestId("admin-redact-run-adm-1");
        const redactPanel = doc.getElementById("admin-redact-panel-run-adm-1");
        const cancelBtn = container.findByTestId("admin-redact-cancel-run-adm-1");
        const fieldsInput = container.findByTestId("admin-redact-fields-input-run-adm-1");
        assert.ok(redactBtn && redactPanel && cancelBtn && fieldsInput);
        assert.equal(redactPanel.className, "crypt-collapse !mt-0");
        assert.equal(redactPanel.getAttribute("data-open"), "false");

        // Open Redact form
        await clickEl(redactBtn);
        assert.equal(redactBtn.getAttribute("aria-expanded"), "true");
        assert.equal(redactPanel.getAttribute("data-open"), "true");

        await React.act(async () => {
          setInputValue(fieldsInput, "logs");
          await Promise.resolve();
        });
        cancelBtn.focus();

        // Cancel collapses panel, preserves value during collapse transition, and restores focus to redactBtn
        await clickEl(cancelBtn);
        assert.equal(redactPanel.getAttribute("data-open"), "false");
        assert.equal(redactBtn.getAttribute("aria-expanded"), "false");
        assert.equal(fieldsInput.value, "logs", "fields are not wiped mid-collapse");
        assert.equal(doc.activeElement, redactBtn, "focus restores to Redact trigger button");

        // Escape inside panel also closes and restores focus
        await clickEl(redactBtn);
        assert.equal(fieldsInput.value, "", "fields reset cleanly on next open");
        fieldsInput.focus();
        await React.act(async () => {
          redactPanel.dispatchEvent(makeEvent("keydown", fieldsInput, { key: "Escape" }));
        });
        assert.equal(redactPanel.getAttribute("data-open"), "false");
        assert.equal(doc.activeElement, redactBtn);
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("KillSwitchModal supports Enter confirm, discrete aria-live split, .is-closing, and retry preservation", async () => {
    assert.equal(KILL_SWITCH_CLOSE_MS, 240);
    assert.match(killSwitchAffectedSummary("hard_kill", 1, 2), /1 active and 2 queued runs/);
    assert.equal(killSwitchBackdropCloses({} as EventTarget, {} as EventTarget), false);
    assert.equal(computeKillSwitchPhraseProgress("", "KILL 1 ACTIVE 2 QUEUED").status, "empty");
    assert.equal(computeKillSwitchPhraseProgress("KILL 1", "KILL 1 ACTIVE 2 QUEUED").matchedChars, 6);
    assert.equal(computeKillSwitchPhraseProgress("KILL 9", "KILL 1 ACTIVE 2 QUEUED").status, "mismatch");
    assert.equal(computeKillSwitchPhraseProgress("KILL 1 ACTIVE 2 QUEUED", "KILL 1 ACTIVE 2 QUEUED").status, "armed");
    assert.equal(killSwitchPhraseLiveAnnouncement("matching", "Pause new runs"), "");
    assert.ok(killSwitchPhraseLiveAnnouncement("armed", "Hard kill").includes("enabled"));

    await withMountedDom(async ({ doc, makeEvent, clickEl, setInputValue, submitForm }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const trigger = doc.createElement("button");
      doc.body.appendChild(trigger);
      trigger.focus();

      const root = createRoot(container as unknown as HTMLElement);
      const confirmed: Array<{ level: string; phrase: string }> = [];
      let closeCount = 0;

      try {
        await React.act(async () => {
          root.render(
            <KillSwitchModal
              open
              activeRunCount={1}
              queuedRunCount={2}
              onClose={() => {
                closeCount += 1;
              }}
              onConfirm={async (level, phrase) => {
                confirmed.push({ level, phrase });
                // Signal a rejected confirm so the modal stays open and keeps the
                // selected level and typed phrase for a retry.
                return false;
              }}
            />
          );
        });

        const modal = container.findByTestId("kill-switch-modal");
        assert.ok(modal);
        assert.equal(getKillSwitchFocusableElements(modal as unknown as HTMLElement).length >= 5, true);

        const selectHard = container.findByTestId("kill-switch-select-hard_kill");
        const input = container.findByTestId("kill-switch-confirmation-input");
        const phraseStatus = container.findByTestId("kill-switch-phrase-status");
        const phraseLive = container.findByTestId("kill-switch-phrase-live");
        const form = container.findByTag("form");
        assert.ok(selectHard && input && phraseStatus && phraseLive && form);

        await clickEl(selectHard);
        assert.equal(selectHard.getAttribute("aria-pressed"), "true");

        // Partial typing updates visual progress without flooding polite live region
        await React.act(async () => {
          setInputValue(input, "KILL 1");
          await Promise.resolve();
        });
        assert.equal(phraseStatus.getAttribute("data-match-status"), "matching");
        assert.equal(phraseLive.textContent, "");

        // Full phrase arms Execute and announces once; a rejected submit keeps the
        // selected level and typed phrase for retry.
        await React.act(async () => {
          setInputValue(input, "KILL 1 ACTIVE 2 QUEUED");
          await Promise.resolve();
        });
        assert.equal(phraseStatus.getAttribute("data-match-status"), "armed");
        assert.ok(phraseLive.textContent.includes("enabled"));

        await submitForm(form);
        assert.deepEqual(confirmed, [{ level: "hard_kill", phrase: "KILL 1 ACTIVE 2 QUEUED" }]);
        assert.equal(selectHard.getAttribute("aria-pressed"), "true", "selected level preserved on retry");
        assert.equal(input.value, "KILL 1 ACTIVE 2 QUEUED", "typed phrase preserved while modal remains open");

        // Escape triggers .is-closing before invoking onClose after 240ms
        await React.act(async () => {
          modal.dispatchEvent(makeEvent("keydown", input, { key: "Escape" }));
        });
        assert.ok(modal.className.includes("is-closing"));
        assert.equal(closeCount, 0);
        await waitMs(KILL_SWITCH_CLOSE_MS + 40);
        assert.equal(closeCount, 1);
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("KillSwitchModal plays .is-closing on a clean confirm and calls onClose after the 240ms exit", async () => {
    await withMountedDom(async ({ doc, FakeElement, clickEl, setInputValue, submitForm }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);
      let closeCount = 0;
      const confirmed: string[] = [];
      try {
        await React.act(async () => {
          root.render(
            <KillSwitchModal
              open
              activeRunCount={1}
              queuedRunCount={2}
              onClose={() => {
                closeCount += 1;
              }}
              onConfirm={async (level) => {
                confirmed.push(level);
                return true;
              }}
            />
          );
        });

        const scrim = container.findByTestId("kill-switch-modal")!;
        const selectHard = container.findByTestId("kill-switch-select-hard_kill")!;
        const input = container.findByTestId("kill-switch-confirmation-input")!;
        const form = container.findByTag("form")!;
        assert.ok(scrim && selectHard && input && form);

        await clickEl(selectHard);
        await React.act(async () => {
          setInputValue(input, "KILL 1 ACTIVE 2 QUEUED");
          await Promise.resolve();
        });
        await submitForm(form);

        assert.deepEqual(confirmed, ["hard_kill"]);
        assert.ok(scrim.className.includes("is-closing"), "scrim plays .is-closing on success");
        const panel = scrim.childNodes.find(
          (child) => child instanceof FakeElement && child.className.includes("crypt-modal-panel")
        ) as { className: string } | undefined;
        assert.ok(panel?.className.includes("is-closing"), "panel plays .is-closing on success");
        assert.equal(closeCount, 0, "onClose waits for the exit animation");

        // A second submit while the exit animation runs is ignored.
        await submitForm(form);
        assert.deepEqual(confirmed, ["hard_kill"], "confirm does not re-fire while closing");
        assert.equal(closeCount, 0);

        await waitMs(KILL_SWITCH_CLOSE_MS + 40);
        assert.equal(closeCount, 1, "onClose fires once after the exit animation");
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("KillSwitchModal closes immediately under reduced motion without playing .is-closing", async () => {
    await withMountedDom(async ({ doc, setInputValue, submitForm }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);
      let closeCount = 0;
      try {
        doc.documentElement.setAttribute("data-ui-reduced-motion", "true");
        await React.act(async () => {
          root.render(
            <KillSwitchModal
              open
              activeRunCount={1}
              queuedRunCount={2}
              onClose={() => {
                closeCount += 1;
              }}
              onConfirm={async () => true}
            />
          );
        });
        const input = container.findByTestId("kill-switch-confirmation-input")!;
        const form = container.findByTag("form")!;
        await React.act(async () => {
          setInputValue(input, "PAUSE 2 QUEUED");
          await Promise.resolve();
        });
        await submitForm(form);
        assert.equal(closeCount, 1, "onClose fires immediately under reduced motion");
        assert.ok(
          !container.findByTestId("kill-switch-modal")?.className.includes("is-closing"),
          "reduced motion skips the exit animation"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("KillSwitchModal stays open without .is-closing when the confirm is rejected or throws", async () => {
    await withMountedDom(async ({ doc, setInputValue, submitForm }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);
      let closeCount = 0;
      let mode: "false" | "throw" = "false";
      const invocations: Array<"false" | "throw"> = [];
      try {
        await React.act(async () => {
          root.render(
            <KillSwitchModal
              open
              activeRunCount={1}
              queuedRunCount={2}
              onClose={() => {
                closeCount += 1;
              }}
              onConfirm={async () => {
                invocations.push(mode);
                if (mode === "throw") throw new Error("kill switch failed");
                return false;
              }}
            />
          );
        });
        const scrim = container.findByTestId("kill-switch-modal")!;
        const input = container.findByTestId("kill-switch-confirmation-input")!;
        const form = container.findByTag("form")!;

        await React.act(async () => {
          setInputValue(input, "PAUSE 2 QUEUED");
          await Promise.resolve();
        });
        await submitForm(form);
        assert.deepEqual(invocations, ["false"], "the rejected confirm actually executed");
        assert.ok(!scrim.className.includes("is-closing"), "no .is-closing on a rejected confirm");
        assert.equal(closeCount, 0, "onClose must not fire on a rejected confirm");

        mode = "throw";
        await React.act(async () => {
          setInputValue(input, "PAUSE 2 QUEUED");
          await Promise.resolve();
        });
        await submitForm(form);
        assert.deepEqual(invocations, ["false", "throw"], "both failure modes actually executed");
        assert.ok(!scrim.className.includes("is-closing"), "no .is-closing on a thrown confirm");
        assert.equal(closeCount, 0, "onClose must not fire on a thrown confirm");
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });
  it("does not re-announce admin errors that the role=alert banner already announces", async () => {
    // A mounted AriaAnnouncer exposes the polite live region, so we can prove the
    // error banners are the single source of the announcement (no double-speak).
    await withMountedDom(async ({ doc, submitForm }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);

      try {
        await React.act(async () => {
          root.render(
            <AriaAnnouncerProvider>
              <AriaAnnouncer />
              <AdminDashboard authenticated={false} />
            </AriaAnnouncerProvider>
          );
        });

        // Prove the polite region is live: push a known probe and record it. A
        // later unchanged read then means the sign-in failure did not also land
        // here. (announcePolite("") never clears the region, so we rely on the
        // recorded probe rather than an empty-region assertion.)
        const polite = container.findByTestId("aria-announcer-polite");
        assert.ok(polite, "the polite live region is present");
        const probe = "Probe: admin announcement channel is live.";
        await React.act(async () => {
          announcePolite(probe);
          await Promise.resolve();
        });
        await waitMs(25);
        assert.equal(
          polite.textContent,
          probe,
          "the polite region receives a known announcePolite probe message"
        );
        const probeText = polite.textContent;

        const form = container.findByTag("form");
        assert.ok(form);
        await submitForm(form);
        await waitMs(25);

        const alert = container.findByTestId("admin-signin-error");
        assert.ok(alert, "the sign-in error banner is present");
        assert.equal(alert.getAttribute("role"), "alert");
        assert.equal(
          polite.textContent,
          probeText,
          "the sign-in failure is not also pushed to the polite live region"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("keeps a newly opened redact form when an earlier run's async redact settles", async () => {
    const originalFetch = globalThis.fetch;
    let resolveRedact: ((res: Response) => void) | null = null;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/admin/runs/run-adm-a" && init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          resolveRedact = resolve;
        });
      }
      if (url === "/api/admin/runs") {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, runs: [] }), { status: 200 })
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    }) as typeof fetch;

    try {
      await withMountedDom(async ({ doc, clickEl, setInputValue, submitForm }) => {
        const container = doc.createElement("div");
        doc.body.appendChild(container);
        const root = createRoot(container as unknown as HTMLElement);

        try {
          await React.act(async () => {
            root.render(
              <AdminDashboard
                authenticated
                actor={{ id: "owner", role: "owner" }}
                inviteCodes={[]}
                activeRunCount={0}
                queuedRunCount={0}
                runs={[
                  { runId: "run-adm-a", repository: "owner/a", phase: "done", outcome: "resurrected" },
                  { runId: "run-adm-b", repository: "owner/b", phase: "done", outcome: "resurrected" },
                ]}
              />
            );
          });

          // Open run A's redact form, type a valid field, and submit (the request hangs).
          const redactA = container.findByTestId("admin-redact-run-adm-a");
          assert.ok(redactA);
          await clickEl(redactA);
          assert.equal(
            doc.getElementById("admin-redact-panel-run-adm-a")?.getAttribute("data-open"),
            "true"
          );
          const fieldsA = container.findByTestId("admin-redact-fields-input-run-adm-a");
          assert.ok(fieldsA);
          await React.act(async () => {
            setInputValue(fieldsA, "logs");
            await Promise.resolve();
          });
          const formA = container.findByTestId("admin-redact-form-run-adm-a");
          assert.ok(formA);
          await submitForm(formA);

          // Mid-request, switch to run B's redact form.
          const redactB = container.findByTestId("admin-redact-run-adm-b");
          assert.ok(redactB);
          redactB.focus();
          await clickEl(redactB);
          const panelB = doc.getElementById("admin-redact-panel-run-adm-b");
          assert.equal(panelB?.getAttribute("data-open"), "true");
          assert.equal(doc.activeElement, redactB, "run B's trigger holds focus");

          // Run A's redact settles; run B must stay open and keep focus.
          const settleRedact = resolveRedact;
          assert.ok(settleRedact, "run A's hanging POST resolver was captured");
          settleRedact(
            new Response(JSON.stringify({ ok: true, action: "redact" }), { status: 200 })
          );
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
          await React.act(async () => {});
          assert.equal(
            panelB?.getAttribute("data-open"),
            "true",
            "run B's redact form must not be collapsed by run A's completion"
          );
          assert.equal(doc.activeElement, redactB, "focus stays on run B's trigger");
          const reviewA = container.findByTestId("admin-review-confirm-run-adm-a");
          assert.ok(reviewA, "run A's review checkbox is present");
          assert.equal(
            reviewA.checked,
            true,
            "run A is still marked reviewed after its redact settles"
          );
        } finally {
          await React.act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not surface a stale failed redact in a newer run's form and announces the run-scoped failure once", async () => {
    const originalFetch = globalThis.fetch;
    let resolveRedact: ((res: Response) => void) | null = null;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/admin/runs/run-adm-a" && init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          resolveRedact = resolve;
        });
      }
      if (url === "/api/admin/runs") {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, runs: [] }), { status: 200 })
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    }) as typeof fetch;

    try {
      await withMountedDom(async ({ doc, clickEl, setInputValue, submitForm }) => {
        const container = doc.createElement("div");
        doc.body.appendChild(container);
        const root = createRoot(container as unknown as HTMLElement);
        const politeAnnouncements: string[] = [];
        // Record every raw polite dispatch without deduplication so duplicate
        // announcements with identical text are always caught.
        let trackingAnnouncements = false;
        const unsubscribe = subscribeAnnouncements((payload) => {
          if (trackingAnnouncements && payload.politeness === "polite") {
            politeAnnouncements.push(payload.message);
          }
        });

        try {
          await React.act(async () => {
            root.render(
              <AriaAnnouncerProvider>
                <AriaAnnouncer />
                <AdminDashboard
                  authenticated
                  actor={{ id: "owner", role: "owner" }}
                  inviteCodes={[]}
                  activeRunCount={0}
                  queuedRunCount={0}
                  runs={[
                    { runId: "run-adm-a", repository: "owner/a", phase: "done", outcome: "resurrected" },
                    { runId: "run-adm-b", repository: "owner/b", phase: "done", outcome: "resurrected" },
                  ]}
                />
              </AriaAnnouncerProvider>
            );
          });

          // Open run A's redact form, type a valid field, and submit (the request hangs).
          const redactA = container.findByTestId("admin-redact-run-adm-a");
          assert.ok(redactA);
          await clickEl(redactA);
          const fieldsA = container.findByTestId("admin-redact-fields-input-run-adm-a");
          assert.ok(fieldsA);
          await React.act(async () => {
            setInputValue(fieldsA, "logs");
            await Promise.resolve();
          });
          const formA = container.findByTestId("admin-redact-form-run-adm-a");
          assert.ok(formA);
          await submitForm(formA);

          // Mid-request, switch to run B's redact form.
          const redactB = container.findByTestId("admin-redact-run-adm-b");
          assert.ok(redactB);
          await clickEl(redactB);
          assert.equal(
            doc.getElementById("admin-redact-panel-run-adm-b")?.getAttribute("data-open"),
            "true"
          );

          // Count only what the settle dispatches, without any deduplication.
          trackingAnnouncements = true;

          // Run A's redact fails while run B's form is the open one.
          const settleRedact = resolveRedact;
          assert.ok(settleRedact, "run A's hanging POST resolver was captured");
          settleRedact(
            new Response(JSON.stringify({ ok: false, message: "redaction failed" }), {
              status: 500,
            })
          );
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
          await React.act(async () => {});
          await waitMs(25);

          assert.equal(
            container.findByTestId("admin-redact-error-run-adm-b"),
            null,
            "run B's redact form must not show run A's failure"
          );
          const scoped = "Run run-adm-a: redaction failed";
          const runActionError = container.findByTestId("admin-run-action-error");
          assert.ok(runActionError, "the section banner surfaces the stale failure");
          assert.equal(runActionError.textContent, scoped);
          assert.equal(
            runActionError.getAttribute("role"),
            null,
            "the section banner carries no role so it does not double-announce"
          );
          assert.deepEqual(
            politeAnnouncements,
            [scoped],
            "the stale failure is dispatched once with the run-scoped text"
          );
        } finally {
          unsubscribe();
          await React.act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not close a reopened redact form when an earlier request for the same run settles", async () => {
    const originalFetch = globalThis.fetch;
    let resolveRedact: ((res: Response) => void) | null = null;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/admin/runs/run-adm-a" && init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          resolveRedact = resolve;
        });
      }
      if (url === "/api/admin/runs") {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, runs: [] }), { status: 200 })
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    }) as typeof fetch;

    try {
      await withMountedDom(async ({ doc, clickEl, setInputValue, submitForm }) => {
        const container = doc.createElement("div");
        doc.body.appendChild(container);
        const root = createRoot(container as unknown as HTMLElement);

        try {
          await React.act(async () => {
            root.render(
              <AdminDashboard
                authenticated
                actor={{ id: "owner", role: "owner" }}
                inviteCodes={[]}
                activeRunCount={0}
                queuedRunCount={0}
                runs={[
                  { runId: "run-adm-a", repository: "owner/a", phase: "done", outcome: "resurrected" },
                ]}
              />
            );
          });

          const redactA = container.findByTestId("admin-redact-run-adm-a");
          assert.ok(redactA);
          await clickEl(redactA);
          const fieldsA = container.findByTestId("admin-redact-fields-input-run-adm-a");
          assert.ok(fieldsA);
          await React.act(async () => {
            setInputValue(fieldsA, "logs");
            await Promise.resolve();
          });
          const formA = container.findByTestId("admin-redact-form-run-adm-a");
          assert.ok(formA);
          await submitForm(formA);

          // Collapse the form, then reopen the SAME run while the request hangs.
          const cancelA = container.findByTestId("admin-redact-cancel-run-adm-a");
          assert.ok(cancelA);
          await clickEl(cancelA);
          assert.equal(
            doc.getElementById("admin-redact-panel-run-adm-a")?.getAttribute("data-open"),
            "false"
          );
          await clickEl(redactA);
          const panelA = doc.getElementById("admin-redact-panel-run-adm-a");
          assert.equal(panelA?.getAttribute("data-open"), "true");

          // The earlier request settles; the reopened form for the same run must
          // not be closed by it (its per-open session differs).
          const settleRedact = resolveRedact;
          assert.ok(settleRedact, "run A's hanging POST resolver was captured");
          settleRedact(
            new Response(JSON.stringify({ ok: true, action: "redact" }), { status: 200 })
          );
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
          await React.act(async () => {});
          const reviewCheckboxA = container.findByTestId(
            "admin-review-confirm-run-adm-a"
          ) as unknown as { checked?: boolean } | null;
          assert.equal(
            reviewCheckboxA?.checked,
            true,
            "run A's earlier redact success still marks run A as reviewed"
          );
          assert.equal(
            panelA?.getAttribute("data-open"),
            "true",
            "a reopened form for the same run must not be closed by the earlier request"
          );
        } finally {
          await React.act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("discards a confirm that settles after the dialog is closed and reopened", async () => {
    await withMountedDom(async ({ doc, setInputValue, submitForm }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);
      let closeCount = 0;
      let resolveConfirm: ((value: boolean) => void) | null = null;
      let setOpenExternal: (value: boolean) => void = () => {};

      function Wrapper() {
        const [open, setOpen] = React.useState(true);
        setOpenExternal = setOpen;
        return (
          <KillSwitchModal
            open={open}
            activeRunCount={1}
            queuedRunCount={2}
            onClose={() => {
              closeCount += 1;
            }}
            onConfirm={() =>
              new Promise<boolean>((resolve) => {
                resolveConfirm = resolve;
              })
            }
          />
        );
      }

      try {
        await React.act(async () => {
          root.render(<Wrapper />);
        });

        const input = container.findByTestId("kill-switch-confirmation-input");
        const form = container.findByTag("form");
        assert.ok(input && form);
        await React.act(async () => {
          setInputValue(input, "PAUSE 2 QUEUED");
          await Promise.resolve();
        });
        const confirmBtn = container.findByTestId("kill-switch-confirm");
        assert.ok(confirmBtn);
        assert.equal(confirmBtn.disabled, false, "an armed confirm is enabled");
        await submitForm(form);
        assert.equal(confirmBtn.disabled, true, "the confirm is busy while the request is in flight");

        // Close then reopen the dialog while the request hangs.
        await React.act(async () => {
          setOpenExternal(false);
          await Promise.resolve();
        });
        assert.equal(container.findByTestId("kill-switch-modal"), null, "the dialog closes");
        await React.act(async () => {
          setOpenExternal(true);
          await Promise.resolve();
        });
        assert.ok(container.findByTestId("kill-switch-modal"), "the dialog reopens");

        // The stale success must be dropped: no exit animation and no onClose.
        (resolveConfirm as ((value: boolean) => void) | null)?.(true);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await React.act(async () => {});
        await waitMs(25);
        assert.equal(closeCount, 0, "a stale completion must not call onClose");
        assert.ok(
          !container.findByTestId("kill-switch-modal")?.className.includes("is-closing"),
          "a stale completion must not start the exit animation"
        );
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("resets the selected level and typed phrase before closing on a successful confirm", async () => {
    await withMountedDom(async ({ doc, clickEl, setInputValue, submitForm }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);
      let closeCount = 0;
      try {
        await React.act(async () => {
          root.render(
            <KillSwitchModal
              open
              activeRunCount={1}
              queuedRunCount={2}
              onClose={() => {
                closeCount += 1;
              }}
              onConfirm={async () => true}
            />
          );
        });

        const selectHard = container.findByTestId("kill-switch-select-hard_kill");
        assert.ok(selectHard);
        await clickEl(selectHard);
        assert.equal(selectHard.getAttribute("aria-pressed"), "true");

        const input = container.findByTestId("kill-switch-confirmation-input");
        assert.ok(input);
        await React.act(async () => {
          setInputValue(input, "KILL 1 ACTIVE 2 QUEUED");
          await Promise.resolve();
        });

        const form = container.findByTag("form");
        assert.ok(form);
        await submitForm(form);

        assert.equal(input.value, "", "the typed phrase is disarmed after a successful confirm");
        assert.equal(
          selectHard.getAttribute("aria-pressed"),
          "false",
          "the selection resets to the default level"
        );
        assert.ok(
          container.findByTestId("kill-switch-modal")?.className.includes("is-closing"),
          "the modal still plays its exit animation"
        );
        await waitMs(KILL_SWITCH_CLOSE_MS + 40);
        assert.equal(closeCount, 1, "onClose fires once after the exit animation");
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("KillSwitchModal live region says Executing while the confirm is in flight", async () => {
    let resolveConfirm: ((value: boolean) => void) | null = null;
    await withMountedDom(async ({ doc, clickEl, setInputValue, submitForm }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);
      try {
        await React.act(async () => {
          root.render(
            <KillSwitchModal
              open
              activeRunCount={1}
              queuedRunCount={2}
              onClose={() => {}}
              onConfirm={() =>
                new Promise<boolean>((resolve) => {
                  resolveConfirm = resolve;
                })
              }
            />
          );
        });

        const selectHard = container.findByTestId("kill-switch-select-hard_kill");
        const input = container.findByTestId("kill-switch-confirmation-input");
        const phraseLive = container.findByTestId("kill-switch-phrase-live");
        const form = container.findByTag("form");
        assert.ok(selectHard && input && phraseLive && form);

        await clickEl(selectHard);
        await React.act(async () => {
          setInputValue(input, "KILL 1 ACTIVE 2 QUEUED");
          await Promise.resolve();
        });
        assert.ok(
          phraseLive.textContent.includes("enabled"),
          "an armed phrase announces Execute is enabled before submit"
        );

        await submitForm(form);
        assert.equal(
          phraseLive.textContent,
          "Executing Hard kill...",
          "while confirming the live region says Executing, not that Execute is enabled"
        );

        const settleConfirm = resolveConfirm;
        assert.ok(settleConfirm, "the confirm resolver was captured");
        await React.act(async () => {
          settleConfirm(true);
          await Promise.resolve();
        });
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });

});

// ---------------------------------------------------------------------------
// 9. Static redline checks across all owned components
// ---------------------------------------------------------------------------

describe("Owned components comply with redline policies", () => {
  const ownedComponents = [
    "ReliquaryView",
    "ReliquaryBeforeAfterTable",
    "ReliquaryDiffViewer",
    "ReliquaryArtifactDownloads",
    "OpenInKiroHandoff",
    "HistoryList",
    "BuiltWithKiroView",
    "BuiltWithKiroEvidence",
    "AdminDashboard",
    "KillSwitchModal",
  ];

  const forbiddenToolRe = new RegExp(
    `\\b(${[
      "cl" + "ine",
      "a" + "gy",
      "Claude " + "Code",
      "Code" + "Rabbit",
      "PR-" + "Agent",
      "W" + "P-[A-Z0-9-]+",
      "FI" + "ND-[A-Z0-9-]+",
    ].join("|")})\\b`
  );
  const purpleTextRe = /text-(?:violet|purple)-\d+|text-\[var\(--spectral-violet\)\]|text-\[var\(--kiro-purple/;
  const smallTextRe = /text-\[(?:[0-9]|10|11)px\]/;

  it("contains zero forbidden strings, zero purple text on dark surfaces, and zero sub-12px font sizes", () => {
    for (const name of ownedComponents) {
      const src = readComponent(name);
      assert.equal(forbiddenToolRe.test(src), false, `${name} must not contain forbidden strings`);
      assert.equal(
        purpleTextRe.test(src),
        false,
        `${name} must not use purple text classes`
      );
      assert.equal(smallTextRe.test(src), false, `${name} must not use sub-12px text classes`);
    }
  });
});

// ---------------------------------------------------------------------------
// 10. WCAG 2.5.3 Label in Name: aria-label includes visible text in all states
// ---------------------------------------------------------------------------

describe("WCAG 2.5.3 label-content-name-mismatch across UX4 copy and action buttons", () => {
  function assertVisibleLabelContainedInAriaLabel(
    btn: { textContent: string; getAttribute(name: string): string | null },
    context: string
  ) {
    const aria = btn.getAttribute("aria-label");
    if (!aria) return;
    const visible = btn.textContent.trim().toLowerCase();
    assert.ok(visible.length > 0, `${context}: visible text should be non-empty`);
    assert.ok(
      aria.toLowerCase().includes(visible),
      `${context}: aria-label "${aria}" must contain visible text "${btn.textContent.trim()}"`
    );
  }

  it("SSR markup satisfies WCAG 2.5.3 on all buttons with aria-label", () => {
    const htmlSnippets = [
      render(
        <ReliquaryBeforeAfterTable
          installBefore={{ status: "failed", exitCode: 1, output: "install failed" }}
          installAfter={{ status: "passed", exitCode: 0, output: "ok" }}
        />
      ),
      render(<ReliquaryDiffViewer diff={"diff --git a/a.js b/a.js\n@@ -1 +1 @@\n-x\n+y"} />),
      render(
        <ReliquaryArtifactDownloads
          runId="r1"
          artifacts={[{ id: "p", name: "Patch", fileName: "all.patch", kind: "patch", sha256: "abc123" }]}
        />
      ),
      render(<OpenInKiroHandoff owner="o" repo="r" baseSha="abc" runId="r1" />),
      render(
        <BuiltWithKiroEvidence
          build={{
            schemaVersion: "v1",
            generatedFromSha: "abc",
            specs: [],
            steering: [],
            hooks: [],
            agents: [],
            commitLinks: [{ sha: "abcdef123456", shortSha: "abcdef1", subject: "fix", refs: "" }],
          }}
          recentRuns={[]}
        />
      ),
      render(<AdminDashboard authenticated={false} />),
    ];

    const buttonRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/g;
    let checked = 0;
    for (const html of htmlSnippets) {
      for (const match of html.matchAll(buttonRe)) {
        const attrs = match[1];
        const ariaMatch = attrs.match(/aria-label="([^"]*)"/);
        if (!ariaMatch) continue;
        const visible = match[2].replace(/<[^>]+>/g, "").trim();
        checked += 1;
        assert.ok(
          ariaMatch[1].toLowerCase().includes(visible.toLowerCase()),
          `Button aria-label "${ariaMatch[1]}" must include visible text "${visible}"`
        );
      }
    }
    assert.ok(checked >= 7, `expected at least 7 aria-labeled buttons checked, got ${checked}`);
  });

  it("dynamic Copied and Copy failed states keep aria-label aligned with visible text", async () => {
    await withMountedDom(async ({ doc, clickEl }) => {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container as unknown as HTMLElement);

      try {
        await React.act(async () => {
          root.render(
            <div>
              <ReliquaryDiffViewer diff={"diff --git a/a.js b/a.js\n@@ -1 +1 @@\n-x\n+y"} />
              <ReliquaryArtifactDownloads
                runId="r1"
                artifacts={[{ id: "p", name: "Patch", fileName: "all.patch", kind: "patch", sha256: "abc123" }]}
              />
              <OpenInKiroHandoff owner="o" repo="r" baseSha="abc" runId="r1" />
              <BuiltWithKiroEvidence
                build={{
                  schemaVersion: "v1",
                  generatedFromSha: "abc",
                  specs: [],
                  steering: [],
                  hooks: [],
                  agents: [],
                  commitLinks: [{ sha: "abcdef123456", shortSha: "abcdef1", subject: "fix", refs: "" }],
                }}
                recentRuns={[]}
              />
            </div>
          );
        });

        const buttonIds = [
          "copy-diff-button",
          "copy-sha-p",
          "open-in-kiro-copy",
          "copy-commit-sha-abcdef1",
        ];

        // Idle + Copied states
        for (const id of buttonIds) {
          const btn = container.findByTestId(id);
          assert.ok(btn, `button ${id} should render`);
          assertVisibleLabelContainedInAriaLabel(btn, `${id} (idle)`);
          await clickEl(btn);
          assert.equal(btn.getAttribute("data-copy-status"), "copied");
          assertVisibleLabelContainedInAriaLabel(btn, `${id} (copied)`);
        }

        // Copy failed state when clipboard rejects
        Object.defineProperty(globalThis, "navigator", {
          configurable: true,
          value: {
            clipboard: {
              writeText: async () => {
                throw new Error("denied");
              },
            },
          },
        });

        for (const id of buttonIds) {
          const btn = container.findByTestId(id);
          assert.ok(btn);
          await clickEl(btn);
          assert.equal(btn.getAttribute("data-copy-status"), "failed");
          assertVisibleLabelContainedInAriaLabel(btn, `${id} (failed)`);
        }
      } finally {
        await React.act(async () => {
          root.unmount();
        });
      }
    });
  });
});
