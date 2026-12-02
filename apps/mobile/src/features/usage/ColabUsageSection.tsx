import { useAtomValue } from "@effect/atom-react";
import type { ColabUsageSnapshot, EnvironmentId } from "@t3tools/contracts";
import { environmentIdsKey } from "@t3tools/client-runtime/state/usage";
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
import { AsyncResult, Atom } from "effect/reactivity";
import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { G, Line, Path, Polygon, Polyline, Rect, Svg } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { limitBarFill } from "./limitBarFill";

const COLAB_COLOR = "#F9AB00";
const DAY = 24 * 3_600_000;
const CHART_HEIGHT = 104;
const WINDOW_OPTIONS: readonly { readonly value: ColabWindowDays; readonly label: string }[] = [
  { value: 7, label: "7d" },
  { value: 30, label: "30d" },
  { value: 90, label: "90d" },
];

const shortDateFormatter = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const numericDateFormatter = new Intl.DateTimeFormat(undefined, {
  month: "numeric",
  day: "numeric",
});

const colabUsageByKeyAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const ids = key === "" ? [] : (JSON.parse(key) as EnvironmentId[]);
    return ids.map((environmentId) => ({
      environmentId,
      result: get(serverEnvironment.colabUsage({ environmentId, input: {} })),
      canEdit: get(serverEnvironment.updateColabUsageConfig.permissionAtom(environmentId)),
    }));
  }).pipe(Atom.withLabel(`mobile:colab-usage:${key}`)),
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

