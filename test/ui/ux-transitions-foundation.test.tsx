import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CryptNav, stageTransitionTypes, brandTransitionTypes } from "@/components/ui/CryptNav";
import { RitualRibbon, linkTransitionTypes } from "@/components/ui/RitualRibbon";
import { RitualStageTransition } from "@/components/ui/RitualStageTransition";
import { SealBadge } from "@/components/ui/SealBadge";
import {
  GlossProvider,
  GlossedTerm,
  resolveGlossActivation,
  prefersReducedMotion,
} from "@/components/GlossedTerm";

const ROOT = process.cwd();

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function render(el: React.ReactElement): string {
  return renderToStaticMarkup(el);
}

// The ten routed pages that must opt into the stage transition wrapper.
const STAGE_PAGES = [
  "app/page.tsx",
  "app/tomb/[owner]/[repo]/page.tsx",
  "app/runs/[runId]/page.tsx",
  "app/runs/[runId]/pact/page.tsx",
  "app/runs/[runId]/legion/page.tsx",
  "app/runs/[runId]/relic/page.tsx",
  "app/history/page.tsx",
  "app/replay/[runId]/page.tsx",
  "app/built-with-kiro/page.tsx",
  "app/admin/page.tsx",
] as const;

describe("RitualStageTransition stage wrapper", () => {
  it("is referenced by all ten routed page.tsx files", () => {
    for (const rel of STAGE_PAGES) {
      const src = read(rel);
      assert.ok(
        src.includes("RitualStageTransition"),
        `${rel} must reference RitualStageTransition`
      );
      assert.ok(
        /<RitualStageTransition>/.test(src),
        `${rel} must wrap its <main> in <RitualStageTransition>`
      );
      assert.ok(
        /<\/RitualStageTransition>/.test(src),
        `${rel} must close </RitualStageTransition>`
      );
      // Order matters: the wrapper opens before <main and closes after </main>,
      // so the whole page is inside the View Transition boundary.
      const openIdx = src.indexOf("<RitualStageTransition>");
      const mainOpenIdx = src.indexOf("<main");
      const mainCloseIdx = src.indexOf("</main>");
      const closeIdx = src.indexOf("</RitualStageTransition>");
      assert.ok(
        openIdx >= 0 && mainOpenIdx > openIdx,
        `${rel} must open <RitualStageTransition> before <main`
      );
      assert.ok(
        mainCloseIdx > mainOpenIdx && closeIdx > mainCloseIdx,
        `${rel} must close </main> before </RitualStageTransition>`
      );
    }
  });

  it("resolves React.ViewTransition directly and configures directional classes with a none default", () => {
    const src = read("components/ui/RitualStageTransition.tsx");
    assert.ok(src.includes("ViewTransition"), "must use the React ViewTransition");
    assert.ok(src.includes("ritual-forward"), "must declare ritual-forward class");
    assert.ok(src.includes("ritual-back"), "must declare ritual-back class");
    assert.ok(/default:\s*"none"/.test(src), "must default to the none class");
    assert.ok(/enter=\{/.test(src), "must pass an enter class map");
    assert.ok(/exit=\{/.test(src), "must pass an exit class map");
    assert.ok(
      /React as[\s\S]*?\)\.ViewTransition/.test(src),
      "must resolve ViewTransition directly from the React namespace"
    );
    assert.ok(
      !/if\s*\(\s*!ViewTransition/.test(src),
      "must not carry an unreachable ViewTransition fallback branch"
    );
  });

  it("never wraps the root layout", () => {
    const layout = read("app/layout.tsx");
    assert.ok(
      !layout.includes("RitualStageTransition"),
      "app/layout.tsx must not use RitualStageTransition"
    );
  });

  it("actually renders its children with no extra DOM wrapper", () => {
    const html = render(
      <RitualStageTransition>
        <main>
          <h1>Hi</h1>
        </main>
      </RitualStageTransition>
    );
    // Whether the ViewTransition symbol is present or the fragment fallback is
    // used, the rendered markup must be exactly the children — proving the
    // wrapper renders (not a string match) and never injects a wrapper element.
    assert.equal(html, "<main><h1>Hi</h1></main>");
  });
});

describe("CryptNav anchored sticky header + directional links", () => {
  it("renders a stable view-transition-name:crypt-nav anchor", () => {
    const html = render(<CryptNav currentPath="/runs/run-1/pact" runId="run-1" />);
    assert.ok(
      html.includes("view-transition-name:crypt-nav"),
      "header must pin view-transition-name:crypt-nav"
    );
    assert.ok(html.includes('data-ui-element="crypt-nav"'));
  });

  it("computes directional transitionTypes for pipeline and utility links", () => {
    const src = read("components/ui/CryptNav.tsx");
    assert.ok(src.includes("transitionTypes"), "must pass transitionTypes to links");
    assert.ok(src.includes("ritual-back"), "must use ritual-back direction");
    assert.ok(src.includes("ritual-forward"), "must use ritual-forward direction");
    assert.ok(
      /idx\s*<\s*activeIndex/.test(src),
      "must derive back direction from idx < activeIndex"
    );
    assert.ok(src.includes("data-nav-stage"));
    assert.ok(src.includes("data-nav-link"));
  });

  it("renders real stage + utility link markup for the active stage", () => {
    const html = render(<CryptNav currentPath="/runs/run-1/pact" runId="run-1" />);
    // The Gate stage is always reachable, so it renders as a real <a href>.
    assert.ok(
      /<a[^>]*data-nav-stage="gate"/.test(html),
      "the Gate stage renders as a real anchor"
    );
    assert.ok(html.includes('data-nav-stage="pact"'), "the active Pact marker renders");
    assert.ok(html.includes('aria-current="step"'), "the active stage is a step");
    assert.ok(html.includes('data-nav-link="history"'), "History utility link renders");
    assert.ok(
      html.includes('data-nav-link="built-with-kiro"'),
      "Built with Kiro utility link renders"
    );
  });
});

describe("RitualRibbon directional links preserve contract", () => {
  it("keeps aria-current / aria-disabled and station data with transitionTypes", () => {
    const html = render(
      <RitualRibbon
        currentStation="pact"
        reachableStations={["gate", "tomb", "pact"]}
        hrefs={{
          gate: "/",
          tomb: "/tomb/acme/repo?run=run-1",
          pact: "/runs/run-1/pact",
        }}
        lockedReasons={{
          legion: "Approve the Pact first.",
          relic: "Opens at final check.",
        }}
      />
    );

    for (const key of ["gate", "tomb", "pact", "legion", "relic"]) {
      assert.ok(html.includes(`data-station="${key}"`), `expected station ${key}`);
    }
    assert.ok(html.includes('aria-current="step"'), "current station is a step");
    assert.ok(html.includes('aria-disabled="true"'), "locked stations stay disabled");
    assert.ok(
      html.includes('href="/runs/run-1/pact"'),
      "reachable stations render as real links with their href"
    );

    const src = read("components/ui/RitualRibbon.tsx");
    assert.ok(src.includes("transitionTypes"), "reachable links carry transitionTypes");
    assert.ok(src.includes("ritual-back") && src.includes("ritual-forward"));
  });
});
describe("SealBadge seal lifecycle + stamp", () => {
  it("keeps data-seal-badge, halves and the soft fill on the default badge", () => {
    const html = render(<SealBadge variant="check" size={32} />);
    assert.ok(html.includes('data-seal-badge="check"'));
    assert.ok(html.includes("var(--kiro-purple-soft)"));
    assert.ok(html.includes('aria-hidden="true"'));
    assert.ok(html.includes("half-l"));
    assert.ok(html.includes("half-r"));
  });

  it("applies is-unsealing / is-sealing from sealState", () => {
    const unsealing = render(<SealBadge sealState="unsealing" />);
    assert.ok(unsealing.includes("is-unsealing"));
    assert.ok(unsealing.includes("crypt-seal"));
    assert.ok(unsealing.includes('data-seal-badge="check"'));

    const sealing = render(<SealBadge sealState="sealing" />);
    assert.ok(sealing.includes("is-sealing"));
  });

  it("applies the is-pressing stamp when stamp is true", () => {
    const html = render(<SealBadge stamp />);
    assert.ok(html.includes("is-pressing"));
    assert.ok(html.includes("crypt-stamp"));
    assert.ok(html.includes('data-seal-badge="check"'));
  });

  it("keeps the accessible title contract", () => {
    const titled = render(<SealBadge variant="shield" title="Seal verified" />);
    assert.ok(!titled.includes('aria-hidden="true"'));
    assert.ok(titled.includes('role="img"'));
    assert.ok(titled.includes('aria-label="Seal verified"'));
  });
});

describe("GlossedTerm SSR popover contract", () => {
  it("renders exactly one abbr and one span for a repeated term", () => {
    const html = render(
      <GlossProvider>
        <GlossedTerm term="Grimoire" />
        <GlossedTerm term="Grimoire" />
      </GlossProvider>
    );
    const abbrCount = (html.match(/<abbr/g) ?? []).length;
    const spanCount = (html.match(/<span/g) ?? []).length;
    assert.equal(abbrCount, 1, "exactly one <abbr> during SSR");
    assert.equal(spanCount, 1, "exactly one <span> during SSR (no popover)");
    assert.ok(html.includes('data-glossed-term="Grimoire"'));
    assert.ok(!html.includes('role="tooltip"'), "popover must not render during SSR");
  });

  it("keeps data-glossed-term, title and tabIndex on first appearance", () => {
    const html = render(<GlossedTerm term="Necromancer" />);
    assert.ok(html.includes("<abbr"));
    assert.ok(html.includes('data-glossed-term="Necromancer"'));
    assert.ok(html.includes("title="));
    assert.ok(html.includes('tabindex="0"'));
  });

  it("renders the open popover as an inline span tooltip (never a div)", () => {
    const html = render(<GlossedTerm term="Grimoire" defaultOpen />);
    assert.ok(html.includes("<abbr"), "first appearance keeps the abbr");
    assert.ok(html.includes('data-glossed-term="Grimoire"'));
    assert.ok(html.includes('role="tooltip"'), "the open state renders the tooltip");
    assert.ok(html.includes("<span"), "the tooltip is a <span>");
    assert.ok(!html.includes("<div"), "the popover must never render a <div>");
    // The tooltip <span> is a *sibling* of the trigger abbr inside the shared
    // hover wrapper <span>, so an open first-appearance render has two <span>s:
    // the wrapper and the tooltip.
    const spanCount = (html.match(/<span/g) ?? []).length;
    assert.equal(spanCount, 2, "the hover wrapper + the tooltip <span> when open");

    // Rendered ARIA wiring (asserted on markup, not a source grep): the term is an
    // expanded disclosure whose aria-describedby points at the tooltip's own id.
    assert.ok(
      html.includes('aria-expanded="true"'),
      "open term reports aria-expanded=true"
    );
    const idMatch = html.match(/id="(gloss-tooltip-[^"]+)"/);
    assert.ok(idMatch, "the tooltip carries a gloss-tooltip id");
    assert.ok(
      html.includes(`aria-describedby="${idMatch![1]}"`),
      "abbr aria-describedby references the rendered tooltip id"
    );
  });

  it("never emits pt-1/pb-1 on the anchor wrapper (opening the popover cannot change line height)", () => {
    // The wrapper in the open + closed states must be byte-for-byte identical:
    // toggling the popover must never add a vertical bridge that shifts layout.
    const openHtml = render(<GlossedTerm term="Grimoire" defaultOpen />);
    const closedHtml = render(<GlossedTerm term="Grimoire" />);
    const openWrapper = openHtml.match(/<span class="([^"]*)"/);
    const closedWrapper = closedHtml.match(/<span class="([^"]*)"/);
    assert.ok(openWrapper && closedWrapper, "the hover wrapper span renders in both states");

    for (const cls of [openWrapper![1], closedWrapper![1]]) {
      assert.ok(!/\bpt-1\b/.test(cls), "the wrapper must never add pt-1");
      assert.ok(!/\bpb-1\b/.test(cls), "the wrapper must never add pb-1");
    }
    assert.equal(
      openWrapper![1],
      closedWrapper![1],
      "the wrapper className is identical whether open or closed"
    );
    assert.ok(/\brelative\b/.test(openWrapper![1]), "wrapper stays relative");
    assert.ok(/\binline\b/.test(openWrapper![1]), "wrapper stays inline");
  });

  it("gives each showOnce={false} term a unique tooltip id", () => {
    const html = render(
      <GlossProvider>
        <GlossedTerm term="Grimoire" showOnce={false} defaultOpen />
        <GlossedTerm term="Grimoire" showOnce={false} defaultOpen />
      </GlossProvider>
    );
    const ids = Array.from(html.matchAll(/id="(gloss-tooltip-[^"]+)"/g)).map(
      (m) => m[1]
    );
    assert.equal(ids.length, 2, "both open terms render a tooltip id");
    assert.notEqual(ids[0], ids[1], "tooltip ids must be unique per instance");
  });

  it("defaults to closed so SSR renders the hover wrapper but never a tooltip", () => {
    const html = render(<GlossedTerm term="Grimoire" />);
    assert.ok(!html.includes('role="tooltip"'), "no tooltip during SSR by default");
    const spanCount = (html.match(/<span/g) ?? []).length;
    assert.equal(
      spanCount,
      1,
      "a closed term renders just the shared hover wrapper <span>"
    );
    assert.equal(
      (html.match(/<abbr/g) ?? []).length,
      1,
      "a closed term still renders the single <abbr> trigger"
    );
  });
});

