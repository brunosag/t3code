import type { LimitRunway, RunwayPoint } from "@t3tools/shared/usageLimitRunway";
import type { LimitPoolWindow } from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { type ReactNode, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { G, Line, Polygon, Polyline, Svg } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { LimitBar } from "./LimitBar";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CHART_HEIGHT = 96;
const timeFormatter = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const hourFormatter = new Intl.DateTimeFormat(undefined, { hour: "numeric" });
const weekdayFormatter = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const dateFormatter = new Intl.DateTimeFormat(undefined, { month: "numeric", day: "numeric" });

function startOfDay(at: number) {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** The time today, a weekday within the week, or a date beyond. */
function formatAt(at: number, now: number) {
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY);
  const time = timeFormatter.format(at);
  if (days === 0) return time;
  if (days > 0 && days < 7) return `${weekdayFormatter.format(at)} ${time}`;
  return `${dateFormatter.format(at)} ${time}`;
}

function formatRate(rate: number) {
  return rate > 0 && rate < 1 ? "<1%" : `${Math.round(rate)}%`;
}

/** Day-or-longer windows burn per day; sessions burn in bursts, so per hour. */
function burnText(runway: LimitRunway | null) {
  if (runway?.burnPerDay == null) return null;
  return runway.paced
    ? `${formatRate(runway.burnPerDay)}/day`
    : `${formatRate(runway.burnPerDay / 24)}/h`;
}

const nextRefill = (window: LimitPoolWindow, now: number) =>
  window.resets.find((reset) => reset.at > now && reset.restoresPercent > 0)?.at;

export type RunwayLimit = {
  readonly window: LimitPoolWindow;
  readonly label: string;
  readonly runway: LimitRunway | null;
  /** Its banked resets, unless its accounts' rows carry them. */
  readonly banked: ReactNode;
  /** `RunwayRow`s for its accounts, when it pools several. */
  readonly accounts: ReactNode;
  /** Opens its only account, which has no row of its own to tap. */
  readonly onPress?: () => void;
};

/** One line of a provider's limits table; a limit's accounts sit under it in the same columns. */
export function RunwayRow({
  label,
  bar,
  percent,
  status,
  reset,
  banked,
  wide,
  strong = false,
  dimmed = false,
  accessibilityLabel,
  onPress,
}: {
  readonly label: ReactNode;
  readonly bar: ReactNode;
  readonly percent: number;
  /** Shown on wide screens only. */
  readonly status?: ReactNode;
  /** Milliseconds until quota next comes back; blank when nothing is due. */
  readonly reset: number | "unused" | null;
  /** Undefined where no row of the table has banked resets, so the column is left out. */
  readonly banked: ReactNode | undefined;
  readonly wide: boolean;
  readonly strong?: boolean;
  readonly dimmed?: boolean;
  readonly accessibilityLabel?: string;
  readonly onPress?: () => void;
}) {
  const tone = strong ? "text-foreground" : "text-foreground-muted";
  const cells = (
    <>
      <View className={cn("flex-row items-center", wide ? "w-36" : "w-28")}>{label}</View>
      <View className="min-w-8 flex-1">{bar}</View>
      <Text numberOfLines={1} className={cn("w-11 text-right text-xs tabular-nums", tone)}>
        {percent}%
      </Text>
      {wide ? <View className="w-28 flex-row">{status}</View> : null}
      <View className="w-[60px] flex-row items-center gap-1">
        {typeof reset === "number" ? (
          <>
            <SymbolView
              name="arrow.clockwise"
              size={10}
              tintColorClassName="accent-foreground-muted"
            />
            <Text className="text-xs tabular-nums text-foreground-muted">
              {formatDuration(reset)}
            </Text>
          </>
        ) : reset === "unused" ? (
          <Text className="text-xs text-foreground-muted">unused</Text>
        ) : null}
      </View>
      {banked !== undefined ? (
        <View className="min-w-7 flex-row items-center gap-1">{banked}</View>
      ) : null}
    </>
  );
  const className = cn("min-h-7 flex-row items-center gap-3", dimmed && "opacity-45");
  return onPress ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint="Show account details"
      onPress={onPress}
      className={cn(className, "active:opacity-60")}
    >
      {cells}
    </Pressable>
  ) : (
    <View className={className}>{cells}</View>
  );
}

