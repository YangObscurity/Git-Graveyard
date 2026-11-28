import React from "react";

export const MASCOT_ROLES = [
  "necromancer",
  "planner",
  "exhumer",
  "bonesetter",
  "soul-stitcher",
  "warden",
  "scribe",
] as const;

export type MascotRole = (typeof MASCOT_ROLES)[number];
export type MascotState = "idle" | "working" | "done" | "failed";

export interface MascotProps {
  role: MascotRole;
  size?: number;
  state?: MascotState;
  title?: string;
  className?: string;
}

const CHARCOAL = "#1e1b29";
const BONE = "#f5efe6";
const BONE_SHADE = "#d8cebe";
const PURPLE = "#9046ff";
const PURPLE_SOFT = "#c49bff";
const EMERALD = "#10b981";
const CRIMSON = "#f43f5e";

function renderRoleBackLayer(role: MascotRole) {
  if (role === "necromancer") {
    return (
      <g data-mascot-layer="cloak">
        {/* Hooded purple cloak behind skull and shoulders */}
        <path
          d="M15 33C15 16 22 9 32 9C42 9 49 16 49 33L46 49C42 51 22 51 18 49Z"
          fill={PURPLE}
          stroke={CHARCOAL}
          strokeWidth={2.2}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M19 29C19 19 24.5 13 32 13C39.5 13 45 19 45 29"
          fill="none"
          stroke={PURPLE_SOFT}
          strokeWidth={2}
          strokeLinecap="round"
        />
      </g>
    );
  }
  return null;
}

