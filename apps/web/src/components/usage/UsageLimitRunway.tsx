import type { LimitRunway, RunwayPoint } from "@t3tools/shared/usageLimitRunway";
import type { LimitPace, LimitPoolWindow } from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import type { TimestampFormat } from "@t3tools/contracts";
import { RotateCwIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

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
  if (days < 0 || days > 6) return formatUpcomingTimestamp(iso, timestampFormat, now);
  const time = formatShortTimestamp(iso, timestampFormat);
  return days === 0 ? time : `${weekdayFormatter.format(at)} ${time}`;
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
  /** Its banked resets, unless its accounts' rows carry them. */
  readonly banked: ReactNode;
  /** `RunwayRow`s for its accounts, when it pools several. */
  readonly accounts: ReactNode;
};

/** One line of a provider's limits table; a limit's accounts sit under it in the same columns. */
export function RunwayRow({
  label,
  bar,
  percent,
  status,
  reset,
  banked,
  className,
  ...props
}: Omit<ComponentProps<"div">, "children"> & {
  readonly label: ReactNode;
  readonly bar: ReactNode;
  readonly percent: number;
  readonly status?: ReactNode;
  /** When quota next comes back; blank when nothing is due. */
  readonly reset: number | "unused" | null;
  readonly banked: ReactNode;
}) {
  return (
    <div className={cn("col-span-full grid grid-cols-subgrid items-center", className)} {...props}>
      {label}
      {bar}
      <span className="text-end">{percent}%</span>
      <span className="hidden text-end whitespace-nowrap @lg/pool:block">{status}</span>
      <span className="flex items-center justify-end gap-1 whitespace-nowrap text-muted-foreground">
        {typeof reset === "number" ? (
          <>
            <RotateCwIcon aria-hidden className="size-2.5" />
            {formatDuration(reset)}
          </>
        ) : (
          reset
        )}
      </span>
      <span className="-my-1 flex items-center justify-end gap-1">{banked}</span>
    </div>
  );
}

function Stat({
  label,
  value,
  warn = false,
}: {
  readonly label: string;
  readonly value: string;
  readonly warn?: boolean;
}) {
  return (
    <span className="flex items-baseline gap-1.5 whitespace-nowrap">
      <span className="text-muted-foreground">{label}</span>
      <span className={cn("font-medium", warn ? "text-warning" : "text-foreground")}>{value}</span>
    </span>
  );
}

