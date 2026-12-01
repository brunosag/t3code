import type { LimitRunway, RunwayPoint } from "@t3tools/shared/usageLimitRunway";
import type { LimitPace, LimitPoolWindow } from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import type { TimestampFormat } from "@t3tools/contracts";
import { RotateCwIcon } from "lucide-react";
import type { ReactNode } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatShortTimestamp, formatUpcomingTimestamp } from "../../timestampFormat";
import { LimitBar } from "./LimitBar";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const weekdayFormatter = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const dateFormatter = new Intl.DateTimeFormat(undefined, { month: "numeric", day: "numeric" });

function formatAt(at: number, timestampFormat: TimestampFormat, now: number) {
  const iso = new Date(at).toISOString();
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY);
  if (days < 2 || days > 6) return formatUpcomingTimestamp(iso, timestampFormat, now);
  return `${weekdayFormatter.format(at)} ${formatShortTimestamp(iso, timestampFormat)}`;
}

function startOfDay(at: number) {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

const PACE: Record<LimitPace, { readonly label: string; readonly className: string }> = {
  ahead: { label: "Slow down", className: "text-warning" },
  on: { label: "On pace", className: "text-foreground" },
  under: { label: "Room to spare", className: "text-success" },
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
}: {
  readonly icon: ReactNode;
  readonly actions: ReactNode;
  readonly lead: RunwayLimit;
  readonly rows: readonly RunwayLimit[];
  readonly color: string;
  readonly now: number;
  readonly notes: ReactNode;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const at = (time: number) => formatAt(time, timestampFormat, now);
  const { window, runway } = lead;
  const reset = nextRefill(window, now);
  const out = window.remainingPercent === 0;
  const verdict = out
    ? reset !== undefined
      ? { label: `Out until ${at(reset)}`, className: "text-warning" }
      : { label: "Out", className: "text-warning" }
    : runway?.pace
      ? PACE[runway.pace]
      : runway && !runway.paced && runway.out
        ? { label: `Runs out ${at(runway.out.at)}`, className: "text-warning" }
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
  return (
    <section className="@container/pool flex flex-col border-t border-border/45 pt-5 first:border-t-0 first:pt-0">
      <header className="flex min-h-7 items-center gap-2.5">
        {icon}
        {verdict ? (
          <span className={cn("truncate text-sm font-medium", verdict.className)}>
            {verdict.label}
          </span>
        ) : null}
        <span className="ms-auto flex shrink-0 items-center gap-3 text-xs whitespace-nowrap tabular-nums">
          <span className="text-sm text-foreground">{window.remainingPercent}%</span>
          {reset !== undefined ? (
            <span className="flex items-center gap-1 text-foreground">
              <RotateCwIcon aria-hidden className="size-3" />
              {formatDuration(reset - now)}
            </span>
          ) : null}
          {lead.banked}
          {actions}
        </span>
      </header>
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
        <div className="mt-2 flex flex-wrap justify-between gap-x-4 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
          <span>
            {burn !== null ? (
              <>
                Using <span className="font-medium text-foreground">{burn}</span>
              </>
            ) : null}
          </span>
          {safe ? (
            <span>
              {runway?.pace === "ahead" ? "Stay under " : ""}
              <span className="font-medium text-foreground">{formatRate(safe.perDay)}/day</span>
              {runway?.pace === "ahead" ? " until " : " lasts until "}
              {at(safe.until)}
            </span>
          ) : runway && !runway.paced && !runway.out && burn !== null ? (
            <span>Lasts at this rate</span>
          ) : null}
        </div>
      ) : null}
      {lead.accounts ? <div className="mt-3">{lead.accounts}</div> : null}
      {rows.length > 0 ? (
        <div className="mt-3 grid grid-cols-[minmax(0,auto)_minmax(2rem,1fr)_auto_auto_auto] items-center gap-x-3 gap-y-2 text-xs tabular-nums @md/pool:grid-cols-[minmax(0,auto)_minmax(3rem,1fr)_auto_auto_auto_auto]">
          {rows.map((row) => {
            const rowReset = nextRefill(row.window, now);
            const rowBurn = burnText(row.runway);
            return (
              <div
                key={`${row.window.kind}:${row.window.id}`}
                className="col-span-full grid grid-cols-subgrid items-center gap-y-2"
              >
                <span className="max-w-32 truncate text-muted-foreground">{row.label}</span>
                <LimitBar
                  color={color}
                  remaining={row.window.remainingPercent}
                  pace={row.window.paceRemainingPercent}
                  size="slim"
                  label={`${row.label}: ${row.window.remainingPercent}% left`}
                />
                <span className="text-end text-foreground">{row.window.remainingPercent}%</span>
                <span className="hidden text-end text-muted-foreground @md/pool:block">
                  {rowBurn ?? ""}
                </span>
                <span className="flex items-center justify-end gap-1 text-muted-foreground">
                  {rowReset !== undefined ? (
                    <>
                      <RotateCwIcon aria-hidden className="size-2.5" />
                      {formatDuration(rowReset - now)}
                    </>
                  ) : (
                    "unused"
                  )}
                </span>
                <span className="flex items-center justify-end">{row.banked}</span>
                {row.accounts ? <div className="col-span-full">{row.accounts}</div> : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {notes ? <div className="mt-3">{notes}</div> : null}
    </section>
  );
}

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
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const span = runway.to - runway.from;
  const x = (at: number) =>
    ((Math.min(Math.max(at, runway.from), runway.to) - runway.from) / span) * 100;
  const y = (left: number) => 100 - Math.min(Math.max(left, 0), 100);
  const line = (points: readonly RunwayPoint[]) =>
    points.map((point) => `${x(point.at)},${y(point.remaining)}`).join(" ");
  const area = (points: readonly RunwayPoint[]) =>
    points.length > 0 ? `${x(points[0]!.at)},100 ${line(points)} ${x(points.at(-1)!.at)},100` : "";
  const refillTops = runway.refills.map((refill) => ({
    ...refill,
    top: runway.projection.findLast((point) => point.at === refill.at)?.remaining ?? 0,
  }));
  const ticks = axisTicks(runway.from, runway.to, timestampFormat);
  const out = runway.out;
  const safe = runway.paced && remaining > 0 ? runway.safe : null;
  const stroke = { vectorEffect: "non-scaling-stroke" } as const;
  return (
    <div
      role="img"
      aria-label={`${label} quota over time${
        out ? `, runs out ${formatAt(out.at, timestampFormat, now)} at this rate` : ""
      }`}
      className="mt-6 min-w-0"
    >
      <div className="relative h-24">
        <div className="absolute inset-x-0 top-0 border-t border-dashed border-border/50" />
        {out && out.at < runway.to ? (
          <>
            <div
              className="absolute inset-y-0 bg-warning/12"
              style={{ left: `${x(out.at)}%`, width: `${x(out.until) - x(out.at)}%` }}
            />
            <span
              className={cn(
                "absolute -top-0.5 -translate-y-full text-2xs font-medium whitespace-nowrap text-warning",
                // It ends where the band starts, clear of the refill label at the band's end,
                // unless that would push it off the chart's left edge.
                x(out.at) < 15 ? "ps-1" : "-translate-x-full pe-1",
              )}
              style={{ left: `${x(out.at)}%` }}
            >
              out {formatAt(out.at, timestampFormat, now)}
            </span>
          </>
        ) : null}
        <svg
          aria-hidden
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="absolute inset-0 size-full overflow-visible"
        >
          {safe ? (
            <line
              x1={x(now)}
              y1={y(remaining)}
              x2={x(safe.until)}
              y2={y(remaining - (safe.perDay * (safe.until - now)) / DAY)}
              className="stroke-muted-foreground"
              strokeOpacity={0.6}
              strokeWidth={1}
              strokeDasharray="1 3"
              {...stroke}
            />
          ) : null}
          {runway.past.map((stretch) => (
            <g key={stretch[0]!.at}>
              <polygon points={area(stretch)} fill={color} fillOpacity={0.2} />
              <polyline
                points={line(stretch)}
                fill="none"
                stroke={color}
                strokeWidth={2}
                {...stroke}
              />
            </g>
          ))}
          <polygon points={area(runway.projection)} fill={color} fillOpacity={0.07} />
          <polyline
            points={line(runway.projection)}
            fill="none"
            stroke={color}
            strokeWidth={1.5}
            strokeDasharray="4 3"
            {...stroke}
          />
          {overlays.map((overlay) => (
            <g key={overlay.label} opacity={0.55}>
              {overlay.runway.past.map((stretch) => (
                <polyline
                  key={stretch[0]!.at}
                  points={line(stretch)}
                  fill="none"
                  stroke={color}
                  strokeWidth={1.25}
                  {...stroke}
                />
              ))}
              <polyline
                points={line(overlay.runway.projection)}
                fill="none"
                stroke={color}
                strokeWidth={1}
                strokeDasharray="3 3"
                {...stroke}
              />
            </g>
          ))}
        </svg>
        <div className="absolute inset-x-0 bottom-0 border-b border-border" />
        <div
          className="absolute -top-1.5 bottom-0 w-px bg-foreground/55"
          style={{ left: `${x(now)}%` }}
        />
        {overlays.map((overlay) => {
          const current = overlay.runway.projection[0]?.remaining;
          return current === undefined ? null : (
            <span
              key={overlay.label}
              className="absolute -translate-x-full -translate-y-full pe-1.5 text-2xs font-medium whitespace-nowrap text-muted-foreground"
              style={{ left: `${x(now)}%`, top: `${y(current)}%` }}
            >
              {overlay.label}
            </span>
          );
        })}
        {refillTops.map((refill) => (
          <span
            key={refill.at}
            className="absolute -translate-x-1/2 -translate-y-full pb-0.5 text-2xs font-medium text-foreground/85 tabular-nums"
            style={{ left: `${x(refill.at)}%`, top: `${y(refill.top)}%` }}
          >
            +{Math.round(refill.percent)}%
          </span>
        ))}
      </div>
      <div className="relative mt-1 h-4">
        {ticks.map((tick) => (
          <span
            key={tick.at}
            className="absolute -translate-x-1/2 text-2xs whitespace-nowrap text-muted-foreground"
            style={{ left: `${x(tick.at)}%` }}
          >
            {tick.label}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Hours for spans under a day, weekday names centred on each day, or a date each week beyond. */
function axisTicks(from: number, to: number, timestampFormat: TimestampFormat) {
  if (to - from < DAY) {
    const step = to - from <= 12 * HOUR ? 2 * HOUR : 4 * HOUR;
    const hourFormatter = new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      ...(timestampFormat === "locale" ? {} : { hour12: timestampFormat === "12-hour" }),
    });
    const ticks: Array<{ at: number; label: string }> = [];
    for (let at = startOfDay(from); at < to; at += step) {
      if (at > from) ticks.push({ at, label: hourFormatter.format(at) });
    }
    return ticks;
  }
  const weekly = to - from <= 10 * DAY;
  const ticks: Array<{ at: number; label: string }> = [];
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