function renderRoleProp(role: MascotRole) {
  switch (role) {
    case "necromancer":
      return (
        <g data-mascot-prop="staff">
          {/* Staff with glowing purple orb */}
          <line
            x1="51"
            y1="21"
            x2="51"
            y2="55"
            stroke={CHARCOAL}
            strokeWidth={3.2}
            strokeLinecap="round"
          />
          <circle
            cx="51"
            cy="17"
            r="6.2"
            fill={PURPLE_SOFT}
            opacity="0.45"
          />
          <circle
            cx="51"
            cy="17"
            r="4.5"
            fill={PURPLE}
            stroke={CHARCOAL}
            strokeWidth={2}
          />
          <circle cx="49.5" cy="15.5" r="1.2" fill="#ffffff" />
        </g>
      );

    case "planner":
      return (
        <g data-mascot-prop="scroll">
          {/* Purple headband accent */}
          <path
            d="M21 17.5C24.5 15 39.5 15 43 17.5"
            fill="none"
            stroke={PURPLE}
            strokeWidth={3}
            strokeLinecap="round"
          />
          {/* Rolled blueprint / scroll */}
          <rect
            x="38"
            y="34"
            width="18"
            height="11"
            rx="4"
            fill="#ffffff"
            stroke={CHARCOAL}
            strokeWidth={2.2}
          />
          <rect
            x="45"
            y="34"
            width="4.5"
            height="11"
            rx="1.5"
            fill={PURPLE}
            stroke={CHARCOAL}
            strokeWidth={2}
          />
          <circle
            cx="40.5"
            cy="39.5"
            r="2"
            fill={BONE_SHADE}
            stroke={CHARCOAL}
            strokeWidth={2}
          />
        </g>
      );

    case "exhumer":
      return (
        <g data-mascot-prop="shovel">
          {/* Purple bandana accent */}
          <path
            d="M22 16C26 14 38 14 42 16"
            fill="none"
            stroke={PURPLE}
            strokeWidth={3}
            strokeLinecap="round"
          />
          {/* Small shovel */}
          <line
            x1="50"
            y1="22"
            x2="50"
            y2="43"
            stroke={CHARCOAL}
            strokeWidth={2.8}
            strokeLinecap="round"
          />
          <rect
            x="46.5"
            y="19"
            width="7"
            height="4"
            rx="2"
            fill={PURPLE}
            stroke={CHARCOAL}
            strokeWidth={2}
          />
          <path
            d="M44.5 42H55.5V48.5C55.5 52 53 54.5 50 54.5C47 54.5 44.5 52 44.5 48.5Z"
            fill={BONE_SHADE}
            stroke={CHARCOAL}
            strokeWidth={2.2}
            strokeLinejoin="round"
          />
        </g>
      );

    case "bonesetter":
      return (
        <g data-mascot-prop="wrench-splint">
          {/* Bone splint with purple wrap on left */}
          <rect
            x="8"
            y="32"
            width="11"
            height="16"
            rx="4"
            fill={BONE}
            stroke={CHARCOAL}
            strokeWidth={2}
          />
          <rect
            x="8"
            y="37.5"
            width="11"
            height="5"
            rx="2"
            fill={PURPLE}
            stroke={CHARCOAL}
            strokeWidth={2}
          />
          {/* Rounded wrench on right */}
          <line
            x1="50"
            y1="30"
            x2="50"
            y2="49"
            stroke={BONE_SHADE}
            strokeWidth={4.5}
            strokeLinecap="round"
          />
          <line
            x1="50"
            y1="30"
            x2="50"
            y2="49"
            stroke={CHARCOAL}
            strokeWidth={2.2}
            strokeLinecap="round"
          />
          <path
            d="M46 25C46 23.5 47.5 22.5 49 23L49 27H51L51 23C52.5 22.5 54 23.5 54 25C54 28 52.2 30.5 50 30.5C47.8 30.5 46 28 46 25Z"
            fill={BONE_SHADE}
            stroke={CHARCOAL}
            strokeWidth={2}
            strokeLinejoin="round"
          />
        </g>
      );

    case "soul-stitcher":
      return (
        <g data-mascot-prop="needle-thread">
          {/* Purple thread loop */}
          <path
            d="M50 23C58 25 57 36 49 38C44 39.2 44 46 52 48"
            fill="none"
            stroke={PURPLE}
            strokeWidth={2.6}
            strokeLinecap="round"
          />
          {/* Sewing needle */}
          <path
            d="M50 20L46 42L51.5 39.5Z"
            fill={BONE_SHADE}
            stroke={CHARCOAL}
            strokeWidth={2}
            strokeLinejoin="round"
          />
          <circle cx="49.5" cy="24" r="1.4" fill={PURPLE} />
        </g>
      );

    case "warden":
      return (
        <g data-mascot-prop="shield">
          {/* Round purple shield with check mark */}
          <circle
            cx="49"
            cy="39"
            r="10"
            fill={PURPLE}
            stroke={CHARCOAL}
            strokeWidth={2.2}
          />
          <path
            d="M44.5 39.2L47.7 42.3L53.8 35.8"
            fill="none"
            stroke="#ffffff"
            strokeWidth={2.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      );

    case "scribe":
      return (
        <g data-mascot-prop="quill-page">
          {/* Page on left */}
          <rect
            x="7"
            y="32"
            width="13"
            height="16"
            rx="3"
            fill="#ffffff"
            stroke={CHARCOAL}
            strokeWidth={2}
          />
          <line
            x1="10.5"
            y1="37.5"
            x2="16.5"
            y2="37.5"
            stroke={CHARCOAL}
            strokeWidth={2}
            strokeLinecap="round"
          />
          <line
            x1="10.5"
            y1="42.5"
            x2="15"
            y2="42.5"
            stroke={PURPLE}
            strokeWidth={2}
            strokeLinecap="round"
          />
          {/* Purple quill on right */}
          <path
            d="M44 44L54 22C56 26 55 34 48 41Z"
            fill={PURPLE}
            stroke={CHARCOAL}
            strokeWidth={2}
            strokeLinejoin="round"
          />
          <line
            x1="44"
            y1="44"
            x2="51"
            y2="30"
            stroke={PURPLE_SOFT}
            strokeWidth={2}
            strokeLinecap="round"
          />
        </g>
      );
  }
}

function renderStateBadge(state: MascotState) {
  if (state === "working") {
    return (
      <g data-mascot-badge="working">
        <path
          d="M8 15C9.5 11.5 12.5 9.5 16 9"
          fill="none"
          stroke={PURPLE_SOFT}
          strokeWidth={2.4}
          strokeLinecap="round"
        />
        <path
          d="M11 20C12 17.5 13.8 16 16.5 15.5"
          fill="none"
          stroke={BONE}
          strokeWidth={2.2}
          strokeLinecap="round"
        />
      </g>
    );
  }

  if (state === "done") {
    return (
      <g data-mascot-badge="done">
        <circle
          cx="52"
          cy="12"
          r="8"
          fill={EMERALD}
          stroke={CHARCOAL}
          strokeWidth={2}
        />
        <path
          d="M48.5 12.2L51 14.8L55.5 9.6"
          fill="none"
          stroke="#ffffff"
          strokeWidth={2.4}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    );
  }

  if (state === "failed") {
    return (
      <g data-mascot-badge="failed">
        <circle
          cx="52"
          cy="12"
          r="8"
          fill={CRIMSON}
          stroke={CHARCOAL}
          strokeWidth={2}
        />
        <path
          d="M49 9L55 15M55 9L49 15"
          fill="none"
          stroke="#ffffff"
          strokeWidth={2.4}
          strokeLinecap="round"
        />
      </g>
    );
  }

  return null;
}

export function Mascot({
  role,
  size = 48,
  state = "idle",
  title,
  className = "",
}: MascotProps) {
  const hasTitle = typeof title === "string" && title.trim().length > 0;

  return (
    <svg
      viewBox="0 0 64 64"
      width={size}
      height={size}
      fill="none"
      role={hasTitle ? "img" : undefined}
      aria-label={hasTitle ? title : undefined}
      aria-hidden={hasTitle ? undefined : "true"}
      data-mascot-role={role}
      data-mascot-state={state}
      className={`inline-block shrink-0 overflow-visible ${className}`.trim()}
    >
      {hasTitle && <title>{title}</title>}

      <g className="crypt-mascot-bob">
        {renderRoleBackLayer(role)}

        {/* Short rounded legs */}
        <rect
          x="24.5"
          y="46"
          width="5.5"
          height="9"
          rx="2.75"
          fill={BONE}
          stroke={CHARCOAL}
          strokeWidth={2.2}
        />
        <rect
          x="34"
          y="46"
          width="5.5"
          height="9"
          rx="2.75"
          fill={BONE}
          stroke={CHARCOAL}
          strokeWidth={2.2}
        />

        {/* Short rounded arms */}
        <rect
          x="16.5"
          y="34.5"
          width="8.5"
          height="5.5"
          rx="2.75"
          fill={BONE}
          stroke={CHARCOAL}
          strokeWidth={2.2}
        />
        <rect
          x="39"
          y="34.5"
          width="8.5"
          height="5.5"
          rx="2.75"
          fill={BONE}
          stroke={CHARCOAL}
          strokeWidth={2.2}
        />

        {/* Small rounded skeleton torso */}
        <rect
          x="23.5"
          y="33"
          width="17"
          height="14.5"
          rx="7"
          fill={BONE}
          stroke={CHARCOAL}
          strokeWidth={2.2}
        />
        <line
          x1="28"
          y1="38.5"
          x2="36"
          y2="38.5"
          stroke={BONE_SHADE}
          strokeWidth={2}
          strokeLinecap="round"
        />
        <line
          x1="29"
          y1="42.5"
          x2="35"
          y2="42.5"
          stroke={BONE_SHADE}
          strokeWidth={2}
          strokeLinecap="round"
        />

        {/* Round skeleton skull head with rounded jaw */}
        <path
          d="M20 22.5C20 15.8 25.4 11 32 11C38.6 11 44 15.8 44 22.5C44 26.8 41.8 29.8 39 31.2V32.5C39 33.9 37.9 35 36.5 35H27.5C26.1 35 25 33.9 25 32.5V31.2C22.2 29.8 20 26.8 20 22.5Z"
          fill={BONE}
          stroke={CHARCOAL}
          strokeWidth={2.3}
          strokeLinejoin="round"
        />
        {/* Tiny jaw teeth lines */}
        <line
          x1="29.5"
          y1="32"
          x2="29.5"
          y2="34.8"
          stroke={CHARCOAL}
          strokeWidth={2}
          strokeLinecap="round"
        />
        <line
          x1="34.5"
          y1="32"
          x2="34.5"
          y2="34.8"
          stroke={CHARCOAL}
          strokeWidth={2}
          strokeLinecap="round"
        />

        {/* Round dot eyes with highlight */}
        <g className="crypt-mascot-eye">
          <circle cx="27.2" cy="22.5" r="2.4" fill={CHARCOAL} />
          <circle cx="26.4" cy="21.6" r="0.9" fill="#ffffff" />
          <circle cx="36.8" cy="22.5" r="2.4" fill={CHARCOAL} />
          <circle cx="36" cy="21.6" r="0.9" fill="#ffffff" />
        </g>

        {renderRoleProp(role)}
      </g>

      {renderStateBadge(state)}
    </svg>
  );
}
