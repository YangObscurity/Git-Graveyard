import React from "react";

/**
 * RitualStageTransition — wraps a page's <main> in a React 19 ViewTransition so
 * stage-to-stage navigation cross-animates with the directional `ritual-forward`
 * / `ritual-back` classes declared in styles/motion.css.
 *
 * React 19.3 ships `ViewTransition` as a runtime export, but the surface can be
 * absent in some environments (older runtimes, the React Server Components
 * build, or reduced-motion test harnesses). We resolve it defensively and fall
 * back to a transparent fragment so SSR and `tsc --noEmit` both stay clean.
 */

type ViewTransitionLike = React.ComponentType<{
  enter?: Record<string, string> | string;
  exit?: Record<string, string> | string;
  default?: string;
  children?: React.ReactNode;
}>;

const ViewTransitionImpl = (
  React as unknown as { ViewTransition?: ViewTransitionLike }
).ViewTransition;

const DIRECTIONAL_CLASSES: Record<string, string> = {
  "ritual-forward": "ritual-forward",
  "ritual-back": "ritual-back",
  default: "none",
};

export interface RitualStageTransitionProps {
  children: React.ReactNode;
}

export function RitualStageTransition({ children }: RitualStageTransitionProps) {
  if (!ViewTransitionImpl) {
    return <>{children}</>;
  }

  const Stage = ViewTransitionImpl;

  return (
    <Stage enter={DIRECTIONAL_CLASSES} exit={DIRECTIONAL_CLASSES} default="none">
      {children}
    </Stage>
  );
}