function Stat({ label, value, warn = false }: { label: string; value: string; warn?: boolean }) {
  return (
    <Text className="text-xs tabular-nums text-foreground-muted">
      {label}{" "}
      <Text
        className={cn(
          "text-xs font-t3-medium",
          warn ? "text-warning-foreground" : "text-foreground",
        )}
      >
        {value}
      </Text>
    </Text>
  );
}

/** A provider's lead limit charted over time, above a table of all its limits. */
export function ProviderRunway({
  icon,
  actions,
  lead,
  rows,
  color,
  now,
  notes,
  wide,
  first,
}: {
  readonly icon: ReactNode;
  readonly actions: ReactNode;
  readonly lead: RunwayLimit;
  readonly rows: readonly RunwayLimit[];
  readonly color: string;
  readonly now: number;
  readonly notes: ReactNode;
  readonly wide: boolean;
  readonly first: boolean;
}) {
  const { window, runway } = lead;
  const burn = burnText(runway);
  const safe = runway?.paced && window.remainingPercent > 0 ? runway.safe : null;
  const all = [lead, ...rows];
  const anyBanked = all.some((row) => row.banked !== null || row.accounts !== null);
  return (
    <View
      className={cn(!first && "border-t border-separator pt-5")}
      style={first ? undefined : { borderTopWidth: StyleSheet.hairlineWidth }}
    >
      <View className="min-h-7 flex-row items-center gap-2.5">
        {icon}
        <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-4 gap-y-0.5">
          {burn !== null ? (
            <Stat label="Using" value={burn} warn={runway?.pace === "ahead"} />
          ) : null}
          {safe ? <Stat label="Safe pace" value={`${formatRate(safe.perDay)}/day`} /> : null}
        </View>
        {actions}
      </View>
      {runway ? (
        <RunwayChart
          runway={runway}
          remaining={window.remainingPercent}
          color={color}
          now={now}
          label={lead.label}
        />
      ) : null}
      <View className="mt-3 gap-1.5">
        {all.map((row) => {
          const strong = row === lead;
          const rowOut =
            row.window.remainingPercent > 0 && row.runway?.out && row.runway.out.at < row.runway.to
              ? row.runway.out.at
              : null;
          const rowReset = nextRefill(row.window, now);
          const rowBurn = burnText(row.runway);
          return (
            <View key={`${row.window.kind}:${row.window.id}`}>
              <RunwayRow
                wide={wide}
                strong={strong}
                label={
                  // Two lines, so limits that differ only at the end ("… (5-hour)") stay apart.
                  <Text
                    numberOfLines={2}
                    className={cn(
                      "min-w-0 shrink text-xs",
                      strong ? "font-t3-medium text-foreground" : "text-foreground-muted",
                    )}
                  >
                    {row.label}
                  </Text>
                }
                bar={
                  <LimitBar
                    className={strong ? undefined : "opacity-60"}
                    color={color}
                    remaining={row.window.remainingPercent}
                    pace={row.window.paceRemainingPercent}
                    size={strong ? "limit" : "hair"}
                    label={`${row.label}: ${row.window.remainingPercent}% left`}
                  />
                }
                percent={row.window.remainingPercent}
                // The chart already says when the lead limit runs out.
                status={
                  !strong && rowOut !== null ? (
                    <Text numberOfLines={1} className="text-xs text-warning-foreground">
                      out {formatAt(rowOut, now)}
                    </Text>
                  ) : rowBurn !== null ? (
                    <Text className="text-xs tabular-nums text-foreground-muted">{rowBurn}</Text>
                  ) : null
                }
                reset={
                  rowReset !== undefined
                    ? rowReset - now
                    : row.window.kind === "session"
                      ? "unused"
                      : null
                }
                banked={anyBanked ? row.banked : undefined}
                {...(row.onPress
                  ? {
                      onPress: row.onPress,
                      accessibilityLabel: `${row.label}, ${row.window.remainingPercent}% left`,
                    }
                  : {})}
              />
              {row.accounts}
            </View>
          );
        })}
      </View>
      {notes ? <View className="mt-3">{notes}</View> : null}
    </View>
  );
}

/**
 * Labels and the lines that divide them: hours for spans under a day, weekday names centred
 * between midnights, or a date each week beyond.
 */
