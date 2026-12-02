import { View } from "react-native";

import { cn } from "../../lib/cn";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { limitBarFill } from "./limitBarFill";

const SIZE = {
  lead: { height: 12, overshoot: 4, tick: 2 },
  limit: { height: 6, overshoot: 3, tick: 1.5 },
  slim: { height: 4, overshoot: 2, tick: 1 },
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