describe("directional transitionTypes (behavioral, not source-grep)", () => {
  it("CryptNav: back when the target stage precedes the active one, forward otherwise", () => {
    // Pipeline indices: gate 0, tomb 1, pact 2, legion 3, relic 4. Active = pact (2).
    assert.deepEqual(stageTransitionTypes(0, 2, "gate"), ["ritual-back"]);
    assert.deepEqual(stageTransitionTypes(1, 2, "tomb"), ["ritual-back"]);
    assert.deepEqual(stageTransitionTypes(3, 2, "legion"), ["ritual-forward"]);
    assert.deepEqual(stageTransitionTypes(4, 2, "relic"), ["ritual-forward"]);
    // No active pipeline stage (utility page): Gate is a back move, the rest forward.
    assert.deepEqual(stageTransitionTypes(0, -1, "gate"), ["ritual-back"]);
    assert.deepEqual(stageTransitionTypes(2, -1, "pact"), ["ritual-forward"]);
  });

  it("CryptNav: the brand link is a back move unless we are already on the Gate", () => {
    assert.equal(brandTransitionTypes("gate"), undefined);
    assert.deepEqual(brandTransitionTypes("pact"), ["ritual-back"]);
    assert.deepEqual(brandTransitionTypes("history"), ["ritual-back"]);
    assert.deepEqual(brandTransitionTypes("relic"), ["ritual-back"]);
  });

  it("RitualRibbon: back when the station precedes the current one, forward otherwise", () => {
    // Current = pact (index 2).
    assert.deepEqual(linkTransitionTypes(0, 2), ["ritual-back"]);
    assert.deepEqual(linkTransitionTypes(1, 2), ["ritual-back"]);
    assert.deepEqual(linkTransitionTypes(2, 2), ["ritual-forward"]);
    assert.deepEqual(linkTransitionTypes(3, 2), ["ritual-forward"]);
    // No known current station: every link moves forward.
    assert.deepEqual(linkTransitionTypes(0, -1), ["ritual-forward"]);
  });
});

