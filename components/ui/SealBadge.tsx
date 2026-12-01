import React from "react";

export interface SealBadgeProps {
  variant?: "check" | "shield";
  size?: number;
  title?: string;
  className?: string;
  /** Sealing lifecycle state that drives the half-group break/reseal animation. */
  sealState?: "sealed" | "unsealing" | "sealing";
  /** When true the badge plays the outcome stamp press animation. */
  stamp?: boolean;
}

/**
 * Rounded seal badge in the Kiroween mascot style: soft filled circle in
 * `--kiro-purple-soft` with a rounded check or shield glyph.
 *
 * The circle is split into left/right halves (`.half-l` / `.half-r`) so
 * styles/motion.css can break and reseal the seal via `is-unsealing` /
 * `is-sealing`, and `stamp` adds the `is-pressing` outcome stamp.
 */
export function SealBadge({
  variant = "check",
  size = 32,
  title,
  className = "",
  sealState = "sealed",
  stamp = false,
}: SealBadgeProps) {
  const hasTitle = typeof title === "string" && title.trim().length > 0;

  const classes = [
    "crypt-seal",
    "inline-block",
    "shrink-0",
    sealState === "unsealing" ? "is-unsealing" : "",
    sealState === "sealing" ? "is-sealing" : "",
    stamp ? "crypt-stamp is-pressing" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <svg
      viewBox="0 0 32 32"
      width={size}
      height={size}
      fill="none"
      role={hasTitle ? "img" : undefined}
      aria-label={hasTitle ? title : undefined}
      aria-hidden={hasTitle ? undefined : "true"}
      data-seal-badge={variant}
      className={classes}
    >
      {hasTitle && <title>{title}</title>}
      <g className="half-l">
        <path
          d="M16 2.5 A13.5 13.5 0 0 0 16 29.5 Z"
          fill="var(--kiro-purple-soft)"
        />
        <path
          d="M16 2.5 A13.5 13.5 0 0 0 16 29.5"
          stroke="#c49bff"
          strokeOpacity={0.85}
          strokeWidth={2}
        />
      </g>
      <g className="half-r">
        <path
          d="M16 2.5 A13.5 13.5 0 0 1 16 29.5 Z"
          fill="var(--kiro-purple-soft)"
        />
        <path
          d="M16 2.5 A13.5 13.5 0 0 1 16 29.5"
          stroke="#c49bff"
          strokeOpacity={0.85}
          strokeWidth={2}
        />
      </g>
      {variant === "shield" ? (
        <path
          d="M16 9.25L21.75 11.5V15.75C21.75 19.35 19.3 22 16 23.25C12.7 22 10.25 19.35 10.25 15.75V11.5L16 9.25Z"
          stroke="#ffffff"
          strokeWidth={2.1}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : (
        <path
          d="M10.5 16.5L14.25 20.25L21.5 12"
          stroke="#ffffff"
          strokeWidth={2.4}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}
