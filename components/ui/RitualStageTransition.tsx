import * as React from "react";

/**
 * RitualStageTransition — wraps a page's <main> in the React 19 `ViewTransition`
 * built-in so stage-to-stage navigation cross-animates with the directional
 * `ritual-forward` / `ritual-back` classes declared in styles/motion.css.
 *
 * `React.ViewTransition` is a stable runtime export of the React 19.3 client
 * runtime (a `Symbol.for("react.view_transition")`), so it is resolved once
 * from the React namespace and rendered directly. There is no unreachable
 * fallback branch: the element always renders, and on the server React emits
 * its children unchanged.
 */

type ViewTransitionElement = React.ElementType<{
  enter?: Record<string, string> | string;
  exit?: Record<string, string> | string;
  default?: string;
  children?: React.ReactNode;
}>;

const ViewTransition = (
  React as unknown as { ViewTransition: ViewTransitionElement }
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
  return (
    <ViewTransition
      enter={DIRECTIONAL_CLASSES}
      exit={DIRECTIONAL_CLASSES}
      default="none"
    >
      {children}
    </ViewTransition>
  );
}