function axis(from: number, to: number) {
  const ticks: Array<{ at: number; label: string }> = [];
  const lines: number[] = [];
  const inside = (at: number) => at > from && at < to;
  if (to - from < DAY) {
    const step = to - from <= 12 * HOUR ? 2 * HOUR : 4 * HOUR;
    for (let at = startOfDay(from); at < to; at += step) {
      if (inside(at)) {
        ticks.push({ at, label: hourFormatter.format(at) });
        lines.push(at);
      }
    }
    return { ticks, lines };
  }
  const weekly = to - from <= 10 * DAY;
  for (
    let day = startOfDay(from) + DAY;
    day < to + DAY;
    day = startOfDay(day + (weekly ? 1.5 : 7.5) * DAY)
  ) {
    if (inside(day)) lines.push(day);
    const at = weekly ? day - DAY / 2 : day;
    if (inside(at)) {
      ticks.push({ at, label: weekly ? weekdayFormatter.format(at) : dateFormatter.format(at) });
    }
  }
  return { ticks, lines };
}

/** Diagonal strokes filling the chart's height between two x positions. */
function hatch(from: number, to: number) {
  const strokes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  for (let start = from - CHART_HEIGHT; start < to; start += 6) {
    const x1 = Math.max(from, start);
    const x2 = Math.min(to, start + CHART_HEIGHT);
    if (x2 > x1) {
      strokes.push({ x1, y1: CHART_HEIGHT - (x1 - start), x2, y2: CHART_HEIGHT - (x2 - start) });
    }
  }
  return strokes;
}

const LABEL_WIDTH = 64;
const TAG_WIDTH = 150;

