import { cn } from "../../lib/utils";

const SIZE = {
  lead: { bar: "h-3", tick: "-inset-y-1 w-0.5" },
  limit: { bar: "h-1.5", tick: "-inset-y-[3px] w-[1.5px]" },
  slim: { bar: "h-1", tick: "-inset-y-0.5 w-px" },
} as const;

/** The lightness a colorless fill gets; colored fills sit below it (see `limitBarFill`). */
export const LIMIT_BAR_TONE = "[--limit-bar-l:0.66] dark:[--limit-bar-l:0.8]";

/**
 * A provider's color at the shared bar brightness, keeping its hue and saturation. Saturated
 * colors look brighter than a gray of equal lightness, warm ones most, so they get less of it;
 * the weights were tuned by eye until the bars read as equally bright.
 */
export const limitBarFill = (color: string) =>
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
