"use client";

/**
 * Plain-English glosses for gothic terms on first appearance (Requirement 47.4).
 *
 * `GlossProvider` tracks which terms have already been shown in a rendered tree;
 * `GlossedTerm` renders the term with an accessible inline/title/abbr gloss the
 * first time it appears and as plain text afterwards. Both work standalone during
 * SSR (no provider) and inside a provider.
 */
import React, { createContext, useContext } from "react";
import { glossary } from "@/lib/copy/glossary";

export type GothicTerm = keyof typeof glossary;

interface GlossContextValue {
  /** Terms already glossed in this tree. */
  readonly seen: Set<string>;
}

const GlossContext = createContext<GlossContextValue | null>(null);

export interface GlossProviderProps {
  children: React.ReactNode;
}

/**
 * Tracks seen terms for its subtree. A fresh `Set` is created per provider
 * instance so each rendered tree glosses each term exactly once.
 */
export function GlossProvider({ children }: GlossProviderProps) {
  // A ref-backed Set keeps the same identity across re-renders of the provider.
  const seenRef = React.useRef<Set<string> | null>(null);
  if (seenRef.current === null) {
    seenRef.current = new Set<string>();
  }
  const value = React.useMemo<GlossContextValue>(() => ({ seen: seenRef.current as Set<string> }), []);
  return <GlossContext.Provider value={value}>{children}</GlossContext.Provider>;
}

export interface GlossedTermProps {
  /** The gothic term to gloss. */
  term: GothicTerm;
  /** Optional visible override for the term text. */
  children?: React.ReactNode;
  /** Extra class name for the wrapping element. */
  className?: string;
  /** When true (default) the gloss shows only on first appearance per tree. */
  showOnce?: boolean;
  /**
   * Initial open state for the inline popover. Defaults to `false` so SSR renders
   * no extra <span>; tests can pass `true` to exercise the open branch without a
   * DOM event harness.
   */
  defaultOpen?: boolean;
}

/**
 * How long the exit animation needs before the popover can unmount. Kept in sync
 * with the `.crypt-popover.is-closing` animation duration in styles/motion.css.
 */
const POPOVER_EXIT_MS = 150;

/**
 * `useLayoutEffect` on the client (so popover placement is measured and
 * corrected before the browser paints — no first-frame jump) with a safe
 * `useEffect` fallback during SSR, where layout effects never run and would
 * otherwise warn.
 */
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;

/**
 * Keyboard activation contract for the first-appearance disclosure. Enter and
 * Space toggle the popover (open→closed and closed→open, matching the mouse
 * click handler); Escape closes it; every other key is inert. Kept as a pure
 * function so the toggle contract is unit-testable without a DOM harness.
 */
export type GlossActivation = "toggle" | "close" | "none";

export function resolveGlossActivation(key: string): GlossActivation {
  if (key === "Enter" || key === " ") return "toggle";
  if (key === "Escape") return "close";
  return "none";
}

/**
 * Whether the popover exit animation should be skipped. True when either the OS
 * prefers reduced motion or the app's accessibility toggle has set
 * `data-ui-reduced-motion="true"` on <html>. Pure so both branches are testable.
 */
export function prefersReducedMotion(
  matchMediaMatches: boolean,
  appReducedMotion: boolean
): boolean {
  return matchMediaMatches || appReducedMotion;
}

/**
 * Render a gothic term with an accessible gloss on first appearance. Without a
 * provider (standalone SSR) every render is treated as a first appearance.
 *
 * The first appearance is an interactive disclosure: hover, focus, click/tap, or
 * Enter/Space opens an inline tooltip (a <span role="tooltip">, never a <div>,
 * because GlossedTerm is used inside headings); mouse-leave, blur, or Escape
 * dismisses it. The tooltip id is unique per instance (React.useId) so repeated
 * showOnce={false} terms never collide, and the popover flips placement to stay
 * inside the viewport.
 */