/** Recorded balance, the projection ahead, refills, the safe pace and when the burn runs out. */
function RunwayChart({
  runway,
  remaining,
  color,
  now,
  label,
}: {
  readonly runway: LimitRunway;
  readonly remaining: number;
  readonly color: string;
  readonly now: number;
  readonly label: string;
}) {
  const [width, setWidth] = useState(0);
  const { color: border } = useResolveClassNames("text-border");
  const { color: muted } = useResolveClassNames("text-foreground-muted");
  const { color: foreground } = useResolveClassNames("text-foreground");
  const span = runway.to - runway.from;
  const x = (at: number) =>
    ((Math.min(Math.max(at, runway.from), runway.to) - runway.from) / span) * width;
  const y = (left: number) => ((100 - Math.min(Math.max(left, 0), 100)) / 100) * CHART_HEIGHT;
  const line = (points: readonly RunwayPoint[]) =>
    points.map((point) => `${x(point.at)},${y(point.remaining)}`).join(" ");
  const area = (points: readonly RunwayPoint[]) =>
    points.length > 0
      ? `${x(points[0]!.at)},${CHART_HEIGHT} ${line(points)} ${x(points.at(-1)!.at)},${CHART_HEIGHT}`
      : "";
  const out = runway.out;
  const outShown = out !== null && out.at < runway.to;
  // Without a burn the projection is already drawn at the safe pace.
  const safe = runway.paced && remaining > 0 && runway.burnPerDay !== null ? runway.safe : null;
  const { ticks, lines } = axis(runway.from, runway.to);
  // Near an edge a label hugs it instead of spilling past the chart.
  const within = (centre: number, size: number) => ({
    left: Math.max(0, Math.min(width - size, centre - size / 2)),
    width: size,
  });
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={`${label} quota over time${out ? `, runs out ${formatAt(out.at, now)} at this rate` : ""}`}
      className="min-w-0 pt-6"
    >
      <View
        style={{ height: CHART_HEIGHT }}
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      >
        {width > 0 ? (
          <>
            <Svg
              width={width}
              height={CHART_HEIGHT}
              accessible={false}
              style={{ position: "absolute", overflow: "visible" }}
            >
              {lines.map((at) => (
                <Line
                  key={at}
                  x1={x(at)}
                  x2={x(at)}
                  y1={0}
                  y2={CHART_HEIGHT}
                  stroke={border}
                  strokeOpacity={0.5}
                />
              ))}
              <Line x1={0} x2={width} y1={0.5} y2={0.5} stroke={border} strokeDasharray="3 3" />
              <Line
                x1={0}
                x2={width}
                y1={CHART_HEIGHT / 2}
                y2={CHART_HEIGHT / 2}
                stroke={border}
                strokeOpacity={0.6}
                strokeDasharray="3 3"
              />
              {outShown
                ? // Hatched, not tinted: the stretch holds nothing, and a warning tint glares.
                  hatch(x(out.at), x(out.until)).map((stroke) => (
                    <Line
                      key={`${stroke.x1}:${stroke.y1}`}
                      {...stroke}
                      stroke={foreground}
                      strokeOpacity={0.09}
                      strokeWidth={1}
                    />
                  ))
                : null}
              {safe ? (
                <Line
                  x1={x(now)}
                  y1={y(remaining)}
                  x2={x(safe.until)}
                  y2={y(remaining - (safe.perDay * (safe.until - now)) / DAY)}
                  stroke={muted}
                  strokeOpacity={0.7}
                  strokeWidth={1}
                  strokeDasharray="1 4"
                  strokeLinecap="round"
                />
              ) : null}
              {runway.past.map((stretch) => (
                <G key={stretch[0]!.at}>
                  <Polygon points={area(stretch)} fill={color} fillOpacity={0.16} />
                  <Polyline
                    points={line(stretch)}
                    fill="none"
                    stroke={color}
                    strokeWidth={2}
                    strokeLinejoin="round"
                  />
                </G>
              ))}
              <Polygon points={area(runway.projection)} fill={color} fillOpacity={0.06} />
              <Polyline
                points={line(runway.projection)}
                fill="none"
                stroke={color}
                strokeWidth={1.5}
                strokeDasharray="4 4"
              />
              <Line
                x1={0}
                x2={width}
                y1={CHART_HEIGHT - 0.5}
                y2={CHART_HEIGHT - 0.5}
                stroke={border}
              />
            </Svg>
            {x(now) > 0 ? (
              <View
                pointerEvents="none"
                className="absolute top-0 bottom-0 w-px bg-foreground opacity-25"
                style={{ left: x(now) }}
              />
            ) : null}
            <View
              pointerEvents="none"
              className="absolute size-2.5 rounded-full border-2 border-screen"
              style={{ left: x(now) - 5, top: y(remaining) - 5, backgroundColor: color }}
            />
            {outShown ? (
              <>
                <View
                  pointerEvents="none"
                  className="absolute size-2 rounded-full border border-screen bg-foreground"
                  style={{ left: x(out.at) - 4, top: CHART_HEIGHT - 4 }}
                />
                <View
                  pointerEvents="none"
                  className="absolute items-center"
                  style={{ bottom: 12, ...within(x(out.at), TAG_WIDTH) }}
                >
                  <View
                    className="flex-row items-baseline gap-1.5 rounded-full border border-border bg-screen px-2 py-0.5"
                    style={
                      x(out.at) < TAG_WIDTH / 2
                        ? { alignSelf: "flex-start" }
                        : x(out.at) > width - TAG_WIDTH / 2
                          ? { alignSelf: "flex-end" }
                          : undefined
                    }
                  >
                    <Text className="text-[10px] text-foreground-muted">
                      {remaining > 0 ? "Out" : "Out until"}
                    </Text>
                    <Text className="text-[10px] font-t3-medium text-foreground">
                      {formatAt(remaining > 0 ? out.at : out.until, now)}
                    </Text>
                  </View>
                </View>
              </>
            ) : null}
            {runway.refills.map((refill) => {
              const top =
                runway.projection.findLast((point) => point.at === refill.at)?.remaining ?? 0;
              const centre = x(refill.at);
              return (
                <Text
                  key={refill.at}
                  className={cn(
                    "absolute text-[10px] tabular-nums text-foreground-muted",
                    centre < LABEL_WIDTH / 2
                      ? "text-left"
                      : centre > width - LABEL_WIDTH / 2
                        ? "text-right"
                        : "text-center",
                  )}
                  style={{ top: y(top) - 16, ...within(centre, LABEL_WIDTH) }}
                >
                  +{Math.round(refill.percent)}%
                </Text>
              );
            })}
          </>
        ) : null}
      </View>
      <View className="mt-1.5 h-4">
        {width > 0
          ? ticks
              .filter((tick) => x(tick.at) > 14 && x(tick.at) < width - 14)
              .map((tick) => (
                <Text
                  key={tick.at}
                  numberOfLines={1}
                  className="absolute text-center text-[10px] text-foreground-muted"
                  style={{ left: x(tick.at) - LABEL_WIDTH / 2, width: LABEL_WIDTH }}
                >
                  {tick.label}
                </Text>
              ))
          : null}
      </View>
    </View>
  );
}