function ColabIcon({ size = 20 }: { readonly size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M7.5 16.5a4.5 4.5 0 1 1 3.18-7.68L12 10.14l1.32-1.32a4.5 4.5 0 1 1 0 6.36L12 13.86l-1.32 1.32A4.48 4.48 0 0 1 7.5 16.5Z"
        stroke={COLAB_COLOR}
        strokeWidth={2.1}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

const VERDICT_TONE: Record<ColabAnalysis["verdict"]["kind"], string> = {
  out: "text-warning-foreground",
  tight: "text-warning-foreground",
  expiring: "text-warning-foreground",
  healthy: "text-emerald-600",
  idle: "text-foreground",
};

export function useColabUsage(environmentIds: readonly EnvironmentId[]) {
  const key = environmentIdsKey(environmentIds);
  const rows = useAtomValue(colabUsageByKeyAtom(key));
  const entries = rows.flatMap((row) => {
    const snapshot = AsyncResult.getOrElse(row.result, () => null);
    return snapshot ? [{ environmentId: row.environmentId, snapshot }] : [];
  });
  const merged = mergeColabUsageSnapshots(entries);
  if (!merged) return null;
  const primaryRow = rows.find((row) => row.environmentId === merged.environmentId);
  return {
    environmentId: merged.environmentId,
    snapshot: merged.snapshot,
    canEdit: primaryRow?.canEdit === true,
  };
}

export function ColabUsageSection({
  environmentIds,
  view,
  now,
  first = false,
}: {
  readonly environmentIds: readonly EnvironmentId[];
  readonly view: "overview" | "runway";
  readonly now: number;
  readonly first?: boolean;
}) {
  const colab = useColabUsage(environmentIds);
  const updateConfig = useAtomCommand(serverEnvironment.updateColabUsageConfig);
  if (!colab) return null;

  const handleSaveConfig = async (next: {
    readonly monthlyGrant: number | null;
    readonly billingDay: number | null;
  }) => {
    const result = await updateConfig({
      environmentId: colab.environmentId,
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
      snapshot={colab.snapshot}
      now={now}
      canEdit={colab.canEdit}
      onSaveConfig={handleSaveConfig}
    />
  ) : (
    <ColabRunwaySection
      snapshot={colab.snapshot}
      now={now}
      canEdit={colab.canEdit}
      first={first}
      onSaveConfig={handleSaveConfig}
    />
  );
}

function ColabTankBar({
  analysis,
  now,
}: {
  readonly analysis: ColabAnalysis;
  readonly now: number;
}) {
  const trackStyle = useResolveClassNames("bg-foreground");
  const scheme = useAppearancePreferences().themeAppearance;
  // The shared light tone turns Colab's yellow into a dark orange, so light mode keeps the brand color.
  const fill = scheme === "light" ? COLAB_COLOR : limitBarFill(COLAB_COLOR, scheme);
  const warningStyle = useResolveClassNames("text-warning-foreground");
  const warningColor = typeof warningStyle.color === "string" ? warningStyle.color : "#D97706";
  const maxCap =
    analysis.plan.maxBank ??
    Math.max(analysis.balance, ...analysis.past.map((p) => p.balance), 100);
  const fillPct = maxCap > 0 ? Math.min(100, (analysis.balance / maxCap) * 100) : 0;

  return (
    <View
      className="relative h-3 overflow-hidden rounded-full"
      style={{ backgroundColor: "rgba(128,128,128,0.16)" }}
    >
      {analysis.batches.length > 0 && maxCap > 0 ? (
        <View
          className="h-full flex-row overflow-hidden rounded-full"
          style={{ width: `${fillPct}%` }}
        >
          {analysis.batches.map((batch, index) => {
            const share = analysis.balance > 0 ? (batch.remaining / analysis.balance) * 100 : 0;
            const expiringSoon = batch.expiresAt !== null && batch.expiresAt - now <= 21 * DAY;
            return (
              <View
                key={batch.id}
                style={{
                  width: `${share}%`,
                  height: "100%",
                  backgroundColor: expiringSoon ? warningColor : fill,
                  opacity: expiringSoon ? 0.95 : Math.max(0.45, 1 - index * 0.16),
                }}
              />
            );
          })}
        </View>
      ) : fillPct > 0 ? (
        <View
          className="h-full rounded-full"
          style={{ width: `${fillPct}%`, backgroundColor: fill }}
        />
      ) : null}
      {analysis.pace !== null && maxCap > 0 ? (
        <View
          pointerEvents="none"
          className="border-x border-screen bg-foreground"
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: `${Math.max(0.5, Math.min(99.5, (analysis.pace.evenBalance / maxCap) * 100))}%`,
            width: 4,
            marginLeft: -2,
          }}
        />
      ) : null}
      {analysis.plan.maxBank !== null ? (
        <>
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: "33.333%",
              width: 1,
              backgroundColor:
                typeof trackStyle.backgroundColor === "string"
                  ? trackStyle.backgroundColor
                  : "#000",
              opacity: 0.25,
            }}
          />
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: "66.666%",
              width: 1,
              backgroundColor:
                typeof trackStyle.backgroundColor === "string"
                  ? trackStyle.backgroundColor
                  : "#000",
              opacity: 0.25,
            }}
          />
        </>
      ) : null}
    </View>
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
    <View className="gap-4">
      <Text className="text-xs text-foreground-muted">
        Used to model rolling 90-day FIFO batches before refills are observed automatically.
      </Text>
      <View className="flex-row gap-3">
        <View className="flex-1 gap-1.5">
          <Text className="text-xs text-foreground-muted">Monthly grant (CU)</Text>
          <TextInput
            keyboardType="numeric"
            placeholder="e.g. 2000"
            value={grantText}
            onChangeText={setGrantText}
            className="rounded-lg border border-border-subtle px-3 py-2 text-sm text-foreground"
          />
        </View>
        <View className="flex-1 gap-1.5">
          <Text className="text-xs text-foreground-muted">Billing day (1-31)</Text>
          <TextInput
            keyboardType="numeric"
            placeholder="e.g. 15"
            value={dayText}
            onChangeText={setDayText}
            className="rounded-lg border border-border-subtle px-3 py-2 text-sm text-foreground"
          />
        </View>
      </View>
      <View className="flex-row justify-end gap-3">
        {(snapshot.config.monthlyGrant !== undefined ||
          snapshot.config.billingDay !== undefined) && (
          <Pressable
            accessibilityRole="button"
            disabled={saving}
            onPress={() => {
              setGrantText("");
              setDayText("");
              void onSave({ monthlyGrant: null, billingDay: null }).then(() => onDone?.());
            }}
            className="min-h-10 justify-center px-3"
          >
            <Text className="text-sm text-foreground-muted">Auto-detect</Text>
          </Pressable>
        )}
        <Pressable
          accessibilityRole="button"
          disabled={!valid || saving}
          onPress={() => void submit()}
          className={cn(
            "min-h-10 justify-center rounded-lg bg-primary px-4",
            (!valid || saving) && "opacity-45",
          )}
        >
          <Text className="text-sm font-t3-medium text-primary-foreground">
            {saving ? "Saving..." : "Save"}
          </Text>
        </Pressable>
      </View>
    </View>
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

  // A VM can be assigned without spending units; only a rate that shows as non-zero counts.
  const burning = analysis.activeVms > 0 && analysis.burnPerHour >= 0.005;
  const offPace = analysis.pace !== null && analysis.pace.pace !== "on" ? analysis.pace : null;
  const secondary = burning
    ? {
        label: `${analysis.burnPerHour.toFixed(2)}/h${hwLabel ? ` (${hwLabel})` : ""}`,
        text: "text-adaptive-amber-500-400",
        dot: "bg-adaptive-amber-500-400",
      }
    : offPace?.pace === "ahead"
      ? {
          label: paceStandingLabel({ ...offPace, out: false }, true),
          text: "text-adaptive-amber-500-400",
          dot: "bg-adaptive-amber-500-400",
        }
      : offPace
        ? {
            label: paceStandingLabel({ ...offPace, out: false }, true),
            text: "text-adaptive-emerald-600-400",
            dot: "bg-adaptive-emerald-600-400",
          }
        : null;

  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Google Colab: ${formatComputeUnits(analysis.balance)} compute units left. Show details`}
        onPress={() => setOpen(true)}
        className="flex-row gap-3 py-3 active:opacity-60"
      >
        <View className="justify-center">
          <ColabIcon size={28} />
        </View>
        <View className="min-w-0 flex-1 gap-2">
          <View className="h-6 flex-row items-center gap-3">
            <Text className="text-xs tabular-nums text-foreground-muted">
              <Text className="text-[15px] font-t3-medium text-foreground">
                {formatComputeUnits(analysis.balance)}
              </Text>{" "}
              CU
            </Text>
            {secondary ? (
              <View className="min-w-0 shrink flex-row items-center gap-1.5">
                <View className={cn("size-1.5 rounded-full", secondary.dot)} />
                <Text
                  numberOfLines={1}
                  className={cn("text-xs font-t3-medium tabular-nums", secondary.text)}
                >
                  {secondary.label}
                </Text>
              </View>
            ) : null}
            <View className="flex-1" />
            {firstExpiry ? (
              <Text className="text-xs font-t3-medium tabular-nums text-adaptive-amber-500-400">
                exp {formatDuration(firstExpiry.at - now)}
              </Text>
            ) : analysis.plan.nextRefillAt !== null ? (
              <View className="flex-row items-center gap-1">
                <SymbolView
                  name="arrow.clockwise"
                  size={11}
                  tintColorClassName="accent-foreground-muted"
                />
                <Text className="text-xs tabular-nums text-foreground-muted">
                  {formatDuration(analysis.plan.nextRefillAt - now)}
                </Text>
              </View>
            ) : null}
          </View>
          <ColabTankBar analysis={analysis} now={now} />
        </View>
      </Pressable>

      {open ? (
        <Sheet
          title="Google Colab"
          onClose={() => {
            setOpen(false);
            setEditingPlan(false);
          }}
        >
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="gap-5 px-5 pt-2 pb-8"
          >
            <View className="flex-row items-center justify-between gap-2">
              <View className="flex-row items-center gap-2">
                <ColabIcon size={22} />
                <Text className="text-lg font-t3-semibold tabular-nums text-foreground">
                  {formatComputeUnits(analysis.balance)} CU
                </Text>
              </View>
              {canEdit ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setEditingPlan((prev) => !prev)}
                  className="min-h-9 justify-center px-2"
                >
                  <Text className="text-sm text-primary">
                    {editingPlan ? "Back" : "Plan schedule"}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {editingPlan ? (
              <ColabPlanForm
                snapshot={snapshot}
                onSave={onSaveConfig}
                onDone={() => setEditingPlan(false)}
              />
            ) : (
              <>
                {analysis.activeVms > 0 ? (
                  <View className="flex-row items-center justify-between rounded-lg bg-warning/15 px-3 py-2">
                    <Text className="text-xs text-foreground">
                      {analysis.activeVms} active {analysis.activeVms === 1 ? "VM" : "VMs"}
                      {hwLabel ? ` (${hwLabel})` : ""}
                    </Text>
                    <Text className="text-xs font-t3-medium tabular-nums text-warning-foreground">
                      {analysis.burnPerHour.toFixed(2)} CU/h
                    </Text>
                  </View>
                ) : null}
                <ColabBalanceChart analysis={analysis} now={now} />
                <FifoBatchesList
                  analysis={analysis}
                  now={now}
                  canEdit={canEdit}
                  onConfigure={() => setEditingPlan(true)}
                />
                <HardwareSpendList
                  items={analysis.hardwareSpend}
                  totalSpent={analysis.spentInWindow}
                  windowDays={30}
                />
              </>
            )}
          </ScrollView>
        </Sheet>
      ) : null}
    </View>
  );
}

function ColabRunwaySection({
  snapshot,
  now,
  canEdit,
  first,
  onSaveConfig,
}: {
  readonly snapshot: ColabUsageSnapshot;
  readonly now: number;
  readonly canEdit: boolean;
  readonly first: boolean;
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
    <View
      className={cn("gap-4", !first && "border-t border-separator pt-5")}
      style={first ? undefined : { borderTopWidth: StyleSheet.hairlineWidth }}
    >
      <View className="flex-row items-center gap-2">
        <ColabIcon size={20} />
        <Text
          numberOfLines={1}
          className={cn(
            "min-w-0 flex-1 text-sm font-t3-medium",
            VERDICT_TONE[analysis.verdict.kind],
          )}
        >
          {analysis.verdict.label}
        </Text>
        <Text className="text-sm tabular-nums text-foreground">
          {formatComputeUnits(analysis.balance)}{" "}
          <Text className="text-xs text-foreground-muted">CU</Text>
        </Text>
        {canEdit ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Configure Colab plan schedule"
            onPress={() => setPlanOpen(true)}
            className="min-h-8 min-w-8 items-center justify-center"
          >
            <SymbolView
              name="slider.horizontal.3"
              size={15}
              tintColorClassName="accent-foreground-muted"
            />
          </Pressable>
        ) : null}
      </View>

      <View className="flex-row items-center justify-between gap-3">
        <SegmentedControl
          options={WINDOW_OPTIONS}
          selected={windowDays}
          onSelect={setWindowDays}
          size="compact"
        />
        {analysis.activeVms > 0 ? (
          <Text className="text-xs font-t3-medium tabular-nums text-warning-foreground">
            {hwLabel || `${analysis.activeVms} VM`} {analysis.burnPerHour.toFixed(1)}/h
          </Text>
        ) : null}
      </View>

      <ColabBalanceChart analysis={analysis} now={now} />

      <View className="flex-row flex-wrap justify-between gap-x-4 gap-y-1">
        <Text className="text-xs tabular-nums text-foreground-muted">
          {analysis.effectiveBurnPerDay !== null && analysis.effectiveBurnPerDay >= 0.1 ? (
            <>
              Using{" "}
              <Text className="text-xs font-t3-medium text-foreground">
                {formatComputeUnits(analysis.effectiveBurnPerDay)} CU/day
              </Text>
            </>
          ) : (
            "No recent burn recorded"
          )}
        </Text>
        {analysis.plan.nextRefillAt !== null ? (
          <Text className="text-xs tabular-nums text-foreground-muted">
            Next refill{" "}
            <Text className="text-xs font-t3-medium text-foreground">
              {shortDateFormatter.format(analysis.plan.nextRefillAt)}
            </Text>
          </Text>
        ) : null}
      </View>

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

      {snapshot.error ? (
        <Text className="text-xs text-warning-foreground">
          Last refresh failed: {snapshot.error}
        </Text>
      ) : null}

      {planOpen ? (
        <Sheet title="Colab plan schedule" onClose={() => setPlanOpen(false)}>
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="px-5 pt-3 pb-8"
          >
            <ColabPlanForm
              snapshot={snapshot}
              onSave={onSaveConfig}
              onDone={() => setPlanOpen(false)}
            />
          </ScrollView>
        </Sheet>
      ) : null}
    </View>
  );
}

function ColabBalanceChart({
  analysis,
  now,
}: {
  readonly analysis: ColabAnalysis;
  readonly now: number;
}) {
  const [width, setWidth] = useState(0);
  const borderStyle = useResolveClassNames("text-separator");
  const fgStyle = useResolveClassNames("text-foreground");
  const warningStyle = useResolveClassNames("text-warning-foreground");
  const borderColor = typeof borderStyle.color === "string" ? borderStyle.color : "#888";
  const fgColor = typeof fgStyle.color === "string" ? fgStyle.color : "#fff";
  const warningColor = typeof warningStyle.color === "string" ? warningStyle.color : "#D97706";

  const span = Math.max(1, analysis.to - analysis.from);
  const xPx = (at: number) =>
    ((Math.min(Math.max(at, analysis.from), analysis.to) - analysis.from) / span) * width;
  const yPx = (balance: number) =>
    CHART_HEIGHT - Math.min(Math.max((balance / analysis.maxY) * CHART_HEIGHT, 0), CHART_HEIGHT);

  const linePoints = (points: readonly ColabChartPoint[]) =>
    points.map((point) => `${xPx(point.at)},${yPx(point.balance)}`).join(" ");
  const areaPoints = (points: readonly ColabChartPoint[]) =>
    points.length > 0
      ? `${xPx(points[0]!.at)},${CHART_HEIGHT} ${linePoints(points)} ${xPx(points.at(-1)!.at)},${CHART_HEIGHT}`
      : "";

  const ticks = buildDateTicks(analysis.from, analysis.to);

  return (
    <View
      onLayout={(event) => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        if (nextWidth > 0 && nextWidth !== width) setWidth(nextWidth);
      }}
    >
      <View style={{ height: CHART_HEIGHT }} className="relative">
        {width > 0 ? (
          <Svg width={width} height={CHART_HEIGHT}>
            <Line
              x1={0}
              y1={0.5}
              x2={width}
              y2={0.5}
              stroke={borderColor}
              strokeOpacity={0.5}
              strokeDasharray="3 3"
              strokeWidth={1}
            />
            {analysis.plan.maxBank !== null && analysis.plan.maxBank < analysis.maxY ? (
              <Line
                x1={0}
                y1={yPx(analysis.plan.maxBank)}
                x2={width}
                y2={yPx(analysis.plan.maxBank)}
                stroke={fgColor}
                strokeOpacity={0.22}
                strokeDasharray="3 3"
                strokeWidth={1}
              />
            ) : null}
            {analysis.runsOutAt !== null && analysis.runsOutAt < analysis.to ? (
              <Rect
                x={xPx(analysis.runsOutAt)}
                y={0}
                width={Math.max(
                  2,
                  xPx(analysis.recoversAt ?? analysis.to) - xPx(analysis.runsOutAt),
                )}
                height={CHART_HEIGHT}
                fill={warningColor}
                fillOpacity={0.14}
              />
            ) : null}
            {analysis.past.length > 1 ? (
              <G>
                <Polygon points={areaPoints(analysis.past)} fill={COLAB_COLOR} fillOpacity={0.2} />
                <Polyline
                  points={linePoints(analysis.past)}
                  fill="none"
                  stroke={COLAB_COLOR}
                  strokeWidth={2}
                />
              </G>
            ) : null}
            {analysis.projection.length > 1 ? (
              <G>
                <Polygon
                  points={areaPoints(analysis.projection)}
                  fill={COLAB_COLOR}
                  fillOpacity={0.08}
                />
                <Polyline
                  points={linePoints(analysis.projection)}
                  fill="none"
                  stroke={COLAB_COLOR}
                  strokeWidth={1.5}
                  strokeDasharray="4 3"
                />
              </G>
            ) : null}
            <Line
              x1={0}
              y1={CHART_HEIGHT - 0.5}
              x2={width}
              y2={CHART_HEIGHT - 0.5}
              stroke={borderColor}
              strokeWidth={1}
            />
            <Line
              x1={xPx(now)}
              y1={0}
              x2={xPx(now)}
              y2={CHART_HEIGHT}
              stroke={fgColor}
              strokeOpacity={0.55}
              strokeWidth={1}
            />
          </Svg>
        ) : null}
      </View>
      {width > 0 && ticks.length > 0 ? (
        <View className="relative mt-1 h-4">
          {ticks.map((tick) => (
            <Text
              key={tick.at}
              className="absolute text-xs text-foreground-muted"
              style={{ left: Math.max(0, Math.min(width - 36, xPx(tick.at) - 18)) }}
            >
              {tick.label}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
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
    <View className="gap-2">
      <View className="flex-row items-baseline justify-between gap-2">
        <Text className="text-xs font-t3-medium text-foreground">90-day FIFO batches</Text>
        {analysis.batches.some((b) => b.estimated) ? (
          <Text className="text-xs text-foreground-muted">Estimated</Text>
        ) : null}
      </View>
      {analysis.batches.length === 0 ? (
        <View className="flex-row items-center justify-between gap-3 rounded-lg border border-border-subtle px-3 py-2.5">
          <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
            Set monthly grant and billing day to track batch expirations.
          </Text>
          {canEdit ? (
            <Pressable accessibilityRole="button" onPress={onConfigure}>
              <Text className="text-xs font-t3-medium text-primary">Configure</Text>
            </Pressable>
          ) : null}
        </View>
      ) : (
        <View className="gap-2">
          {analysis.batches.map((batch) => (
            <FifoBatchRow
              key={batch.id}
              batch={batch}
              atRisk={batch.expiresAt !== null ? (projectedByExpiry.get(batch.expiresAt) ?? 0) : 0}
              now={now}
            />
          ))}
        </View>
      )}
    </View>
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
  const warned = atRisk >= 1 || (batch.expiresAt !== null && batch.expiresAt - now <= 14 * DAY);
  return (
    <View className="gap-1">
      <View className="flex-row items-baseline justify-between gap-2">
        <Text className="text-xs text-foreground">
          {batch.grantedAt !== null
            ? `${shortDateFormatter.format(batch.grantedAt)} grant`
            : "Earlier balance"}
        </Text>
        <View className="flex-row items-baseline gap-2">
          <Text className="text-xs font-t3-medium tabular-nums text-foreground">
            {formatComputeUnits(batch.remaining)} CU
          </Text>
          {batch.expiresAt !== null ? (
            <Text
              className={cn(
                "text-xs tabular-nums",
                warned ? "font-t3-medium text-warning-foreground" : "text-foreground-muted",
              )}
            >
              exp {shortDateFormatter.format(batch.expiresAt)} (
              {formatDuration(batch.expiresAt - now)})
            </Text>
          ) : null}
        </View>
      </View>
      <View
        className="h-1.5 overflow-hidden rounded-full"
        style={{ backgroundColor: "rgba(128,128,128,0.16)" }}
      >
        <View
          className="h-full rounded-full"
          style={{ width: `${fillPct}%`, backgroundColor: warned ? "#D97706" : COLAB_COLOR }}
        />
      </View>
    </View>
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
    <View className="gap-2">
      <View className="flex-row items-baseline justify-between gap-2">
        <Text className="text-xs font-t3-medium text-foreground">
          Spend by hardware ({windowDays}d)
        </Text>
        {totalSpent >= 0.1 ? (
          <Text className="text-xs tabular-nums text-foreground-muted">
            {formatComputeUnits(totalSpent)} CU
          </Text>
        ) : null}
      </View>
      {items.length === 0 ? (
        <Text className="text-xs text-foreground-muted">
          No compute spend recorded in this window.
        </Text>
      ) : (
        <View className="gap-2">
          {items.map((item) => (
            <View key={item.label} className="gap-1">
              <View className="flex-row items-baseline justify-between gap-2">
                <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground">
                  {item.label}
                </Text>
                <View className="flex-row items-baseline gap-2">
                  <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                    {formatComputeUnits(item.units)} CU
                  </Text>
                  <Text className="text-xs tabular-nums text-foreground-muted">
                    {Math.round(item.share * 100)}%
                  </Text>
                </View>
              </View>
              <View
                className="h-1.5 overflow-hidden rounded-full"
                style={{ backgroundColor: "rgba(128,128,128,0.16)" }}
              >
                <View
                  className="h-full rounded-full"
                  style={{
                    width: `${Math.max(2, Math.round(item.share * 100))}%`,
                    backgroundColor: COLAB_COLOR,
                    opacity: 0.78,
                  }}
                />
              </View>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

function buildDateTicks(
  from: number,
  to: number,
): Array<{ readonly at: number; readonly label: string }> {
  const spanDays = (to - from) / DAY;
  const stepDays = spanDays <= 20 ? 4 : spanDays <= 70 ? 15 : 45;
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
