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
import { createPortal } from "react-dom";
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
 * Hover-leave grace window (ms). The tooltip is portaled to <body> and clamped
 * to the viewport, so it no longer sits in the same hover wrapper as the term.
 * A short grace lets the pointer travel from the term into the tooltip without
 * the popover snapping shut; the timeout re-checks the live hover/focus refs, so
 * re-entering either the term or the tooltip cancels the dismissal.
 */
const HOVER_LEAVE_GRACE_MS = 100;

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
 * because GlossedTerm is used inside headings). The trigger and the tooltip live
 * in one relatively-positioned hover wrapper; a mouse-leave clears only hover and
 * a blur clears only focus, so the popover closes once both are gone (or on
 * Escape / an outside tap). The tooltip id is unique per instance (React.useId)
 * so repeated showOnce={false} terms never collide, and the popover flips
 * placement and clamps its width to stay inside the viewport.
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
  // Initial values are always `false` (unless defaultOpen), so SSR never renders
  // the tooltip: a first appearance renders one hover-wrapper <span> + one
  // <abbr>, and a repeat occurrence renders bare text, keeping the SSR
  // <abbr>/<span> counts at exactly one each.
  const [open, setOpen] = React.useState(defaultOpen);
  const [mounted, setMounted] = React.useState(defaultOpen);
  const [closing, setClosing] = React.useState(false);
  // Fixed-position, viewport-clamped coordinates for the portaled tooltip. `null`
  // until the first measurement, so the tooltip starts parked off-screen and
  // never flashes at a stale position. Recomputed on open, resize and scroll.
  const [coords, setCoords] = React.useState<{
    top: number;
    left: number;
    maxWidth: number;
  } | null>(null);
  const anchorRef = React.useRef<HTMLSpanElement | null>(null);
  const tipRef = React.useRef<HTMLSpanElement | null>(null);
  // Pending hover-leave dismissal timer; cleared whenever the pointer re-enters.
  const closeTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  // Focus, hover and an explicit dismissal are tracked separately: a pointer that
  // leaves the trigger but stays inside the shared hover wrapper (term → tooltip)
  // must not close the popover, and neither must a blur while the pointer still
  // hovers. `explicitlyClosed` records a deliberate Escape / outside dismissal so
  // it survives until the next re-hover, re-focus or click clears it.
  const [hasFocus, setHasFocus] = React.useState(false);
  const [isHovered, setIsHovered] = React.useState(false);
  const hasFocusRef = React.useRef(hasFocus);
  hasFocusRef.current = hasFocus;
  const isHoveredRef = React.useRef(isHovered);
  isHoveredRef.current = isHovered;
  const explicitlyClosedRef = React.useRef(false);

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

  // Clamp the fixed-position tooltip into the viewport: place it 6px below the
  // term by default, flip it above when the below placement would overflow the
  // viewport bottom (and there is room above), clamp its left edge inside the
  // 8px margins, and clamp its width so a long definition never spills past a
  // narrow (e.g. 320px) viewport. Measured before paint so the first visible
  // frame is already correctly placed, and re-measured on resize/scroll.
  const measure = React.useCallback(() => {
    if (typeof window === "undefined") return;
    const anchor = anchorRef.current;
    const tip = tipRef.current;
    if (!anchor || !tip) return;
    const a = anchor.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const margin = 8;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const clampedMax = Math.max(0, Math.min(320, viewportWidth - 16));
    // Default: 6px below the anchor. Flip above only when the below placement
    // would overflow the viewport bottom AND there is room above the anchor.
    let top = a.bottom + 6;
    if (a.bottom + t.height + 10 > viewportHeight) {
      const flipped = a.top - t.height - 6;
      if (flipped >= margin) {
        top = Math.max(margin, flipped);
      }
    }
    const left = Math.max(margin, Math.min(a.left, viewportWidth - t.width - margin));
    setCoords((prev) =>
      prev && prev.top === top && prev.left === left && prev.maxWidth === clampedMax
        ? prev
        : { top, left, maxWidth: clampedMax }
    );
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!open || !mounted) return;
    measure();
  }, [open, mounted, measure, coords?.maxWidth]);

  // Keep the clamped coordinates valid while the viewport is resized or the page
  // scrolls (capture phase catches scrolls inside nested scroll containers too).
  React.useEffect(() => {
    if (!open || !mounted || typeof window === "undefined") return;
    const onRecalc = () => measure();
    window.addEventListener("resize", onRecalc);
    window.addEventListener("scroll", onRecalc, true);
    return () => {
      window.removeEventListener("resize", onRecalc);
      window.removeEventListener("scroll", onRecalc, true);
    };
  }, [open, mounted, measure]);

  // Clear the pending hover-leave dismissal when the component unmounts.
  React.useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, []);

  // Dismiss on an outside tap/click anywhere in the document. Touch devices never
  // fire a reliable mouseleave/blur, so without this a tapped tooltip could stick
  // open; a pointerdown outside both the term and the portaled tooltip closes it.
  // Escape remains the keyboard path and the onClick toggle lets a second tap
  // dismiss it too.
  React.useEffect(() => {
    if (!open || typeof document === "undefined") return;
    function handlePointerDown(event: PointerEvent) {
      const anchor = anchorRef.current;
      if (!anchor || !(event.target instanceof Node)) return;
      if (
        !anchor.contains(event.target) &&
        !tipRef.current?.contains(event.target)
      ) {
        openedDuringGestureRef.current = false;
        explicitlyClosedRef.current = true;
        setIsHovered(false);
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [open]);

  // Clear a pending hover-leave dismissal (pointer came back).
  function clearCloseTimer() {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }

  // Close once the pointer leaves, honouring focus and an explicit dismissal. The
  // 100ms grace always applies (even under reduced motion) so the pointer can
  // cross the small gap between the term and the fixed-position tooltip; the
  // timeout re-checks the live refs so re-entry cancels the dismissal.
  function scheduleHoverClose() {
    if (explicitlyClosedRef.current || hasFocusRef.current) return;
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (explicitlyClosedRef.current || hasFocusRef.current || isHoveredRef.current) {
        return;
      }
      openedDuringGestureRef.current = false;
      setOpen(false);
    }, HOVER_LEAVE_GRACE_MS);
  }

  // Pointer leaving the trigger only clears hover; a blur only clears focus. The
  // popover closes only when both are gone, so moving from the term into the
  // tooltip or tabbing away while still hovering never closes it prematurely.
  function handleMouseEnter() {
    clearCloseTimer();
    if (!openRef.current) openedDuringGestureRef.current = true;
    explicitlyClosedRef.current = false;
    setIsHovered(true);
    setOpen(true);
  }

  function handleMouseLeave(event: React.MouseEvent<HTMLElement>) {
    const next = event.relatedTarget;
    if (
      next instanceof Node &&
      (anchorRef.current?.contains(next) || tipRef.current?.contains(next))
    ) {
      return;
    }
    setIsHovered(false);
    scheduleHoverClose();
  }

  // Entering the portaled tooltip cancels any pending dismissal and keeps hover
  // held; leaving it clears hover and schedules the same dismissal as the term.
  function handleTooltipMouseEnter() {
    clearCloseTimer();
    explicitlyClosedRef.current = false;
    setIsHovered(true);
    setOpen(true);
  }

  function handleTooltipMouseLeave(event: React.MouseEvent<HTMLElement>) {
    const next = event.relatedTarget;
    if (next instanceof Node && anchorRef.current?.contains(next)) return;
    setIsHovered(false);
    scheduleHoverClose();
  }

  function handleFocus() {
    clearCloseTimer();
    if (!openRef.current) openedDuringGestureRef.current = true;
    explicitlyClosedRef.current = false;
    setHasFocus(true);
    setOpen(true);
  }

  function handleBlur() {
    setHasFocus(false);
    if (explicitlyClosedRef.current || isHoveredRef.current) return;
    openedDuringGestureRef.current = false;
    setOpen(false);
  }

  function handleClick() {
    if (openedDuringGestureRef.current) {
      // Consume the flag: this click only confirms the popover the same gesture
      // already opened, so stay open. The next explicit click toggles.
      openedDuringGestureRef.current = false;
      explicitlyClosedRef.current = false;
      setOpen(true);
      return;
    }
    explicitlyClosedRef.current = false;
    setOpen((v) => !v);
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    const activation = resolveGlossActivation(event.key);
    if (activation === "toggle") {
      event.preventDefault();
      explicitlyClosedRef.current = false;
      setOpen((v) => !v);
    } else if (activation === "close") {
      openedDuringGestureRef.current = false;
      explicitlyClosedRef.current = true;
      setOpen(false);
    }
  }

  // Portal capability is resolved after mount so SSR (where `document` is
  // undefined) and the first client render always agree, avoiding a hydration
  // mismatch when a `defaultOpen` popover is present.
  const [canPortal, setCanPortal] = React.useState(false);
  React.useEffect(() => {
    setCanPortal(Boolean(document.body));
  }, []);

  if (!isFirstAppearance) {
    // A repeat occurrence normally renders as bare text (no wrapper <span>) so a
    // repeated term never adds a second <span>: the first appearance already owns
    // the single wrapper span that carries the gloss. When the caller passed a
    // className, keep it on a lightweight span so repeat occurrences stay styled.
    return className ? <span className={className}>{visible}</span> : <>{visible}</>;
  }

  // The tooltip is a sibling *after* the trigger — never nested inside the abbr
  // (where ARIA makes the abbr presentational and would hide the tooltip). On the
  // client it renders through a portal into <body> as a `position: fixed` element
  // so it is never clipped by an ancestor's `overflow-hidden` and is clamped into
  // the viewport. During SSR (`document` undefined) it renders inline so
  // renderToStaticMarkup keeps emitting the full tooltip markup.

  // The wrapper carries NO bridge padding: toggling the popover never changes its
  // line-box height, so adjacent text and icons never jump vertically.
  const wrapperClass = `relative inline ${className ?? ""}`.trim();

  const tooltip = mounted ? (
    <span
      ref={tipRef}
      role="tooltip"
      id={tooltipId}
      style={
        canPortal
          ? {
              top: coords?.top ?? -9999,
              left: coords?.left ?? -9999,
              maxWidth: coords?.maxWidth ?? 320,
            }
          : undefined
      }
      className={
        canPortal
          ? `crypt-popover fixed z-[100] w-max max-w-xs rounded-lg border border-[var(--border-control)] bg-[var(--bg-slab)] px-3 py-2 text-xs font-normal text-[var(--fg-parchment)] shadow-lg${
              closing ? " is-closing" : ""
            }`
          : `crypt-popover absolute left-0 top-full z-50 w-max max-w-xs rounded-lg border border-[var(--border-control)] bg-[var(--bg-slab)] px-3 py-2 text-xs font-normal text-[var(--fg-parchment)] shadow-lg${
              closing ? " is-closing" : ""
            }`
      }
      onMouseEnter={handleTooltipMouseEnter}
      onMouseLeave={handleTooltipMouseLeave}
    >
      {definition}
    </span>
  ) : null;

  return (
    <span
      ref={anchorRef}
      className={wrapperClass}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      <abbr
        title={mounted ? undefined : definition}
        aria-label={`${typeof visible === "string" ? visible : term}: ${definition}`}
        role="button"
        aria-expanded={open}
        className="underline decoration-dotted underline-offset-2 cursor-help rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)] active:opacity-80"
        data-glossed-term={term}
        tabIndex={0}
        aria-describedby={open && mounted ? tooltipId : undefined}
        aria-controls={open && mounted ? tooltipId : undefined}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
      >
        {visible}
      </abbr>
      {canPortal && tooltip ? createPortal(tooltip, document.body) : tooltip}
    </span>
  );
}
