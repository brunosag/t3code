import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const SIZE = {
  lead: { bar: "h-3", tick: "-inset-y-1 w-0.5" },
  limit: { bar: "h-1.5", tick: "-inset-y-[3px] w-[1.5px]" },
  slim: { bar: "h-1", tick: "-inset-y-0.5 w-px" },
  hair: { bar: "h-0.5", tick: "-inset-y-[3px] w-px" },
} as const;

/** The lightness a colorless fill gets; colored fills sit below it (see `limitBarFill`). */
const LIMIT_BAR_TONE = "[--limit-bar-l:0.66] dark:[--limit-bar-l:0.8]";

/**
 * A provider's color at the shared bar brightness, keeping its hue and saturation. Saturated
 * colors look brighter than a gray of equal lightness, warm ones most, so they get less of it;
 * the weights were tuned by eye until the bars read as equally bright.
 */
const limitBarFill = (color: string) =>
  `oklch(from ${color} calc(var(--limit-bar-l) - c * (0.2 + 0.6 * cos(h * 1deg - 355deg))) c h)`;

/** A limit's share left in its provider's color, with a tick where even spending would be. */
export function LimitBar({
  color,
  remaining,
  pace,
  size,
  label,
  className,
}: {
  readonly color: string;
  readonly remaining: number;
  /** Share of the window left; no tick when the window has no clock. */
  readonly pace: number | null;
  readonly size: keyof typeof SIZE;
  readonly label: string;
  readonly className?: string;
}) {
  const fill = Math.max(0, Math.min(100, remaining));
  return (
    <div
      role="img"
      aria-label={pace === null ? label : `${label}, even pace ${pace}%`}
      className={cn(
        "relative rounded-full bg-foreground/10",
        LIMIT_BAR_TONE,
        SIZE[size].bar,
        className,
      )}
    >
      {fill > 0 ? (
        <div
          className="absolute inset-y-0 left-0 rounded-full"
          style={{ width: `${fill}%`, backgroundColor: limitBarFill(color) }}
        />
      ) : null}
      {pace !== null ? (
        <span
          aria-hidden
          // The outline keeps the tick readable over a fill as light as the tick itself.
          className={cn(
            "absolute -translate-x-1/2 rounded-full bg-foreground ring-1 ring-background",
            SIZE[size].tick,
          )}
          style={{ left: `clamp(1px, ${pace}%, calc(100% - 1px))` }}
        />
      ) : null}
    </div>
  );
}

function paceShades(fill: string, lighter: boolean) {
  return {
    base: `oklch(from ${fill} calc(l + var(${lighter ? "--limit-lift" : "--limit-base-shift"})) c h)`,
    spent: `color-mix(in oklab, ${fill} 32%, var(--background))`,
    spentNote: `color-mix(in oklab, ${fill} var(--limit-note-mix), var(--background))`,
    spare: `oklch(from ${fill} calc(l + var(--limit-spare-lift)) calc(c * 1.25) h)`,
  };
}

/**
 * A provider's bar colors around its pace: the fill, a faded shade for what was spent early and
 * a brighter one for what's to spare. `lighter` lifts fills that read dim at the shared
 * brightness; `brandInLight` keeps the color itself in light mode, where the shared tone would
 * darken it (Colab's yellow turns brown).
 */
export function paceBarColors(color: string, { lighter = false, brandInLight = false } = {}) {
  const dark = paceShades(limitBarFill(color), lighter);
  if (!brandInLight) return dark;
  const light = paceShades(color, false);
  return {
    base: `light-dark(${light.base}, ${dark.base})`,
    spent: `light-dark(${light.spent}, ${dark.spent})`,
    spentNote: `light-dark(${light.spentNote}, ${dark.spentNote})`,
    spare: `light-dark(${light.spare}, ${dark.spare})`,
  };
}

// Light mode keeps the shared fill: darkening it browns warm colors, lifting it fades them on white.
const PACE_BAR_TONE =
  "[--limit-note-mix:85%] [--limit-spare-lift:-0.05] [--limit-base-shift:0] [--limit-lift:0] dark:[--limit-note-mix:65%] dark:[--limit-spare-lift:0.06] dark:[--limit-base-shift:-0.07] dark:[--limit-lift:0.05]";