export function GlossedTerm({
  term,
  children,
  className,
  showOnce = true,
  defaultOpen = false,
}: GlossedTermProps) {
  const context = useContext(GlossContext);
  const definition = glossary[term];
  const visible = children ?? term;

  const decisionRef = React.useRef<{
    term: GothicTerm;
    showOnce: boolean;
    context: GlossContextValue | null;
    isFirst: boolean;
  } | null>(null);

  if (
    decisionRef.current === null ||
    decisionRef.current.term !== term ||
    decisionRef.current.showOnce !== showOnce ||
    decisionRef.current.context !== context
  ) {
    let isFirst = true;
    if (showOnce && context) {
      isFirst = !context.seen.has(term);
      if (isFirst) {
        context.seen.add(term);
      }
    }
    decisionRef.current = { term, showOnce, context, isFirst };
  }
  const isFirstAppearance = decisionRef.current.isFirst;

  // Interactive popover state. `open` is the logical state; `mounted` keeps the
  // tooltip in the DOM through its exit animation; `closing` drives that exit.
  // Initial values are always `false` (unless defaultOpen), so SSR renders no
  // extra <span> — the first-appearance <abbr> and the repeat <span> counts stay
  // exactly one each during renderToStaticMarkup.
  const [open, setOpen] = React.useState(defaultOpen);
  const [mounted, setMounted] = React.useState(defaultOpen);
  const [closing, setClosing] = React.useState(false);
  const [placement, setPlacement] = React.useState<{ right: boolean; up: boolean }>({
    right: false,
    up: false,
  });
  const anchorRef = React.useRef<HTMLElement | null>(null);
  const tipRef = React.useRef<HTMLSpanElement | null>(null);

  // Mirror of `open` that the pointer/keyboard handlers can read synchronously,
  // before React has re-rendered, so a hover/focus that opened the popover is
  // observable by the click that follows in the same gesture.
  const openRef = React.useRef(open);
  openRef.current = open;
  // True when the current gesture (hover, focus, or the touch-synthesised
  // mouseenter) opened the popover by itself; the gesture's first click must then
  // keep it open instead of toggling it shut. Reset on every dismissal path.
  const openedDuringGestureRef = React.useRef(false);

  // A unique id per instance so two showOnce={false} terms never share a tooltip id.
  const reactId = React.useId();
  const tooltipId = `gloss-tooltip-${reactId}`;

  // Keep the tooltip mounted through its exit animation, then unmount it. When the
  // user prefers reduced motion (OS or the app toggle) the exit is skipped so the
  // popover disappears immediately.
  React.useEffect(() => {
    if (open) {
      setMounted(true);
      setClosing(false);
      return;
    }
    if (!mounted) return;
    const matchMediaMatches =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    const appReducedMotion =
      typeof document !== "undefined" &&
      document.documentElement.getAttribute("data-ui-reduced-motion") === "true";
    if (prefersReducedMotion(matchMediaMatches, appReducedMotion)) {
      setMounted(false);
      setClosing(false);
      return;
    }
    setClosing(true);
    const timer = setTimeout(() => {
      setMounted(false);
      setClosing(false);
    }, POPOVER_EXIT_MS);
    return () => clearTimeout(timer);
  }, [open, mounted]);

  // Flip the popover to the left / above the term when it would overflow the
  // viewport, so the tooltip always stays on screen. Measured in a layout
  // effect (before paint) so the first visible frame is already correctly
  // placed instead of jumping after the browser paints the default side.
  useIsomorphicLayoutEffect(() => {
    if (!open || !mounted) return;
    const anchor = anchorRef.current;
    const tip = tipRef.current;
    if (!anchor || !tip || typeof window === "undefined") return;
    const a = anchor.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const margin = 8;
    const right = a.left + t.width + margin > window.innerWidth;
    const up = a.bottom + t.height + margin > window.innerHeight;
    setPlacement((prev) =>
      prev.right === right && prev.up === up ? prev : { right, up }
    );
  }, [open, mounted]);

  // Dismiss on an outside tap/click anywhere in the document. Touch devices never
  // fire a reliable mouseleave/blur, so without this a tapped tooltip could stick
  // open; a pointerdown outside the term closes it. Escape remains the keyboard
  // path and the onClick toggle lets a second tap dismiss it too.
  React.useEffect(() => {
    if (!open || typeof document === "undefined") return;
    function handlePointerDown(event: PointerEvent) {
      const anchor = anchorRef.current;
      if (anchor && event.target instanceof Node && !anchor.contains(event.target)) {
        openedDuringGestureRef.current = false;
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [open]);

  if (!isFirstAppearance) {
    return <span className={className}>{visible}</span>;
  }

  const alignClass = placement.right ? "right-0" : "left-0";
  const verticalClass = placement.up ? "bottom-full mb-1" : "top-full mt-1";

  return (
    <abbr
      ref={anchorRef}
      title={mounted ? undefined : definition}
      aria-label={`${typeof visible === "string" ? visible : term}: ${definition}`}
      role="button"
      aria-expanded={open}
      className={`relative underline decoration-dotted underline-offset-2 cursor-help rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)] active:opacity-80 ${className ?? ""}`.trim()}
      data-glossed-term={term}
      tabIndex={0}
      aria-describedby={open && mounted ? tooltipId : undefined}
      aria-controls={open && mounted ? tooltipId : undefined}
      onMouseEnter={() => {
        // Mark the gesture so the click that some pointers fire right after a
        // hover-opened tooltip (or the tap-synthesised mouseenter on touch)
        // cannot immediately snap the popover shut.
        if (!openRef.current) openedDuringGestureRef.current = true;
        setOpen(true);
      }}
      onMouseLeave={() => {
        openedDuringGestureRef.current = false;
        setOpen(false);
      }}
      onFocus={() => {
        if (!openRef.current) openedDuringGestureRef.current = true;
        setOpen(true);
      }}
      onBlur={() => {
        openedDuringGestureRef.current = false;
        setOpen(false);
      }}
      onClick={() => {
        if (openedDuringGestureRef.current) {
          // Consume the flag: this click only confirms the popover the same
          // gesture already opened, so stay open. The next explicit click toggles.
          openedDuringGestureRef.current = false;
          setOpen(true);
          return;
        }
        setOpen((v) => !v);
      }}
      onKeyDown={(event) => {
        const activation = resolveGlossActivation(event.key);
        if (activation === "toggle") {
          event.preventDefault();
          setOpen((v) => !v);
        } else if (activation === "close") {
          openedDuringGestureRef.current = false;
          setOpen(false);
        }
      }}
    >
      {visible}
      {mounted ? (
        <span
          ref={tipRef}
          role="tooltip"
          id={tooltipId}
          className={`crypt-popover absolute ${alignClass} ${verticalClass} z-50 w-max max-w-xs rounded-lg border border-[var(--border-control)] bg-[var(--bg-slab)] px-3 py-2 text-xs font-normal text-[var(--fg-parchment)] shadow-lg${
            closing ? " is-closing" : ""
          }`}
        >
          {definition}
        </span>
      ) : null}
    </abbr>
  );
}
