import type { LimitRunway, RunwayPoint } from "@t3tools/shared/usageLimitRunway";
import type { LimitPace, LimitPoolWindow } from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { type ReactNode, useState } from "react";
import { StyleSheet, View } from "react-native";
import { G, Line, Polygon, Polyline, Rect, Svg } from "react-native-svg";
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

/** The time today, "tomorrow at", a weekday within the week, or a date beyond. */
function formatAt(at: number, now: number) {
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY);
  const time = timeFormatter.format(at);
  if (days === 0) return time;
  if (days === 1) return `tomorrow at ${time}`;
  if (days > 1 && days < 7) return `${weekdayFormatter.format(at)} ${time}`;
  return `${dateFormatter.format(at)} ${time}`;
}

const SUCCESS = "text-emerald-600";

const PACE: Record<LimitPace, { readonly label: string; readonly className: string }> = {
  ahead: { label: "Slow down", className: "text-warning-foreground" },
  on: { label: "On pace", className: "text-foreground" },
  under: { label: "Room to spare", className: SUCCESS },
};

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

function ResetIn({ at, now, strong }: { at: number; now: number; strong: boolean }) {
  return (
    <View className="flex-row items-center gap-1">
      <SymbolView
        name="arrow.clockwise"
        size={strong ? 12 : 10}
        tintColorClassName={strong ? "accent-foreground" : "accent-foreground-muted"}
      />
      <Text
        className={cn("text-xs tabular-nums", strong ? "text-foreground" : "text-foreground-muted")}
      >
        {formatDuration(at - now)}
      </Text>
    </View>
  );
}

export type RunwayLimit = {
  readonly window: LimitPoolWindow;
  readonly label: string;
  readonly runway: LimitRunway | null;
  /** Its banked resets, or its accounts' rows when those show. */
  readonly banked: ReactNode;
  readonly accounts: ReactNode;
};