const PACE_SIZE = {
  lead: { bar: "h-3", knob: "h-[18px] w-1.5", note: "text-xs" },
  slim: { bar: "h-1.5", knob: "h-3 w-1", note: "text-2xs" },
} as const;

/** Vertical pill marking even pace along a `lead` or `slim` bar. */
export function PaceKnob({
  pace,
  size,
}: {
  readonly pace: number;
  readonly size: keyof typeof PACE_SIZE;
}) {
  const even = Math.max(0, Math.min(100, pace));
  return (
    <span
      aria-hidden
      className={cn(
        "absolute top-1/2 -translate-1/2 rounded-full bg-foreground shadow-sm shadow-black/25 dark:shadow-md dark:shadow-black/60",
        PACE_SIZE[size].knob,
      )}
      style={{ left: `clamp(3px, ${even}%, calc(100% - 3px))` }}
    />
  );
}

/**
 * A limit's share left with a knob at even pace. Off pace, the stretch between the fill and the
 * knob is shaded (faded when spent early, brighter when to spare) and `note` sits above it.
 */
export function PaceBar({
  color,
  lighter = false,
  brandInLight = false,
  remaining,
  pace,
  standing,
  note,
  size,
  label,
  title,
  fill,
}: {
  readonly color: string;
  readonly lighter?: boolean;
  readonly brandInLight?: boolean;
  readonly remaining: number;
  /** Share of the window left at even spending; no knob when the window has no clock. */
  readonly pace: number | null;
  readonly standing: "ahead" | "on" | "under" | null;
  readonly note: string | null;
  readonly size: keyof typeof PACE_SIZE;
  readonly label: string;
  readonly title?: string;
  /** Replaces the plain fill, for bars drawn in parts. */
  readonly fill?: ReactNode;
}) {
  const colors = paceBarColors(color, { lighter, brandInLight });
  const left = Math.max(0, Math.min(100, remaining));
  const even = pace === null ? null : Math.max(0, Math.min(100, pace));
  const ahead = even !== null && standing === "ahead" && even > left;
  const under = even !== null && standing === "under" && left > even;
  const mid = even === null ? 0 : (left + even) / 2;
  const sizing = PACE_SIZE[size];
  const root = {
    role: "img",
    "aria-label": label,
    className: cn("flex min-w-0 flex-col gap-1.5", LIMIT_BAR_TONE, PACE_BAR_TONE),
  };
  const content = (
    <>
      <div aria-hidden className={cn("relative h-4 tabular-nums", sizing.note)}>
        {note !== null && (ahead || under) ? (
          <span
            className="absolute bottom-0 whitespace-nowrap"
            style={{
              color: ahead ? colors.spentNote : colors.spare,
              // Near an end, the note hugs the edge instead of spilling past it.
              ...(mid < 6
                ? { left: 0 }
                : mid > 94
                  ? { right: 0 }
                  : { left: `${mid}%`, transform: "translateX(-50%)" }),
            }}
          >
            {note}
          </span>
        ) : null}
      </div>
      <div
        className={cn("relative rounded-full bg-foreground/5 dark:bg-foreground/10", sizing.bar)}
      >
        {ahead ? (
          <div
            className="absolute inset-y-0 left-0 rounded-s-full"
            style={{ width: `${even}%`, backgroundColor: colors.spent }}
          />
        ) : null}
        {fill ??
          (left > 0 ? (
            <div
              className="absolute inset-y-0 left-0 rounded-full"
              style={{ width: `${left}%`, backgroundColor: colors.base }}
            />
          ) : null)}
        {under ? (
          <div
            className="absolute inset-y-0 rounded-e-full"
            style={{ left: `${even}%`, width: `${left - even}%`, backgroundColor: colors.spare }}
          />
        ) : null}
        {even !== null ? <PaceKnob pace={even} size={size} /> : null}
      </div>
    </>
  );
  return title ? (
    <SharedTooltipTrigger render={<div {...root} />} label={title}>
      {content}
    </SharedTooltipTrigger>
  ) : (
    <div {...root}>{content}</div>
  );
}

/** The tone variables `paceBarColors` reads, for a bar drawn outside `PaceBar`. */
export const PACE_BAR_TONES = cn(LIMIT_BAR_TONE, PACE_BAR_TONE);
