import { useId } from "react";

interface BrandMarkProps {
  className?: string;
  /** Accessible name. Omit when the mark sits beside the brand wordmark. */
  title?: string;
}

/**
 * UltimateAgents brand mark — the "ascent ligature".
 *
 * A single unbroken stroke draws a U that climbs straight into the A:
 * the runtime bowl becomes the foundation for the upward stroke. The mark
 * lives on a deep-teal squircle so it reads the same in dark and light UI,
 * as a favicon, and on an installed app tile.
 *
 * Keep the geometry in sync with dashboard/public/favicon.svg.
 */
export function BrandMark({ className, title }: BrandMarkProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const id = (name: string) => `ua-${name}-${uid}`;
  const ink = `url(#${id("ink")})`;

  return (
    <svg
      className={className}
      viewBox="0 0 64 64"
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable="false"
    >
      <defs>
        <linearGradient id={id("bg")} x1="7" y1="3" x2="57" y2="62" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#143c40" />
          <stop offset=".5" stopColor="#0c2835" />
          <stop offset="1" stopColor="#09192c" />
        </linearGradient>
        <radialGradient id={id("mint")} cx=".13" cy=".05" r=".95">
          <stop offset="0" stopColor="#8ff7d6" stopOpacity=".24" />
          <stop offset=".55" stopColor="#3ccac3" stopOpacity=".06" />
          <stop offset="1" stopColor="#3ccac3" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={id("violet")} cx=".95" cy=".98" r=".62">
          <stop offset="0" stopColor="#809dff" stopOpacity=".18" />
          <stop offset="1" stopColor="#809dff" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={id("edge")} x1="10" y1="2" x2="56" y2="62" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#d5fff0" stopOpacity=".5" />
          <stop offset=".42" stopColor="#7bd8d0" stopOpacity=".12" />
          <stop offset="1" stopColor="#7fb7e8" stopOpacity=".2" />
        </linearGradient>
        <linearGradient id={id("ink")} x1="14" y1="10" x2="51" y2="55" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#dcffef" />
          <stop offset=".32" stopColor="#8bf5d8" />
          <stop offset=".66" stopColor="#4bd9d6" />
          <stop offset="1" stopColor="#69b8ff" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="15.5" fill={`url(#${id("bg")})`} />
      <rect width="64" height="64" rx="15.5" fill={`url(#${id("mint")})`} />
      <rect width="64" height="64" rx="15.5" fill={`url(#${id("violet")})`} />
      <g transform="translate(32 32) scale(1.035) translate(-32 -32)">
        <path
          d="M15 15v23.2c0 7.8 4.2 12 8.8 12 4.8 0 8.2-4.2 8.2-12V13.5l17.5 37"
          fill="none"
          stroke={ink}
          strokeWidth="7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path d="M32 38.3h11.7" fill="none" stroke={ink} strokeWidth="7" strokeLinecap="round" />
      </g>
      <rect x=".75" y=".75" width="62.5" height="62.5" rx="14.75" fill="none" stroke={`url(#${id("edge")})`} strokeWidth="1.5" />
    </svg>
  );
}