describe("GlossedTerm interaction logic (behavioral)", () => {
  it("Enter/Space toggle the disclosure, Escape closes, other keys are inert", () => {
    assert.equal(resolveGlossActivation("Enter"), "toggle");
    assert.equal(resolveGlossActivation(" "), "toggle");
    assert.equal(resolveGlossActivation("Escape"), "close");
    assert.equal(resolveGlossActivation("a"), "none");
    assert.equal(resolveGlossActivation("Tab"), "none");
  });

  it("reduced motion is honoured from the OS or the app toggle (immediate close)", () => {
    assert.equal(prefersReducedMotion(true, false), true);
    assert.equal(prefersReducedMotion(false, true), true);
    assert.equal(prefersReducedMotion(true, true), true);
    assert.equal(prefersReducedMotion(false, false), false);
  });

  it("the open term is a disclosure: aria-expanded + aria-controls + aria-describedby all target the tooltip", () => {
    const html = render(<GlossedTerm term="Grimoire" defaultOpen />);
    assert.ok(html.includes('role="button"'), "the trigger keeps the disclosure button role");
    assert.ok(html.includes('aria-expanded="true"'), "open term reports aria-expanded=true");
    const idMatch = html.match(/id="(gloss-tooltip-[^"]+)"/);
    assert.ok(idMatch, "the tooltip carries a gloss-tooltip id");
    const id = idMatch![1];
    assert.ok(html.includes(`aria-controls="${id}"`), "aria-controls references the tooltip id");
    assert.ok(
      html.includes(`aria-describedby="${id}"`),
      "aria-describedby references the tooltip id"
    );
  });

  it("the closed term keeps a native title for SSR a11y and omits aria-controls", () => {
    const html = render(<GlossedTerm term="Necromancer" />);
    assert.ok(html.includes("title="), "closed term keeps a native title for SSR a11y");
    assert.ok(!html.includes("aria-controls="), "no aria-controls while the popover is closed");
    assert.ok(!html.includes('role="tooltip"'), "no tooltip while closed");
  });
});

