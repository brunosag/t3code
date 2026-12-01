import { cn } from "../../lib/utils";

const SIZE = {
  lead: { bar: "h-3", tick: "-inset-y-1 w-0.5" },
  limit: { bar: "h-1.5", tick: "-inset-y-[3px] w-[1.5px]" },
  slim: { bar: "h-1", tick: "-inset-y-0.5 w-px" },
} as const;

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
      className={cn("relative rounded-full bg-foreground/10", SIZE[size].bar, className)}
    >
      {fill > 0 ? (
        <div
          className="absolute inset-y-0 left-0 rounded-full"
          style={{
            width: `${fill}%`,
            backgroundColor: `color-mix(in oklab, ${color} 72%, var(--background))`,
          }}
        />
      ) : null}
      {pace !== null ? (
        <span
          aria-hidden
          className={cn("absolute -translate-x-1/2 rounded-full bg-foreground", SIZE[size].tick)}
          style={{ left: `clamp(1px, ${pace}%, calc(100% - 1px))` }}
        />
      ) : null}
    </div>
  );
}
