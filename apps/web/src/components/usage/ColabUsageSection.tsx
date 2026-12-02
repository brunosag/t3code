import { useAtomValue } from "@effect/atom-react";
import type { ColabUsageSnapshot, EnvironmentId } from "@t3tools/contracts";
import {
  analyzeColabUsage,
  type ColabAnalysis,
  type ColabChartPoint,
  type ColabFifoBatch,
  type ColabHardwareSpend,
  type ColabWindowDays,
  formatComputeUnits,
  mergeColabUsageSnapshots,
} from "@t3tools/shared/colabUsage";
import { paceStandingLabel } from "@t3tools/client-runtime/usage-limit-controls";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { RotateCwIcon, SlidersHorizontalIcon } from "lucide-react";
import { type MouseEvent, useState } from "react";

import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { LIMIT_BAR_TONE, limitBarFill } from "./LimitBar";
import type { LimitsView } from "./usagePagePreferences";

const COLAB_COLOR = "#F9AB00";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WINDOW_OPTIONS: readonly ColabWindowDays[] = [7, 30, 90];

const shortDateFormatter = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const numericDateFormatter = new Intl.DateTimeFormat(undefined, {
  month: "numeric",
  day: "numeric",
});
const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

const colabUsageListAtom = environmentAtomList("web-colab-usage", (environmentId) =>
  serverEnvironment.colabUsage({ environmentId, input: {} }),
);

const colabConfigPermissionsAtom = environmentAtomList(
  "web-colab-usage-config-permissions",
  serverEnvironment.updateColabUsageConfig.permissionAtom,
);