/** A provider's lead limit charted over time, with its other limits as rows under the chart. */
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
  const reset = nextRefill(window, now);
  const out = window.remainingPercent === 0;
  const verdict = out
    ? reset !== undefined
      ? { label: `Out until ${formatAt(reset, now)}`, className: "text-warning-foreground" }
      : { label: "Out", className: "text-warning-foreground" }
    : runway?.pace
      ? PACE[runway.pace]
      : runway && !runway.paced && runway.out
        ? {
            label: `Runs out ${formatAt(runway.out.at, now)}`,
            className: "text-warning-foreground",
          }
        : null;
  const burn = burnText(runway);
  const safe = runway?.paced && !out ? runway.safe : null;
  // Limits on the lead's clock share its chart, as fainter lines.
  const overlays = runway?.paced
    ? rows.flatMap((row) =>
        row.runway?.paced && Math.abs(row.runway.to - runway.to) < HOUR
          ? [{ label: row.label, runway: row.runway }]
          : [],
      )
    : [];
  const rowsBanked = rows.some((row) => row.banked !== null);
  return (
    <View
      className={cn(!first && "border-t border-separator pt-5")}
      style={first ? undefined : { borderTopWidth: StyleSheet.hairlineWidth }}
    >
      <View className="min-h-7 flex-row items-center gap-2.5">
        {icon}
        <Text
          numberOfLines={1}
          className={cn("min-w-0 flex-1 text-sm font-t3-medium", verdict?.className)}
        >
          {verdict?.label ?? ""}
        </Text>
        <Text className="text-sm tabular-nums text-foreground">{window.remainingPercent}%</Text>
        {reset !== undefined ? <ResetIn at={reset} now={now} strong /> : null}
        {lead.banked}
        {actions}
      </View>
      {runway ? (
        <RunwayChart
          runway={runway}
          remaining={window.remainingPercent}
          overlays={overlays}
          color={color}
          now={now}
          label={lead.label}
        />
      ) : (
        <LimitBar
          className="mt-4"
          color={color}
          remaining={window.remainingPercent}
          pace={window.paceRemainingPercent}
          size="limit"
          label={`${lead.label}: ${window.remainingPercent}% left`}
        />
      )}
      {burn !== null || safe ? (
        <View className="mt-2 flex-row flex-wrap justify-between gap-x-4 gap-y-0.5">
          <Text className="text-xs tabular-nums text-foreground-muted">
            {burn !== null ? (
              <>
                Using <Text className="text-xs font-t3-medium text-foreground">{burn}</Text>
              </>
            ) : null}
          </Text>
          {safe ? (
            <Text className="text-xs tabular-nums text-foreground-muted">
              {runway?.pace === "ahead" ? "Stay under " : ""}
              <Text className="text-xs font-t3-medium text-foreground">
                {formatRate(safe.perDay)}/day
              </Text>
              {runway?.pace === "ahead" ? " until " : " lasts until "}
              {formatAt(safe.until, now)}
            </Text>
          ) : runway && !runway.paced && !runway.out && burn !== null ? (
            <Text className="text-xs text-foreground-muted">Lasts at this rate</Text>
          ) : null}
        </View>
      ) : null}
      {lead.accounts ? <View className="mt-3">{lead.accounts}</View> : null}
      {rows.length > 0 ? (
        <View className="mt-3 gap-2">
          {rows.map((row) => {
            const rowReset = nextRefill(row.window, now);
            const rowBurn = burnText(row.runway);
            return (
              <View key={`${row.window.kind}:${row.window.id}`} className="gap-2">
                <View className="min-h-6 flex-row items-center gap-3">
                  <Text numberOfLines={1} className="w-20 text-xs text-foreground-muted">
                    {row.label}
                  </Text>
                  <LimitBar
                    className="min-w-8 flex-1"
                    color={color}
                    remaining={row.window.remainingPercent}
                    pace={row.window.paceRemainingPercent}
                    size="slim"
                    label={`${row.label}: ${row.window.remainingPercent}% left`}
                  />
                  <Text className="w-10 text-right text-xs tabular-nums text-foreground">
                    {row.window.remainingPercent}%
                  </Text>
                  {wide ? (
                    <Text className="w-16 text-right text-xs tabular-nums text-foreground-muted">
                      {rowBurn ?? ""}
                    </Text>
                  ) : null}
                  <View className="w-[72px] flex-row justify-end">
                    {rowReset !== undefined ? (
                      <ResetIn at={rowReset} now={now} strong={false} />
                    ) : (
                      <Text className="text-xs text-foreground-muted">unused</Text>
                    )}
                  </View>
                  {rowsBanked ? (
                    <View className="min-w-7 flex-row justify-end">{row.banked}</View>
                  ) : null}
                </View>
                {row.accounts}
              </View>
            );
          })}
        </View>
      ) : null}
      {notes ? <View className="mt-3">{notes}</View> : null}
    </View>
  );
}

/** Hours for spans under a day, weekday names centred on each day, or a date each week beyond. */
function axisTicks(from: number, to: number) {
  const ticks: Array<{ at: number; label: string }> = [];
  if (to - from < DAY) {
    const step = to - from <= 12 * HOUR ? 2 * HOUR : 4 * HOUR;
    for (let at = startOfDay(from); at < to; at += step) {
      if (at > from) ticks.push({ at, label: hourFormatter.format(at) });
    }
    return ticks;
  }
  const weekly = to - from <= 10 * DAY;
  for (
    let day = startOfDay(from) + DAY;
    day < to;
    day = startOfDay(day + (weekly ? 1.5 : 7.5) * DAY)
  ) {
    const at = weekly ? day + DAY / 2 : day;
    if (at > from && at < to) {
      ticks.push({ at, label: weekly ? weekdayFormatter.format(at) : dateFormatter.format(at) });
    }
  }
  return ticks;
}

const LABEL_WIDTH = 64;