// ---------------------------------------------------------------------------
// Mounted React 19 DOM regression: a hover/focus-opened gloss popover must not
// be snapped shut by the click that lands in the same pointer/touch gesture.
// ---------------------------------------------------------------------------

interface GlossFakeEvent {
  type: string;
  key?: string;
  target: unknown;
  currentTarget: unknown;
  relatedTarget?: unknown;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

/**
 * Minimal DOM good enough for react-dom/client's createRoot plus the
 * mouseover/click/keydown/pointerdown events GlossedTerm reacts to. Mirrors the
 * harness in test/ui/ux-gate-pact.test.tsx (no jsdom dependency).
 */
function createGlossDomEnv() {
  type Listener = (ev: GlossFakeEvent) => void;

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
        .map((c) =>
          "textContent" in c ? (c as { textContent: string }).textContent : ""
        )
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
    dispatchEvent(ev: GlossFakeEvent): boolean {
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
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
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
    getElementById(id: string): FakeElement | null {
      return this.documentElement.getElementById(id);
    }
    dispatchEvent(ev: GlossFakeEvent): boolean {
      for (const fn of [...(this.listeners.get(ev.type) ?? [])]) {
        fn(ev);
      }
      return !ev.defaultPrevented;
    }
  }

  interface FakeWindow {
    document: FakeDocument;
    HTMLElement: unknown;
    HTMLIFrameElement: unknown;
    location: { protocol: string };
    innerWidth: number;
    innerHeight: number;
    getSelection: () => null;
    top?: FakeWindow;
    self?: FakeWindow;
    addEventListener(type: string, fn: Listener): void;
    removeEventListener(type: string, fn: Listener): void;
  }

  const doc = new FakeDocument();
  const winListeners = new Map<string, Set<Listener>>();
  const win: FakeWindow = {
    document: doc,
    HTMLElement: FakeElement,
    HTMLIFrameElement: class {},
    location: { protocol: "https:" },
    innerWidth: 1024,
    innerHeight: 768,
    getSelection: () => null,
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
  };
  win.top = win;
  win.self = win;
  doc.defaultView = win;

  function makeEvent(
    type: string,
    target: unknown,
    opts: { key?: string; relatedTarget?: unknown } = {}
  ): GlossFakeEvent {
    return {
      type,
      key: opts.key,
      target,
      currentTarget: target,
      relatedTarget: opts.relatedTarget,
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

  // GlossedTerm's hover handlers use `relatedTarget instanceof Node` to decide
  // whether the pointer merely moved within the term/tooltip pair. Provide the
  // fake node class as the process-global `Node` so that check resolves here the
  // same way it does against the browser's real Node.
  Object.defineProperty(globalThis, "Node", {
    configurable: true,
    value: FakeNode,
  });

  return { doc, win, makeEvent, FakeNode };
}

describe("GlossedTerm mounted interaction (React 19 createRoot)", () => {
  it("keeps the popover open when the click lands in the same gesture that hover/focus opened it, toggles on the next click, and closes on Escape", async () => {
    const { doc, win, makeEvent } = createGlossDomEnv();
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prevActEnv = Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT"
    );

    Object.defineProperty(globalThis, "window", { configurable: true, value: win });
    Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { userAgent: "node" },
    });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      configurable: true,
      value: true,
    });

    let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
    let mounted = false;

    try {
      const { createRoot } = await import("react-dom/client");
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      root = createRoot(container as unknown as HTMLElement);

      // Reduced motion keeps every dismissal synchronous: no exit-animation timer
      // can fire outside act() and the aria-expanded assertions stay deterministic.
      doc.documentElement.setAttribute("data-ui-reduced-motion", "true");

      await React.act(async () => {
        root!.render(<GlossedTerm term="Grimoire" />);
      });
      mounted = true;

      const term = container.findByAttribute("data-glossed-term", "Grimoire");
      assert.ok(term, "the glossed term must render");

      // Closed to start.
      assert.equal(term.getAttribute("aria-expanded"), "false");
      assert.equal(term.findByAttribute("role", "tooltip"), null, "no popover while closed");
      assert.equal(
        doc.body.findByAttribute("role", "tooltip"),
        null,
        "no body-portaled tooltip while closed"
      );

      // 1. Entering the term (React drives onMouseEnter from the native mouseover
      //    event) opens the popover; the click that follows in the same gesture
      //    must NOT snap it shut.
      await React.act(async () => {
        term.dispatchEvent(makeEvent("mouseover", term));
      });
      assert.equal(term.getAttribute("aria-expanded"), "true", "hover opens the popover");
      assert.ok(
        doc.body.findByAttribute("role", "tooltip"),
        "the open tooltip portals into document.body"
      );
      assert.equal(
        term.findByAttribute("role", "tooltip"),
        null,
        "the tooltip is never nested inside the term subtree"
      );

      await React.act(async () => {
        term.dispatchEvent(makeEvent("click", term));
      });
      assert.equal(
        term.getAttribute("aria-expanded"),
        "true",
        "the first click after a hover-opened popover must keep it open"
      );

      // 2. A second, explicit click toggles it shut.
      await React.act(async () => {
        term.dispatchEvent(makeEvent("click", term));
      });
      assert.equal(
        term.getAttribute("aria-expanded"),
        "false",
        "a second explicit click toggles the popover shut"
      );

      // 3. A click while closed opens it again, then Escape closes it cleanly.
      await React.act(async () => {
        term.dispatchEvent(makeEvent("click", term));
      });
      assert.equal(
        term.getAttribute("aria-expanded"),
        "true",
        "a click on a closed term opens it"
      );

      await React.act(async () => {
        term.dispatchEvent(makeEvent("keydown", term, { key: "Escape" }));
      });
      assert.equal(term.getAttribute("aria-expanded"), "false", "Escape closes the popover");
      assert.equal(
        doc.body.findByAttribute("role", "tooltip"),
        null,
        "Escape unmounts the body-portaled tooltip"
      );

      // 4. The focus path (React drives onFocus from the native focusin event)
      //    opens the popover, and a same-gesture click keeps it open too.
      await React.act(async () => {
        term.dispatchEvent(makeEvent("focusin", term));
      });
      assert.equal(term.getAttribute("aria-expanded"), "true", "focus opens the popover");
      await React.act(async () => {
        term.dispatchEvent(makeEvent("click", term));
      });
      assert.equal(
        term.getAttribute("aria-expanded"),
        "true",
        "the first click after a focus-opened popover must keep it open"
      );
    } finally {
      if (mounted && root) {
        await React.act(async () => {
          root!.unmount();
        });
      }
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
      else Reflect.deleteProperty(globalThis, "document");
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
      if (prevActEnv) {
        Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", prevActEnv);
      } else {
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      }
    }
  });

  it("renders the open tooltip into document.body as a fixed, viewport-clamped element", async () => {
    const { doc, win } = createGlossDomEnv();
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prevActEnv = Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT"
    );

    Object.defineProperty(globalThis, "window", { configurable: true, value: win });
    Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { userAgent: "node" },
    });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      configurable: true,
      value: true,
    });

    let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
    let mounted = false;

    try {
      const { createRoot } = await import("react-dom/client");
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      root = createRoot(container as unknown as HTMLElement);
      doc.documentElement.setAttribute("data-ui-reduced-motion", "true");

      await React.act(async () => {
        root!.render(<GlossedTerm term="Grimoire" defaultOpen />);
      });
      mounted = true;

      // The tooltip escapes the term's own subtree into <body>.
      assert.equal(
        container.findByAttribute("role", "tooltip"),
        null,
        "tooltip must not render inside the anchor container"
      );
      const tip = doc.body.findByAttribute("role", "tooltip");
      assert.ok(tip, "the open tooltip portals into document.body");

      // position: fixed + top-layer clamp classes.
      const cls = tip!.getAttribute("class") ?? "";
      assert.ok(cls.includes("fixed"), "the tooltip uses position: fixed");
      assert.ok(cls.includes("z-[100]"), "the tooltip sits in the top layer");

      // Viewport-clamped coordinates: the fake DOM reports zeroed rects, so the
      // engine places the tooltip 6px below the anchor, clamped to the 8px left
      // margin, with a 320px max width.
      assert.equal(tip!.style.top, "6px", "top clamps just below the anchor");
      assert.equal(tip!.style.left, "8px", "left clamps to the 8px margin");
      assert.equal(tip!.style.maxWidth, "320px", "max width clamps to 320px");
    } finally {
      if (mounted && root) {
        await React.act(async () => {
          root!.unmount();
        });
      }
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
      else Reflect.deleteProperty(globalThis, "document");
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
      if (prevActEnv) {
        Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", prevActEnv);
      } else {
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      }
    }
  });

  it("separates hover from focus: a trigger mouseleave keeps a focused popover open and blur closes it only once hover is gone", async () => {
    const { doc, win, makeEvent } = createGlossDomEnv();
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prevActEnv = Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT"
    );

    Object.defineProperty(globalThis, "window", { configurable: true, value: win });
    Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { userAgent: "node" },
    });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      configurable: true,
      value: true,
    });

    let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
    let mounted = false;

    try {
      const { createRoot } = await import("react-dom/client");
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      root = createRoot(container as unknown as HTMLElement);

      // Reduced motion keeps every dismissal synchronous so the assertions stay
      // deterministic (no exit-animation timer fires outside act()).
      doc.documentElement.setAttribute("data-ui-reduced-motion", "true");

      await React.act(async () => {
        root!.render(<GlossedTerm term="Necromancer" />);
      });
      mounted = true;

      const term = container.findByAttribute("data-glossed-term", "Necromancer");
      assert.ok(term, "the glossed term must render");
      assert.equal(term.getAttribute("aria-expanded"), "false");

      // Focus opens the popover.
      await React.act(async () => {
        term.dispatchEvent(makeEvent("focusin", term));
      });
      assert.equal(term.getAttribute("aria-expanded"), "true", "focus opens the popover");

      // Hover, then leave the trigger: focus is still held, so it must stay open.
      await React.act(async () => {
        term.dispatchEvent(makeEvent("mouseover", term));
      });
      await React.act(async () => {
        term.dispatchEvent(makeEvent("mouseout", term));
      });
      assert.equal(
        term.getAttribute("aria-expanded"),
        "true",
        "a trigger mouseleave must not close a focused popover"
      );

      // Blurring while no longer hovered closes it.
      await React.act(async () => {
        term.dispatchEvent(makeEvent("focusout", term));
      });
      assert.equal(
        term.getAttribute("aria-expanded"),
        "false",
        "blur closes the popover once hover is also gone"
      );
    } finally {
      if (mounted && root) {
        await React.act(async () => {
          root!.unmount();
        });
      }
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
      else Reflect.deleteProperty(globalThis, "document");
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
      if (prevActEnv) {
        Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", prevActEnv);
      } else {
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      }
    }
  });
  it("keeps hover when the pointer crosses from the term into the portaled tooltip and back onto the anchor", async () => {
    const { doc, win, makeEvent } = createGlossDomEnv();
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prevActEnv = Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT"
    );

    Object.defineProperty(globalThis, "window", { configurable: true, value: win });
    Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { userAgent: "node" },
    });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      configurable: true,
      value: true,
    });

    let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
    let mounted = false;

    try {
      const { createRoot } = await import("react-dom/client");
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      root = createRoot(container as unknown as HTMLElement);
      doc.documentElement.setAttribute("data-ui-reduced-motion", "true");

      await React.act(async () => {
        root!.render(<GlossedTerm term="Grimoire" defaultOpen />);
      });
      mounted = true;

      const term = container.findByAttribute("data-glossed-term", "Grimoire");
      assert.ok(term, "the glossed term must render");
      const tip = doc.body.findByAttribute("role", "tooltip");
      assert.ok(tip, "the open tooltip portals into document.body");

      // Leaving the term but landing inside the tooltip must hold hover open. Wait
      // past the HOVER_LEAVE_GRACE_MS window so it is the relatedTarget contains()
      // guard holding it open, not a check that races ahead of the close timer.
      await React.act(async () => {
        term.dispatchEvent(makeEvent("mouseout", term, { relatedTarget: tip }));
        await new Promise((resolve) => setTimeout(resolve, 160));
      });
      assert.equal(
        term.getAttribute("aria-expanded"),
        "true",
        "moving from the term into the tooltip must not close the popover"
      );
      assert.ok(
        doc.body.findByAttribute("role", "tooltip"),
        "the portaled tooltip stays mounted while the pointer is inside it"
      );

      // Leaving the tooltip but landing back on the anchor must also hold hover.
      await React.act(async () => {
        tip.dispatchEvent(makeEvent("mouseout", tip, { relatedTarget: term }));
        await new Promise((resolve) => setTimeout(resolve, 160));
      });
      assert.equal(
        term.getAttribute("aria-expanded"),
        "true",
        "moving back from the tooltip onto the anchor must keep the popover open"
      );
      assert.ok(
        doc.body.findByAttribute("role", "tooltip"),
        "the tooltip stays mounted after the pointer returns to the anchor"
      );
    } finally {
      if (mounted && root) {
        await React.act(async () => {
          root!.unmount();
        });
      }
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
      else Reflect.deleteProperty(globalThis, "document");
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
      if (prevActEnv) {
        Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", prevActEnv);
      } else {
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      }
    }
  });

  it("keeps a focused popover open when focus arrives during the hover-leave grace window", async () => {
    const { doc, win, makeEvent } = createGlossDomEnv();
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prevActEnv = Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT"
    );

    Object.defineProperty(globalThis, "window", { configurable: true, value: win });
    Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { userAgent: "node" },
    });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      configurable: true,
      value: true,
    });

    let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
    let mounted = false;

    try {
      const { createRoot } = await import("react-dom/client");
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      root = createRoot(container as unknown as HTMLElement);
      doc.documentElement.setAttribute("data-ui-reduced-motion", "true");

      await React.act(async () => {
        root!.render(<GlossedTerm term="Necromancer" />);
      });
      mounted = true;

      const term = container.findByAttribute("data-glossed-term", "Necromancer");
      assert.ok(term, "the glossed term must render");

      // Hover opens the popover, then the pointer leaves and starts the grace timer.
      await React.act(async () => {
        term.dispatchEvent(makeEvent("mouseover", term));
      });
      assert.equal(term.getAttribute("aria-expanded"), "true", "hover opens the popover");
      await React.act(async () => {
        term.dispatchEvent(makeEvent("mouseout", term));
      });

      // Focus lands inside the grace window and must cancel the pending dismissal,
      // keeping the popover open well past the grace timeout.
      await React.act(async () => {
        term.dispatchEvent(makeEvent("focusin", term));
      });
      await React.act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 160));
      });

      assert.equal(
        term.getAttribute("aria-expanded"),
        "true",
        "focus during the hover-leave grace window cancels the dismissal"
      );
      assert.ok(
        doc.body.findByAttribute("role", "tooltip"),
        "the popover stays mounted after focus lands within the grace window"
      );
    } finally {
      if (mounted && root) {
        await React.act(async () => {
          root!.unmount();
        });
      }
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
      else Reflect.deleteProperty(globalThis, "document");
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
      if (prevActEnv) {
        Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", prevActEnv);
      } else {
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      }
    }
  });

  it("clamps the portaled tooltip to a sub-176px viewport without forcing a 160px minimum width", async () => {
    const { doc, win } = createGlossDomEnv();
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prevActEnv = Object.getOwnPropertyDescriptor(
      globalThis,
      "IS_REACT_ACT_ENVIRONMENT"
    );

    win.innerWidth = 120;
    Object.defineProperty(globalThis, "window", { configurable: true, value: win });
    Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { userAgent: "node" },
    });
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
      configurable: true,
      value: true,
    });

    let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
    let mounted = false;

    try {
      const { createRoot } = await import("react-dom/client");
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      root = createRoot(container as unknown as HTMLElement);

      await React.act(async () => {
        root!.render(<GlossedTerm term="Grimoire" defaultOpen />);
      });
      mounted = true;

      const tip = doc.body.findByAttribute("role", "tooltip");
      assert.ok(tip, "the open tooltip portals into document.body");
      assert.equal(
        tip!.style.maxWidth,
        "104px",
        "max width clamps to viewportWidth - 16 (120 - 16 = 104) instead of a 160px floor"
      );
      assert.equal(tip!.style.left, "8px", "left still clamps to the 8px margin");
    } finally {
      if (mounted && root) {
        await React.act(async () => {
          root!.unmount();
        });
      }
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else Reflect.deleteProperty(globalThis, "window");
      if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
      else Reflect.deleteProperty(globalThis, "document");
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
      if (prevActEnv) {
        Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", prevActEnv);
      } else {
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      }
    }
  });

});