/** A provider's lead limit charted over time, above a table of all its limits. */
export function ProviderRunway({
  icon,
  account,
  actions,
  lead,
  rows,
  color,
  now,
  notes,
}: {
  readonly icon: ReactNode;
  /** The pool's only account, named once here since it has no rows of its own. */
  readonly account: ReactNode;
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
  const runsOut = !out && runway?.out && runway.out.at < runway.to ? runway.out.at : null;
  const verdict = out
    ? {
        label: reset !== undefined ? `Out until ${at(reset)}` : "Out",
        className: "text-warning",
      }
    : runsOut !== null && runway?.pace !== "on" && runway?.pace !== "under"
      ? { label: `Runs out ${at(runsOut)}`, className: "text-warning" }
      : runway?.pace
        ? PACE[runway.pace]
        : null;
  const burn = burnText(runway);
  const safe = runway?.paced && !out ? runway.safe : null;
  const stats =
    burn !== null || safe ? (
      <>
        {burn !== null ? <Stat label="Using" value={burn} warn={runway?.pace === "ahead"} /> : null}
        {safe ? <Stat label="Safe pace" value={`${formatRate(safe.perDay)}/day`} /> : null}
      </>
    ) : null;
  return (
    <section className="@container/pool flex flex-col border-t border-border/45 pt-6 text-xs tabular-nums first:border-t-0 first:pt-0">
      <header className="flex min-h-7 items-center gap-2.5">
        {icon}
        {verdict ? (
          <span className={cn("truncate text-sm font-medium", verdict.className)}>
            {verdict.label}
          </span>
        ) : null}
        {account ? (
          <span className="flex min-w-0 items-center text-muted-foreground">{account}</span>
        ) : null}
        <span className="ms-auto flex shrink-0 items-center gap-5">
          {stats ? <span className="hidden items-center gap-5 @lg/pool:flex">{stats}</span> : null}
          {actions}
        </span>
      </header>
      {stats ? (
        <div className="mt-1 flex flex-wrap gap-x-5 gap-y-0.5 @lg/pool:hidden">{stats}</div>
      ) : null}
      {runway ? (
        <RunwayChart
          runway={runway}
          remaining={window.remainingPercent}
          color={color}
          now={now}
          label={lead.label}
        />
      ) : null}
      <div className="mt-5 grid grid-cols-[minmax(0,auto)_minmax(2rem,1fr)_auto_auto_auto] gap-x-4 gap-y-3.5 @lg/pool:grid-cols-[9rem_minmax(3rem,1fr)_auto_auto_auto_auto]">
        {[lead, ...rows].map((row) => {
          const rowOut =
            row.window.remainingPercent > 0 && row.runway?.out && row.runway.out.at < row.runway.to
              ? row.runway.out.at
              : null;
          const rowReset = nextRefill(row.window, now);
          return (
            <div
              key={`${row.window.kind}:${row.window.id}`}
              className="col-span-full grid grid-cols-subgrid gap-y-2"
            >
              <RunwayRow
                label={
                  <span
                    className={cn(
                      "max-w-44 truncate",
                      row === lead ? "font-medium text-foreground" : "text-foreground/80",
                    )}
                  >
                    {row.label}
                  </span>
                }
                bar={
                  <LimitBar
                    color={color}
                    remaining={row.window.remainingPercent}
                    pace={row.window.paceRemainingPercent}
                    size="limit"
                    label={`${row.label}: ${row.window.remainingPercent}% left`}
                  />
                }
                percent={row.window.remainingPercent}
                // The header already says when the lead limit runs out.
                status={
                  row !== lead && rowOut !== null ? (
                    <span className="font-medium text-warning">out {at(rowOut)}</span>
                  ) : (
                    <span className="text-muted-foreground">{burnText(row.runway)}</span>
                  )
                }
                reset={
                  rowReset !== undefined
                    ? rowReset - now
                    : row.window.kind === "session"
                      ? "unused"
                      : null
                }
                banked={row.banked}
                className="text-foreground"
              />
              {row.accounts}
            </div>
          );
        })}
      </div>
      {notes ? <div className="mt-4">{notes}</div> : null}
    </section>
  );
}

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
  const { ticks, lines } = axis(runway.from, runway.to, timestampFormat);
  const out = runway.out;
  // Without a burn the projection is already drawn at the safe pace.
  const safe = runway.paced && remaining > 0 && runway.burnPerDay !== null ? runway.safe : null;
  const stroke = { vectorEffect: "non-scaling-stroke" } as const;
  return (
    <div
      role="img"
      aria-label={`${label} quota over time${
        out ? `, runs out ${formatAt(out.at, timestampFormat, now)} at this rate` : ""
      }`}
      className="mt-7 min-w-0"
    >
      <div className="relative h-28">
        {lines.map((at) => (
          <div
            key={at}
            className="absolute inset-y-0 border-s border-border/40"
            style={{ left: `${x(at)}%` }}
          />
        ))}
        <div className="absolute inset-x-0 top-0 border-t border-dashed border-border/60" />
        <div className="absolute inset-x-0 top-1/2 border-t border-dashed border-border/40" />
        {out && out.at < runway.to ? (
          <div
            className="absolute inset-y-0 bg-warning/10"
            style={{ left: `${x(out.at)}%`, width: `${x(out.until) - x(out.at)}%` }}
          />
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
              strokeOpacity={0.7}
              strokeWidth={1}
              strokeDasharray="1 4"
              strokeLinecap="round"
              {...stroke}
            />
          ) : null}
          {runway.past.map((stretch) => (
            <g key={stretch[0]!.at}>
              <polygon points={area(stretch)} fill={color} fillOpacity={0.16} />
              <polyline
                points={line(stretch)}
                fill="none"
                stroke={color}
                strokeWidth={2}
                strokeLinejoin="round"
                {...stroke}
              />
            </g>
          ))}
          <polygon points={area(runway.projection)} fill={color} fillOpacity={0.06} />
          <polyline
            points={line(runway.projection)}
            fill="none"
            stroke={color}
            strokeWidth={1.5}
            strokeDasharray="4 4"
            {...stroke}
          />
        </svg>
        <div className="absolute inset-x-0 bottom-0 border-b border-border" />
        {x(now) > 0 ? (
          <div
            className="absolute inset-y-0 w-px bg-foreground/25"
            style={{ left: `${x(now)}%` }}
          />
        ) : null}
        <div
          className="absolute size-2 -translate-1/2 rounded-full ring-2 ring-background"
          style={{ left: `${x(now)}%`, top: `${y(remaining)}%`, backgroundColor: color }}
        />
        {refillTops.map((refill) => (
          <span
            key={refill.at}
            className={cn(
              "absolute -translate-y-full pb-1 text-2xs whitespace-nowrap text-muted-foreground",
              // Near an edge the label hugs it instead of spilling past the chart.
              x(refill.at) > 94 ? "-translate-x-full" : x(refill.at) < 6 ? "" : "-translate-x-1/2",
            )}
            style={{ left: `${x(refill.at)}%`, top: `${y(refill.top)}%` }}
          >
            +{Math.round(refill.percent)}%
          </span>
        ))}
      </div>
      <div className="relative mt-1.5 h-4">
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

/**
 * Labels and the lines that divide them: hours for spans under a day, weekday names centred
 * between midnights, or a date each week beyond. Labels too near an edge to fit are left out.
 */
function axis(from: number, to: number, timestampFormat: TimestampFormat) {
  const ticks: Array<{ at: number; label: string }> = [];
  const lines: number[] = [];
  const inside = (at: number) => at > from && at < to;
  if (to - from < DAY) {
    const step = to - from <= 12 * HOUR ? 2 * HOUR : 4 * HOUR;
    const hourFormatter = new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      ...(timestampFormat === "locale" ? {} : { hour12: timestampFormat === "12-hour" }),
    });
    for (let at = startOfDay(from); at < to; at += step) {
      if (inside(at)) {
        ticks.push({ at, label: hourFormatter.format(at) });
        lines.push(at);
      }
    }
  } else {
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
  }
  const margin = (to - from) * 0.025;
  return { ticks: ticks.filter((tick) => tick.at - from > margin && to - tick.at > margin), lines };
}