/** Recorded balance, the projection ahead, refills, where the burn runs out and the safe pace. */
function RunwayChart({
  runway,
  remaining,
  overlays,
  color,
  now,
  label,
}: {
  readonly runway: LimitRunway;
  readonly remaining: number;
  readonly overlays: ReadonlyArray<{ readonly label: string; readonly runway: LimitRunway }>;
  readonly color: string;
  readonly now: number;
  readonly label: string;
}) {
  const [width, setWidth] = useState(0);
  const { color: warning } = useResolveClassNames("text-warning-foreground");
  const { color: border } = useResolveClassNames("text-border");
  const { color: muted } = useResolveClassNames("text-foreground-muted");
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
  const safe = runway.paced && remaining > 0 ? runway.safe : null;
  const centred = (left: number) => ({ left: left - LABEL_WIDTH / 2, width: LABEL_WIDTH });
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
              <Line x1={0} x2={width} y1={0.5} y2={0.5} stroke={border} strokeDasharray="3 3" />
              {outShown ? (
                <Rect
                  x={x(out.at)}
                  width={x(out.until) - x(out.at)}
                  height={CHART_HEIGHT}
                  fill={warning}
                  fillOpacity={0.12}
                />
              ) : null}
              {safe ? (
                <Line
                  x1={x(now)}
                  y1={y(remaining)}
                  x2={x(safe.until)}
                  y2={y(remaining - (safe.perDay * (safe.until - now)) / DAY)}
                  stroke={muted}
                  strokeOpacity={0.6}
                  strokeWidth={1}
                  strokeDasharray="1 3"
                />
              ) : null}
              {runway.past.map((stretch) => (
                <G key={stretch[0]!.at}>
                  <Polygon points={area(stretch)} fill={color} fillOpacity={0.2} />
                  <Polyline points={line(stretch)} fill="none" stroke={color} strokeWidth={2} />
                </G>
              ))}
              <Polygon points={area(runway.projection)} fill={color} fillOpacity={0.07} />
              <Polyline
                points={line(runway.projection)}
                fill="none"
                stroke={color}
                strokeWidth={1.5}
                strokeDasharray="4 3"
              />
              {overlays.map((overlay) => (
                <G key={overlay.label} opacity={0.55}>
                  {overlay.runway.past.map((stretch) => (
                    <Polyline
                      key={stretch[0]!.at}
                      points={line(stretch)}
                      fill="none"
                      stroke={color}
                      strokeWidth={1.25}
                    />
                  ))}
                  <Polyline
                    points={line(overlay.runway.projection)}
                    fill="none"
                    stroke={color}
                    strokeWidth={1}
                    strokeDasharray="3 3"
                  />
                </G>
              ))}
              <Line
                x1={0}
                x2={width}
                y1={CHART_HEIGHT - 0.5}
                y2={CHART_HEIGHT - 0.5}
                stroke={border}
              />
            </Svg>
            {outShown ? (
              <Text
                numberOfLines={1}
                className="absolute text-[10px] font-t3-medium text-warning-foreground"
                // It ends where the band starts, clear of the refill label at the band's end,
                // unless that would push it off the chart's left edge.
                style={
                  x(out.at) < width * 0.15
                    ? { top: -16, left: x(out.at) + 4 }
                    : { top: -16, right: width - x(out.at) + 4 }
                }
              >
                out {formatAt(out.at, now)}
              </Text>
            ) : null}
            <View
              pointerEvents="none"
              className="absolute bottom-0 w-px bg-foreground opacity-55"
              style={{ left: x(now), top: -6 }}
            />
            {overlays.map((overlay) => {
              const current = overlay.runway.projection[0]?.remaining;
              return current === undefined ? null : (
                <Text
                  key={overlay.label}
                  numberOfLines={1}
                  className="absolute text-[10px] font-t3-medium text-foreground-muted"
                  style={{ right: width - x(now) + 6, top: y(current) - 14 }}
                >
                  {overlay.label}
                </Text>
              );
            })}
            {runway.refills.map((refill) => {
              const top =
                runway.projection.findLast((point) => point.at === refill.at)?.remaining ?? 0;
              return (
                <Text
                  key={refill.at}
                  className="absolute text-center text-[10px] font-t3-medium tabular-nums text-foreground opacity-85"
                  style={{ top: y(top) - 15, ...centred(x(refill.at)) }}
                >
                  +{Math.round(refill.percent)}%
                </Text>
              );
            })}
          </>
        ) : null}
      </View>
      <View className="mt-1 h-4">
        {width > 0
          ? axisTicks(runway.from, runway.to).map((tick) => (
              <Text
                key={tick.at}
                numberOfLines={1}
                className="absolute text-center text-[10px] text-foreground-muted"
                style={centred(x(tick.at))}
              >
                {tick.label}
              </Text>
            ))
          : null}
      </View>
    </View>
  );
}
