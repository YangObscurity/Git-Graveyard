import React from "react";

export interface SealBadgeProps {
  variant?: "check" | "shield";
  size?: number;
  title?: string;
  className?: string;
}

/**
 * Rounded seal badge in the Kiroween mascot style: soft filled circle in
 * `--kiro-purple-soft` with a rounded check or shield glyph.
 */
export function SealBadge({
  variant = "check",
  size = 32,
  title,
  className = "",
}: SealBadgeProps) {
  const hasTitle = typeof title === "string" && title.trim().length > 0;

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
      className={`inline-block shrink-0 ${className}`.trim()}
    >
      {hasTitle && <title>{title}</title>}
      <circle
        cx="16"
        cy="16"
        r="13.5"
        fill="var(--kiro-purple-soft)"
        stroke="#c49bff"
        strokeOpacity="0.85"
        strokeWidth={2}
      />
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
