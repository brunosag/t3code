import type { ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { limitBarFill, paceBarColors } from "./limitBarFill";

const SIZE = {
  lead: { height: 12, overshoot: 4, tick: 2 },
  limit: { height: 6, overshoot: 3, tick: 1.5 },
  slim: { height: 4, overshoot: 2, tick: 1 },
  hair: { height: 2, overshoot: 2, tick: 1 },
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
  const { height, overshoot, tick } = SIZE[size];
  const fill = Math.max(0, Math.min(100, remaining));
  const scheme = useAppearancePreferences().themeAppearance;
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={pace === null ? label : `${label}, even pace ${pace}%`}
      className={cn("rounded-full bg-foreground/10", className)}
      style={{ height }}
    >
      {fill > 0 ? (
        <View
          className="absolute top-0 bottom-0 left-0 rounded-full"
          style={{ width: `${fill}%`, backgroundColor: limitBarFill(color, scheme) }}
        />
      ) : null}
      {pace !== null ? (
        // The outline keeps the tick readable over a fill as light as the tick itself.
        <View
          className="absolute rounded-full border border-screen bg-foreground"
          style={{
            top: -overshoot - 1,
            bottom: -overshoot - 1,
            width: tick + 2,
            left: `${Math.max(0.5, Math.min(99.5, pace))}%`,
            marginLeft: -tick / 2 - 1,
          }}
        />
      ) : null}
    </View>
  );
}

const PACE_SIZE = {
  lead: { height: 12, knob: { width: 6, height: 18 }, note: "text-xs" },
  slim: { height: 6, knob: { width: 4, height: 12 }, note: "text-2xs" },
} as const;

/** Wide enough for any note, so centering it never wraps it. */
const NOTE_BOX = 160;

/**
 * A limit's share left with a knob at even pace, as web's `PaceBar`. Off pace, the stretch
 * between the fill and the knob is shaded (faded when spent early, brighter when to spare) and
 * `note` sits above it, beside `title` when there is one.
 */
export function PaceBar({
  color,
  lighter = false,
  remaining,
  pace,
  standing,
  note,
  size,
  label,
  title,
  renderFill,
}: {
  readonly color: string;
  readonly lighter?: boolean;
  readonly remaining: number;
  /** Share of the window left at even spending; no knob when the window has no clock. */
  readonly pace: number | null;
  readonly standing: "ahead" | "on" | "under" | null;
  readonly note: string | null;
  readonly size: keyof typeof PACE_SIZE;
  readonly label: string;
  readonly title?: ReactNode;
  /** Replaces the plain fill, for bars drawn in parts; gets the fill color. */
  readonly renderFill?: (base: string) => ReactNode;
}) {
  const scheme = useAppearancePreferences().themeAppearance;
  const colors = paceBarColors(color, scheme, lighter);
  const sizing = PACE_SIZE[size];
  const left = Math.max(0, Math.min(100, remaining));
  const even = pace === null ? null : Math.max(0, Math.min(100, pace));
  const ahead = even !== null && standing === "ahead" && even > left;
  const under = even !== null && standing === "under" && left > even;
  const mid = even === null ? 0 : (left + even) / 2;
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={label} className="gap-1.5">
      <View className="h-4 flex-row items-end">
        {title}
        {note !== null && (ahead || under) ? (
          <View
            pointerEvents="none"
            className={cn(
              "absolute bottom-0",
              mid < 8 ? "items-start" : mid > 92 ? "items-end" : "items-center",
            )}
            style={
              mid < 8
                ? { left: 0 }
                : mid > 92
                  ? { right: 0 }
                  : { left: `${mid}%`, width: NOTE_BOX, marginLeft: -NOTE_BOX / 2 }
            }
          >
            <Text
              numberOfLines={1}
              className={cn("tabular-nums", sizing.note)}
              style={
                ahead
                  ? { color: colors.fill, opacity: scheme === "dark" ? 0.65 : 0.85 }
                  : { color: colors.spare }
              }
            >
              {note}
            </Text>
          </View>
        ) : null}
      </View>
      <View
        className={cn("rounded-full", scheme === "dark" ? "bg-foreground/10" : "bg-foreground/5")}
        style={{ height: sizing.height }}
      >
        {ahead ? (
          // Opaque screen under the faded fill, so the track doesn't gray it.
          <View
            className="absolute top-0 bottom-0 left-0 overflow-hidden rounded-l-full bg-screen"
            style={{ width: `${even}%` }}
          >
            <View className="flex-1" style={{ backgroundColor: colors.fill, opacity: 0.32 }} />
          </View>
        ) : null}
        {renderFill ? (
          renderFill(colors.base)
        ) : left > 0 ? (
          <View
            className="absolute top-0 bottom-0 left-0 rounded-full"
            style={{ width: `${left}%`, backgroundColor: colors.base }}
          />
        ) : null}
        {under ? (
          <View
            className="absolute top-0 bottom-0 rounded-r-full"
            style={{
              left: `${even}%`,
              width: `${left - even}%`,
              backgroundColor: colors.spare,
            }}
          />
        ) : null}
        {even !== null ? (
          <View
            pointerEvents="none"
            className="absolute rounded-full bg-foreground"
            style={{
              top: (sizing.height - sizing.knob.height) / 2,
              width: sizing.knob.width,
              height: sizing.knob.height,
              left: `${Math.max(1, Math.min(99, even))}%`,
              marginLeft: -sizing.knob.width / 2,
              boxShadow:
                scheme === "dark" ? "0 1px 4px rgba(0,0,0,0.55)" : "0 1px 3px rgba(0,0,0,0.25)",
            }}
          />
        ) : null}
      </View>
    </View>
  );
}