function startOfDay(at: number): number {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function formatHardwareSummary(hardware: Readonly<Record<string, number>>): string {
  return Object.entries(hardware)
    .filter(([, count]) => count > 0)
    .map(([label, count]) => (count > 1 ? `${count}x ${label}` : label))
    .join(", ");
}

function ColabIcon({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={cn("size-4 shrink-0", className)}
    >
      <path
        d="M7.5 16.5a4.5 4.5 0 1 1 3.18-7.68L12 10.14l1.32-1.32a4.5 4.5 0 1 1 0 6.36L12 13.86l-1.32 1.32A4.48 4.48 0 0 1 7.5 16.5Z"
        stroke={COLAB_COLOR}
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const VERDICT_TONE: Record<ColabAnalysis["verdict"]["kind"], string> = {
  out: "text-warning",
  tight: "text-warning",
  expiring: "text-warning",
  healthy: "text-success",
  idle: "text-foreground",
};

export function useColabUsage(environmentIds: readonly EnvironmentId[]) {
  const key = environmentIdsKey(environmentIds);
  const results = useAtomValue(colabUsageListAtom(key));
  const permissions = useAtomValue(colabConfigPermissionsAtom(key));

  const entries: Array<{
    readonly environmentId: EnvironmentId;
    readonly snapshot: ColabUsageSnapshot;
  }> = [];
  for (let i = 0; i < environmentIds.length; i++) {
    const result = results[i];
    if (!result) continue;
    const snapshot = AsyncResult.getOrElse(result, () => null);
    if (snapshot) entries.push({ environmentId: environmentIds[i]!, snapshot });
  }

  const merged = mergeColabUsageSnapshots(entries);
  if (!merged) return null;
  const primaryIndex = environmentIds.indexOf(merged.environmentId);
  return {
    environmentId: merged.environmentId,
    snapshot: merged.snapshot,
    canEdit: primaryIndex >= 0 && permissions[primaryIndex] === true,
  };
}

/**
 * Renders Colab compute units inside Usage -> Limits (a row of the Overview grid, a section in Runway)
 * whenever any selected connected environment has Colab available.
 */
export function ColabUsageSection({
  environmentIds,
  view,
  now,
}: {
  readonly environmentIds: readonly EnvironmentId[];
  readonly view: LimitsView;
  readonly now: number;
}) {
  const merged = useColabUsage(environmentIds);
  const updateConfig = useAtomCommand(
    serverEnvironment.updateColabUsageConfig,
    "Save Colab plan settings",
  );
  if (!merged) return null;

  const canEdit = merged.canEdit;

  const handleSaveConfig = async (next: {
    readonly monthlyGrant: number | null;
    readonly billingDay: number | null;
  }) => {
    const result = await updateConfig({
      environmentId: merged.environmentId,
      input: next,
    });
    if (result._tag === "Success") {
      for (const envId of environmentIds) {
        appAtomRegistry.refresh(serverEnvironment.colabUsage({ environmentId: envId, input: {} }));
      }
    }
  };

  return view === "overview" ? (
    <ColabOverviewRow
      snapshot={merged.snapshot}
      now={now}
      canEdit={canEdit}
      onSaveConfig={handleSaveConfig}
    />
  ) : (
    <ColabRunwaySection
      snapshot={merged.snapshot}
      now={now}
      canEdit={canEdit}
      onSaveConfig={handleSaveConfig}
    />
  );
}

/** Stacked 90-day FIFO bar when batches are known, or a single balance bar otherwise. */
function ColabTankBar({
  analysis,
  now,
  size,
}: {
  readonly analysis: ColabAnalysis;
  readonly now: number;
  readonly size: "lead" | "slim";
}) {
  const maxCap =
    analysis.plan.maxBank ??
    Math.max(analysis.balance, ...analysis.past.map((p) => p.balance), 100);
  const fillPct = maxCap > 0 ? Math.min(100, (analysis.balance / maxCap) * 100) : 0;
  const heightClass = size === "lead" ? "h-3" : "h-1.5";
  const hasMonthlyTicks = analysis.plan.maxBank !== null;

  return (
    <div
      role="img"
      aria-label={`Google Colab: ${formatComputeUnits(analysis.balance)} compute units left`}
      className={cn("relative rounded-full bg-foreground/10", LIMIT_BAR_TONE, heightClass)}
    >
      {analysis.batches.length > 0 && maxCap > 0 ? (
        <div
          className="absolute inset-y-0 left-0 flex overflow-hidden rounded-full"
          style={{ width: `${fillPct}%` }}
        >
          {analysis.batches.map((batch, index) => {
            const batchWidth =
              analysis.balance > 0 ? (batch.remaining / analysis.balance) * 100 : 0;
            const expiringSoon = batch.expiresAt !== null && batch.expiresAt - now <= 21 * DAY;
            const opacity = expiringSoon ? 0.95 : Math.max(0.45, 1 - index * 0.16);
            return (
              <div
                key={batch.id}
                className="h-full border-r border-background/50 last:border-r-0"
                style={{
                  width: `${batchWidth}%`,
                  backgroundColor: expiringSoon
                    ? "var(--color-warning)"
                    : `color-mix(in oklab, ${limitBarFill(COLAB_COLOR)} ${Math.round(opacity * 100)}%, var(--background))`,
                }}
              />
            );
          })}
        </div>
      ) : fillPct > 0 ? (
        <div
          className="absolute inset-y-0 left-0 rounded-full"
          style={{
            width: `${fillPct}%`,
            backgroundColor: limitBarFill(COLAB_COLOR),
          }}
        />
      ) : null}
      {analysis.pace !== null && maxCap > 0 ? (
        <span
          aria-hidden
          className={cn(
            "absolute -translate-x-1/2 rounded-full bg-foreground ring-1 ring-background",
            size === "lead" ? "-inset-y-1 w-0.5" : "-inset-y-[3px] w-[1.5px]",
          )}
          style={{
            left: `clamp(1px, ${(analysis.pace.evenBalance / maxCap) * 100}%, calc(100% - 1px))`,
          }}
        />
      ) : null}
      {hasMonthlyTicks ? (
        <>
          <span
            aria-hidden
            className="absolute inset-y-0 w-px bg-background/70"
            style={{ left: "33.333%" }}
          />
          <span
            aria-hidden
            className="absolute inset-y-0 w-px bg-background/70"
            style={{ left: "66.666%" }}
          />
        </>
      ) : null}
    </div>
  );
}

function ColabPlanForm({
  snapshot,
  onSave,
  onDone,
}: {
  readonly snapshot: ColabUsageSnapshot;
  readonly onSave: (next: {
    readonly monthlyGrant: number | null;
    readonly billingDay: number | null;
  }) => Promise<void>;
  readonly onDone?: () => void;
}) {
  const [grantText, setGrantText] = useState(
    snapshot.config.monthlyGrant !== undefined ? String(snapshot.config.monthlyGrant) : "",
  );
  const [dayText, setDayText] = useState(
    snapshot.config.billingDay !== undefined ? String(snapshot.config.billingDay) : "",
  );
  const [saving, setSaving] = useState(false);

  const parsedGrant = grantText.trim() === "" ? null : Number(grantText);
  const parsedDay = dayText.trim() === "" ? null : Number(dayText);
  const grantValid = parsedGrant === null || (Number.isFinite(parsedGrant) && parsedGrant > 0);
  const dayValid =
    parsedDay === null || (Number.isInteger(parsedDay) && parsedDay >= 1 && parsedDay <= 31);
  const valid = grantValid && dayValid;

  const submit = async () => {
    if (!valid || saving) return;
    setSaving(true);
    try {
      await onSave({ monthlyGrant: parsedGrant, billingDay: parsedDay });
      onDone?.();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium text-foreground">Plan schedule</span>
        <span className="text-2xs text-muted-foreground">
          Used to model rolling 90-day FIFO batches before refills are observed automatically.
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2.5">
        <label className="flex flex-col gap-1">
          <span className="text-2xs text-muted-foreground">Monthly grant (CU)</span>
          <Input
            type="number"
            min={1}
            step={50}
            placeholder="e.g. 2000"
            value={grantText}
            onChange={(event) => setGrantText(event.target.value)}
            aria-invalid={!grantValid}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-2xs text-muted-foreground">Billing day (1-31)</span>
          <Input
            type="number"
            min={1}
            max={31}
            step={1}
            placeholder="e.g. 15"
            value={dayText}
            onChange={(event) => setDayText(event.target.value)}
            aria-invalid={!dayValid}
          />
        </label>
      </div>
      <div className="flex items-center justify-end gap-2">
        {(snapshot.config.monthlyGrant !== undefined ||
          snapshot.config.billingDay !== undefined) && (
          <Button
            variant="ghost-muted"
            size="xs"
            disabled={saving}
            onClick={() => {
              setGrantText("");
              setDayText("");
              void onSave({ monthlyGrant: null, billingDay: null }).then(() => onDone?.());
            }}
          >
            Auto-detect
          </Button>
        )}
        <Button size="xs" disabled={!valid || saving} onClick={() => void submit()}>
          {saving ? "Saving..." : "Save"}
        </Button>
      </div>
    </div>
  );
}

function ColabOverviewRow({
  snapshot,
  now,
  canEdit,
  onSaveConfig,
}: {
  readonly snapshot: ColabUsageSnapshot;
  readonly now: number;
  readonly canEdit: boolean;
  readonly onSaveConfig: (next: {
    readonly monthlyGrant: number | null;
    readonly billingDay: number | null;
  }) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [editingPlan, setEditingPlan] = useState(false);
  const analysis = analyzeColabUsage(snapshot, now, 30);
  const hwLabel = formatHardwareSummary(analysis.hardware);
  const firstExpiry = analysis.projectedExpiries[0];
  const nextBatchExpiry = analysis.batches.find((b) => b.expiresAt !== null)?.expiresAt ?? null;

  // A VM can be assigned without spending units; only a rate that shows as non-zero counts.
  const burning = analysis.activeVms > 0 && analysis.burnPerHour >= 0.005;
  const offPace = analysis.pace !== null && analysis.pace.pace !== "on" ? analysis.pace : null;
  const secondary = burning
    ? {
        label: `${analysis.burnPerHour.toFixed(2)}/h`,
        text: "font-medium text-warning",
        dot: "bg-warning",
      }
    : offPace?.pace === "ahead"
      ? {
          label: paceStandingLabel({ ...offPace, out: false }, true),
          text: "font-medium text-warning",
          dot: "bg-warning",
        }
      : offPace
        ? {
            label: paceStandingLabel({ ...offPace, out: false }, true),
            text: "font-medium text-success",
            dot: "bg-success",
          }
        : null;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setEditingPlan(false);
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            className="col-span-full -mx-2 mt-8 grid cursor-pointer grid-cols-subgrid items-center rounded-lg px-2 py-2.5 text-start outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-popup-open:bg-accent/40"
          />
        }
        aria-label={`Google Colab: ${formatComputeUnits(analysis.balance)} compute units left. Show details`}
      >
        <span className="flex items-center">
          <ColabIcon className="size-5" />
        </span>
        <ColabTankBar analysis={analysis} now={now} size="lead" />
        {/* One cell across the figure columns, so a balance never widens the providers' percent column. */}
        <span className="col-[3/-1] flex items-center gap-x-3 @lg/limits:gap-x-4">
          <span className="text-sm text-foreground tabular-nums">
            {formatComputeUnits(analysis.balance)}{" "}
            <span className="text-2xs text-muted-foreground">CU</span>
          </span>
          {secondary ? (
            <span
              className={cn(
                "flex items-center gap-1.5 whitespace-nowrap text-xs tabular-nums",
                secondary.text,
              )}
            >
              <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", secondary.dot)} />
              {secondary.label}
            </span>
          ) : null}
          <span className="flex items-center gap-1 whitespace-nowrap text-xs tabular-nums">
            {firstExpiry ? (
              <span className="font-medium text-warning">
                exp {formatDuration(firstExpiry.at - now)}
              </span>
            ) : analysis.plan.nextRefillAt !== null ? (
              <span className="flex items-center gap-1 text-foreground">
                <RotateCwIcon aria-hidden className="size-3" />
                {formatDuration(analysis.plan.nextRefillAt - now)}
              </span>
            ) : nextBatchExpiry !== null ? (
              <span className="text-muted-foreground">{formatDuration(nextBatchExpiry - now)}</span>
            ) : null}
          </span>
        </span>
      </PopoverTrigger>
      <PopoverPopup side="bottom" width="md" className="max-w-[calc(100vw-2rem)]">
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-2">
            <ColabIcon className="size-4" />
            <span className="text-sm font-medium text-foreground">Google Colab</span>
            <span className="ms-auto text-sm font-medium text-foreground tabular-nums">
              {formatComputeUnits(analysis.balance)} CU
            </span>
            {canEdit ? (
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label="Configure Colab plan schedule"
                onClick={() => setEditingPlan((prev) => !prev)}
              >
                <SlidersHorizontalIcon className="size-3.5" aria-hidden />
              </Button>
            ) : null}
          </div>

          {editingPlan ? (
            <ColabPlanForm
              snapshot={snapshot}
              onSave={onSaveConfig}
              onDone={() => setEditingPlan(false)}
            />
          ) : (
            <>
              {analysis.activeVms > 0 ? (
                <div className="flex items-center justify-between rounded-md bg-accent/50 px-2.5 py-1.5 text-xs">
                  <span className="text-foreground">
                    {analysis.activeVms} active {analysis.activeVms === 1 ? "VM" : "VMs"}
                    {hwLabel ? ` (${hwLabel})` : ""}
                  </span>
                  <span className="font-medium text-warning tabular-nums">
                    {analysis.burnPerHour.toFixed(2)} CU/h
                  </span>
                </div>
              ) : null}

              <ColabBalanceChart analysis={analysis} now={now} compact />

              <FifoBatchesList
                analysis={analysis}
                now={now}
                canEdit={canEdit}
                onConfigure={() => setEditingPlan(true)}
              />

              {analysis.hardwareSpend.length > 0 ? (
                <HardwareSpendList
                  items={analysis.hardwareSpend.slice(0, 4)}
                  totalSpent={analysis.spentInWindow}
                  windowDays={30}
                />
              ) : null}

              {snapshot.error ? <p className="text-2xs text-warning">{snapshot.error}</p> : null}
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function ColabRunwaySection({
  snapshot,
  now,
  canEdit,
  onSaveConfig,
}: {
  readonly snapshot: ColabUsageSnapshot;
  readonly now: number;
  readonly canEdit: boolean;
  readonly onSaveConfig: (next: {
    readonly monthlyGrant: number | null;
    readonly billingDay: number | null;
  }) => Promise<void>;
}) {
  const [windowDays, setWindowDays] = useState<ColabWindowDays>(30);
  const [planOpen, setPlanOpen] = useState(false);
  const analysis = analyzeColabUsage(snapshot, now, windowDays);
  const hwLabel = formatHardwareSummary(analysis.hardware);

  return (
    <section className="@container/pool flex flex-col border-t border-border/45 pt-5">
      <header className="flex min-h-7 flex-wrap items-center gap-2.5">
        <ColabIcon className="size-4" />
        <span className="text-sm font-medium text-foreground">Colab</span>
        <span className={cn("truncate text-sm font-medium", VERDICT_TONE[analysis.verdict.kind])}>
          {analysis.verdict.label}
        </span>
        <span className="ms-auto flex shrink-0 items-center gap-2.5 text-xs whitespace-nowrap tabular-nums">
          {analysis.activeVms > 0 ? (
            <span className="rounded-full bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning">
              {hwLabel || `${analysis.activeVms} VM`} {analysis.burnPerHour.toFixed(1)}/h
            </span>
          ) : null}
          <span className="text-sm text-foreground">
            {formatComputeUnits(analysis.balance)}{" "}
            <span className="text-2xs text-muted-foreground">CU</span>
          </span>
          <ToggleGroup
            value={[String(windowDays)]}
            onValueChange={(next) => {
              const selected = Number(next[0]);
              if (selected === 7 || selected === 30 || selected === 90) {
                setWindowDays(selected);
              }
            }}
            size="sm"
            variant="outline"
          >
            {WINDOW_OPTIONS.map((days) => (
              <Toggle key={days} value={String(days)} aria-label={`${days}-day Colab window`}>
                {days}d
              </Toggle>
            ))}
          </ToggleGroup>
          {canEdit ? (
            <Popover open={planOpen} onOpenChange={setPlanOpen}>
              <PopoverTrigger
                render={
                  <Button
                    variant="ghost-muted"
                    size="icon-xs"
                    aria-label="Configure Colab plan schedule"
                  />
                }
              >
                <SlidersHorizontalIcon className="size-3.5" aria-hidden />
              </PopoverTrigger>
              <PopoverPopup side="bottom" align="end" width="sm">
                <ColabPlanForm
                  snapshot={snapshot}
                  onSave={onSaveConfig}
                  onDone={() => setPlanOpen(false)}
                />
              </PopoverPopup>
            </Popover>
          ) : null}
        </span>
      </header>

      <ColabBalanceChart analysis={analysis} now={now} />

      <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
        <span>
          {analysis.effectiveBurnPerDay !== null && analysis.effectiveBurnPerDay >= 0.1 ? (
            <>
              Using{" "}
              <span className="font-medium text-foreground">
                {formatComputeUnits(analysis.effectiveBurnPerDay)} CU/day
              </span>
            </>
          ) : (
            "No recent burn recorded"
          )}
        </span>
        <span className="flex flex-wrap items-center gap-3">
          {analysis.plan.nextRefillAt !== null ? (
            <span>
              Next refill{" "}
              <span className="font-medium text-foreground">
                {shortDateFormatter.format(analysis.plan.nextRefillAt)}
              </span>
            </span>
          ) : null}
          {analysis.plan.maxBank !== null ? (
            <span>
              90d cap{" "}
              <span className="font-medium text-foreground">
                {formatComputeUnits(analysis.plan.maxBank)} CU
              </span>
            </span>
          ) : null}
          {analysis.runsOutAt !== null ? (
            <span className="text-warning">
              Runs out {shortDateFormatter.format(analysis.runsOutAt)}
            </span>
          ) : null}
        </span>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-5 @md/pool:grid-cols-2">
        <FifoBatchesList
          analysis={analysis}
          now={now}
          canEdit={canEdit}
          onConfigure={() => setPlanOpen(true)}
        />
        <HardwareSpendList
          items={analysis.hardwareSpend}
          totalSpent={analysis.spentInWindow}
          windowDays={windowDays}
        />
      </div>

      {snapshot.error ? (
        <p className="mt-3 text-xs text-warning">Last refresh failed: {snapshot.error}</p>
      ) : null}
    </section>
  );
}

function ColabBalanceChart({
  analysis,
  now,
  compact = false,
}: {
  readonly analysis: ColabAnalysis;
  readonly now: number;
  readonly compact?: boolean;
}) {
  const [hoverPoint, setHoverPoint] = useState<ColabChartPoint | null>(null);
  const span = Math.max(1, analysis.to - analysis.from);
  const x = (at: number) =>
    ((Math.min(Math.max(at, analysis.from), analysis.to) - analysis.from) / span) * 100;
  const y = (balance: number) => 100 - Math.min(Math.max((balance / analysis.maxY) * 100, 0), 100);

  const polyline = (points: readonly ColabChartPoint[]) =>
    points.map((point) => `${x(point.at)},${y(point.balance)}`).join(" ");
  const polygon = (points: readonly ColabChartPoint[]) =>
    points.length > 0
      ? `${x(points[0]!.at)},100 ${polyline(points)} ${x(points.at(-1)!.at)},100`
      : "";

  const ticks = buildDateTicks(analysis.from, analysis.to);
  const allPoints = [...analysis.past, ...analysis.projection.slice(1)];
  const stroke = { vectorEffect: "non-scaling-stroke" } as const;
  const capY = analysis.plan.maxBank !== null ? y(analysis.plan.maxBank) : null;

  const handleMouseMove = (event: MouseEvent<HTMLDivElement>) => {
    if (compact || allPoints.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const targetAt = analysis.from + ratio * span;
    let nearest = allPoints[0]!;
    let bestDist = Math.abs(nearest.at - targetAt);
    for (const point of allPoints) {
      const dist = Math.abs(point.at - targetAt);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = point;
      }
    }
    setHoverPoint(nearest);
  };

  return (
    <div
      role="img"
      aria-label={`Colab compute units balance over time, currently ${formatComputeUnits(analysis.balance)} CU`}
      className={cn("min-w-0", compact ? "mt-1" : "mt-5")}
    >
      <div
        className={cn("relative select-none", compact ? "h-16" : "h-28")}
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHoverPoint(null)}
      >
        <div className="absolute inset-x-0 top-0 border-t border-dashed border-border/50" />
        {!compact ? (
          <span className="pointer-events-none absolute top-0.5 left-0 text-2xs text-muted-foreground/75 tabular-nums">
            {formatComputeUnits(analysis.maxY)} CU
          </span>
        ) : null}

        {capY !== null && capY > 8 && capY < 92 ? (
          <>
            <div
              className="pointer-events-none absolute inset-x-0 border-t border-dashed border-foreground/20"
              style={{ top: `${capY}%` }}
            />
            {!compact ? (
              <span
                className="pointer-events-none absolute right-0 -translate-y-full pb-0.5 text-2xs text-muted-foreground/75 tabular-nums"
                style={{ top: `${capY}%` }}
              >
                90d cap
              </span>
            ) : null}
          </>
        ) : null}

        {analysis.runsOutAt !== null && analysis.runsOutAt < analysis.to ? (
          <div
            className="pointer-events-none absolute inset-y-0 bg-warning/12"
            style={{
              left: `${x(analysis.runsOutAt)}%`,
              width: `${Math.max(1, x(analysis.recoversAt ?? analysis.to) - x(analysis.runsOutAt))}%`,
            }}
          />
        ) : null}

        <svg
          aria-hidden
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="absolute inset-0 size-full overflow-visible"
        >
          {analysis.past.length > 1 ? (
            <g>
              <polygon points={polygon(analysis.past)} fill={COLAB_COLOR} fillOpacity={0.18} />
              <polyline
                points={polyline(analysis.past)}
                fill="none"
                stroke={COLAB_COLOR}
                strokeWidth={2}
                {...stroke}
              />
            </g>
          ) : null}
          {analysis.projection.length > 1 ? (
            <g>
              <polygon
                points={polygon(analysis.projection)}
                fill={COLAB_COLOR}
                fillOpacity={0.07}
              />
              <polyline
                points={polyline(analysis.projection)}
                fill="none"
                stroke={COLAB_COLOR}
                strokeWidth={1.5}
                strokeDasharray="4 3"
                {...stroke}
              />
            </g>
          ) : null}
        </svg>

        <div className="absolute inset-x-0 bottom-0 border-b border-border" />
        <div
          className="pointer-events-none absolute -top-1 bottom-0 w-px bg-foreground/55"
          style={{ left: `${x(now)}%` }}
        />

        {!compact
          ? analysis.upcomingRefills.map((refill) => (
              <span
                key={refill.at}
                className="pointer-events-none absolute -translate-x-1/2 -translate-y-full pb-0.5 text-2xs font-medium text-foreground/85 tabular-nums"
                style={{ left: `${x(refill.at)}%`, top: `${y(refill.balanceAfter)}%` }}
              >
                +{formatComputeUnits(refill.amount)}
              </span>
            ))
          : null}

        {!compact
          ? analysis.projectedExpiries.map((expiry) => (
              <span
                key={expiry.at}
                className="pointer-events-none absolute top-0 -translate-x-1/2 -translate-y-full pb-0.5 text-2xs font-medium whitespace-nowrap text-warning tabular-nums"
                style={{ left: `${x(expiry.at)}%` }}
              >
                -{formatComputeUnits(expiry.amount)} exp
              </span>
            ))
          : null}

        {hoverPoint ? (
          <>
            <div
              className="pointer-events-none absolute inset-y-0 w-px bg-foreground/35"
              style={{ left: `${x(hoverPoint.at)}%` }}
            />
            <div
              className="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-background"
              style={{
                left: `${x(hoverPoint.at)}%`,
                top: `${y(hoverPoint.balance)}%`,
                backgroundColor: COLAB_COLOR,
              }}
            />
            <div
              className={cn(
                "pointer-events-none absolute -top-1 z-10 -translate-y-full rounded-md border border-border bg-popover px-2 py-1 text-2xs whitespace-nowrap text-popover-foreground shadow-sm tabular-nums",
                x(hoverPoint.at) > 75
                  ? "-translate-x-full"
                  : x(hoverPoint.at) < 25
                    ? "translate-x-0"
                    : "-translate-x-1/2",
              )}
              style={{ left: `${x(hoverPoint.at)}%` }}
            >
              <span className="font-medium text-foreground">
                {formatComputeUnits(hoverPoint.balance)} CU
              </span>{" "}
              <span className="text-muted-foreground">
                {hoverPoint.at > now
                  ? `est ${shortDateFormatter.format(hoverPoint.at)}`
                  : dateTimeFormatter.format(hoverPoint.at)}
              </span>
            </div>
          </>
        ) : null}
      </div>

      {!compact ? (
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
      ) : null}
    </div>
  );
}

function FifoBatchesList({
  analysis,
  now,
  canEdit,
  onConfigure,
}: {
  readonly analysis: ColabAnalysis;
  readonly now: number;
  readonly canEdit: boolean;
  readonly onConfigure: () => void;
}) {
  const projectedByExpiry = new Map(analysis.projectedExpiries.map((e) => [e.at, e.amount]));

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-medium text-foreground">90-day FIFO batches</span>
        {analysis.batches.some((b) => b.estimated) ? (
          <span className="text-2xs text-muted-foreground">Estimated from plan</span>
        ) : null}
      </div>

      {analysis.batches.length === 0 ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-border/50 px-3 py-2 text-xs text-muted-foreground">
          <span>Set monthly grant and billing day to track batch expirations.</span>
          {canEdit ? (
            <Button variant="ghost-muted" size="xs" onClick={onConfigure}>
              Configure
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {analysis.batches.map((batch) => (
            <FifoBatchRow
              key={batch.id}
              batch={batch}
              atRisk={batch.expiresAt !== null ? (projectedByExpiry.get(batch.expiresAt) ?? 0) : 0}
              now={now}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function FifoBatchRow({
  batch,
  atRisk,
  now,
}: {
  readonly batch: ColabFifoBatch;
  readonly atRisk: number;
  readonly now: number;
}) {
  const fillPct =
    batch.original > 0 ? Math.min(100, (batch.remaining / batch.original) * 100) : 100;
  const expiresSoon = batch.expiresAt !== null && batch.expiresAt - now <= 14 * DAY;
  const warned = atRisk >= 1 || expiresSoon;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 text-xs tabular-nums">
        <span className="text-foreground">
          {batch.grantedAt !== null
            ? `${shortDateFormatter.format(batch.grantedAt)} grant`
            : "Earlier balance"}
        </span>
        <span className="flex items-baseline gap-2">
          <span className="font-medium text-foreground">
            {formatComputeUnits(batch.remaining)} CU
          </span>
          {batch.expiresAt !== null ? (
            <span
              className={cn(
                "text-2xs",
                warned ? "font-medium text-warning" : "text-muted-foreground",
              )}
            >
              exp {shortDateFormatter.format(batch.expiresAt)} (
              {formatDuration(batch.expiresAt - now)})
            </span>
          ) : null}
        </span>
      </div>
      <div className="relative h-1.5 overflow-hidden rounded-full bg-foreground/10">
        <div
          className="absolute inset-y-0 left-0 rounded-full"
          style={{
            width: `${fillPct}%`,
            backgroundColor: warned
              ? "var(--color-warning)"
              : `color-mix(in oklab, ${COLAB_COLOR} 74%, var(--background))`,
          }}
        />
      </div>
    </div>
  );
}

function HardwareSpendList({
  items,
  totalSpent,
  windowDays,
}: {
  readonly items: readonly ColabHardwareSpend[];
  readonly totalSpent: number;
  readonly windowDays: ColabWindowDays;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          Spend by hardware ({windowDays}d)
        </span>
        {totalSpent >= 0.1 ? (
          <span className="text-2xs text-muted-foreground tabular-nums">
            {formatComputeUnits(totalSpent)} CU
          </span>
        ) : null}
      </div>

      {items.length === 0 ? (
        <p className="text-xs text-muted-foreground">No compute spend recorded in this window.</p>
      ) : (
        <div className="flex flex-col gap-2">
          {items.map((item) => (
            <div key={item.label} className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-2 text-xs tabular-nums">
                <span className="truncate text-foreground">{item.label}</span>
                <span className="flex items-baseline gap-2 shrink-0">
                  <span className="font-medium text-foreground">
                    {formatComputeUnits(item.units)} CU
                  </span>
                  <span className="text-2xs text-muted-foreground">
                    {Math.round(item.share * 100)}%
                  </span>
                </span>
              </div>
              <div className="relative h-1.5 overflow-hidden rounded-full bg-foreground/10">
                <div
                  className="absolute inset-y-0 left-0 rounded-full"
                  style={{
                    width: `${Math.max(2, Math.round(item.share * 100))}%`,
                    backgroundColor: `color-mix(in oklab, ${COLAB_COLOR} 70%, var(--background))`,
                  }}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function buildDateTicks(
  from: number,
  to: number,
): Array<{ readonly at: number; readonly label: string }> {
  const spanDays = (to - from) / DAY;
  const stepDays = spanDays <= 20 ? 3 : spanDays <= 70 ? 10 : 30;
  const ticks: Array<{ at: number; label: string }> = [];
  for (let day = startOfDay(from) + DAY; day < to; day = startOfDay(day + (stepDays + 0.5) * DAY)) {
    if (day > from + DAY * 0.5 && day < to - DAY * 0.5) {
      ticks.push({
        at: day,
        label: spanDays <= 20 ? shortDateFormatter.format(day) : numericDateFormatter.format(day),
      });
    }
  }
  return ticks;
}
