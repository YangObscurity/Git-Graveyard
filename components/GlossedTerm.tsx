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
  const [placement, setPlacement] = React.useState<{ right: boolean; up: boolean }>({
    right: false,
    up: false,
  });
  const anchorRef = React.useRef<HTMLSpanElement | null>(null);
  const tipRef = React.useRef<HTMLSpanElement | null>(null);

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
  // Clamped tooltip width (px), recomputed on open + resize so a long definition
  // never spills past a narrow (e.g. 320px) viewport.
  const [maxWidth, setMaxWidth] = React.useState<number | null>(null);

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
  // viewport and clamp its width so a long definition stays inside a narrow
  // (e.g. 320px) viewport. Measured in a layout effect (before paint) so the
  // first visible frame is already correctly placed, and re-measured on resize.
  const measure = React.useCallback(() => {
    if (typeof window === "undefined") return;
    const anchor = anchorRef.current;
    const tip = tipRef.current;
    if (!anchor || !tip) return;
    const a = anchor.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const margin = 8;
    const viewportWidth = window.innerWidth;
    const clampedMax = Math.max(0, Math.min(320, viewportWidth - margin * 2));
    const right = a.left + t.width + margin > viewportWidth;
    const up = a.bottom + t.height + margin > window.innerHeight;
    setMaxWidth((prev) => (prev === clampedMax ? prev : clampedMax));
    setPlacement((prev) =>
      prev.right === right && prev.up === up ? prev : { right, up }
    );
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!open || !mounted) return;
    measure();
  }, [open, mounted, measure]);

  // Keep the clamped coordinates valid while the viewport is resized open.
  React.useEffect(() => {
    if (!open || !mounted || typeof window === "undefined") return;
    const onResize = () => measure();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open, mounted, measure]);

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
        explicitlyClosedRef.current = true;
        setIsHovered(false);
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => document.removeEventListener("pointerdown", handlePointerDown, true);
  }, [open]);

  // Pointer leaving the trigger only clears hover; a blur only clears focus. The
  // popover closes only when both are gone, so moving from the term into the
  // tooltip (both inside the wrapper) or tabbing away while still hovering never
  // closes it prematurely.
  function handleMouseEnter() {
    if (!openRef.current) openedDuringGestureRef.current = true;
    explicitlyClosedRef.current = false;
    setIsHovered(true);
    setOpen(true);
  }

  function handleMouseLeave(event: React.MouseEvent<HTMLElement>) {
    const next = event.relatedTarget as Node | null;
    if (next && anchorRef.current?.contains(next)) return;
    setIsHovered(false);
    // An explicit dismissal (Escape / outside tap) wins; otherwise close only
    // once neither hover nor focus is holding the popover open.
    if (explicitlyClosedRef.current || hasFocusRef.current) return;
    openedDuringGestureRef.current = false;
    setOpen(false);
  }

  function handleFocus() {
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

  if (!isFirstAppearance) {
    // A repeat occurrence normally renders as bare text (no wrapper <span>) so a
    // repeated term never adds a second <span>: the first appearance already owns
    // the single wrapper span that carries the gloss. When the caller passed a
    // className, keep it on a lightweight span so repeat occurrences stay styled.
    return className ? <span className={className}>{visible}</span> : <>{visible}</>;
  }

  // The tooltip is a sibling *after* the trigger inside a shared, relatively-
  // positioned hover wrapper — never nested inside the abbr (where ARIA makes the
  // abbr presentational and would hide the tooltip). The wrapper bridges the
  // visual gap with pt-1/pb-1 so the pointer never crosses an un-hoverable strip
  // on its way from the term into the tooltip.
  const bridgeClass = mounted ? (placement.up ? "pt-1" : "pb-1") : "";
  const alignClass = placement.right ? "right-0" : "left-0";
  const verticalClass = placement.up ? "bottom-full" : "top-full";

  return (
    <span
      ref={anchorRef}
      className={`relative inline-block ${bridgeClass} ${className ?? ""}`.trim()}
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
      {mounted ? (
        <span
          ref={tipRef}
          role="tooltip"
          id={tooltipId}
          style={maxWidth === null ? undefined : { maxWidth }}
          className={`crypt-popover absolute ${alignClass} ${verticalClass} z-50 w-max max-w-xs rounded-lg border border-[var(--border-control)] bg-[var(--bg-slab)] px-3 py-2 text-xs font-normal text-[var(--fg-parchment)] shadow-lg${
            closing ? " is-closing" : ""
          }`}
        >
          {definition}
        </span>
      ) : null}
    </span>
  );
}
