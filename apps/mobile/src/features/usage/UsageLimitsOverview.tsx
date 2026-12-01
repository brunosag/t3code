import type { EnvironmentId } from "@t3tools/contracts";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  bankedSummary,
  limitLayout,
  poolWindowResets,
  sessionShownInline,
  shortLimitLabel,
} from "@t3tools/client-runtime/usage-limit-controls";
import {
  type BankedReset,
  formatExpiresIn,
  type LimitAccount,
  type LimitPool,
  type LimitPoolWindow,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { type ReactNode, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import { AccountChip } from "./AccountChip";
import { BankedTicket, confirmRedeem, expiresSoon, useRedeemBankedReset } from "./BankedResets";
import { LimitBar } from "./LimitBar";

export type OverviewPool = {
  readonly pool: LimitPool;
  /** The pool's windows that aren't hidden, in display order. */
  readonly windows: readonly LimitPoolWindow[];
  readonly color: string;
  readonly labelOf: (window: LimitPoolWindow) => string;
  readonly accountName: (account: LimitAccount) => string;
  readonly showAccounts: boolean;
  /** The provider's actions menu; `onLeave` closes the details first when an action leaves them. */
  readonly actions: (onLeave: () => void) => ReactNode;
  readonly notes: ReactNode;
};

const ICON_SIZE = 20;
// Fits a short limit label such as "Fable"; longer ones truncate.
const LABEL_WIDTH = 56;

const nextRefill = (window: LimitPoolWindow, now: number) =>
  window.resets.find((reset) => reset.at > now && reset.restoresPercent > 0)?.at;

const providerLabel = (driver: LimitPool["driver"]) =>
  providerClients.get(driver)?.label ?? String(driver);

function inlineRows(windows: readonly LimitPoolWindow[]) {
  const layout = limitLayout(windows);
  if (layout === null) return null;
  return {
    layout,
    rows: [
      ...layout.others,
      ...layout.sessions.filter((session) => sessionShownInline(session, layout.lead)),
    ],
  };
}

/** Each provider's lead limit as a bar, its other limits under it, and everything else a tap away. */
export function UsageLimitsOverview({
  pools,
  now,
  wide,
}: {
  readonly pools: readonly OverviewPool[];
  readonly now: number;
  readonly wide: boolean;
}) {
  // Columns line up across providers, so they size to what any provider shows.
  const shown = pools.map((entry) => inlineRows(entry.windows));
  const columns = {
    label: shown.some((entry) => (entry?.rows.length ?? 0) > 0) ? LABEL_WIDTH : ICON_SIZE,
    banked: shown.some(
      (entry) =>
        entry !== null &&
        [entry.layout.lead, ...entry.rows].some((window) => poolWindowResets(window).length > 0),
    ),
    expiry: wide,
  };
  return (
    <View>
      {pools.map((entry, index) => (
        <OverviewProvider
          key={entry.pool.driver}
          entry={entry}
          now={now}
          columns={columns}
          first={index === 0}
        />
      ))}
    </View>
  );
}

type Columns = { readonly label: number; readonly banked: boolean; readonly expiry: boolean };

function OverviewProvider({
  entry,
  now,
  columns,
  first,
}: {
  readonly entry: OverviewPool;
  readonly now: number;
  readonly columns: Columns;
  readonly first: boolean;
}) {
  const { pool, labelOf, color } = entry;
  const [open, setOpen] = useState(false);
  const label = providerLabel(pool.driver);
  const shown = inlineRows(entry.windows);
  const separator = first ? undefined : { borderTopWidth: StyleSheet.hairlineWidth };
  if (shown === null) {
    return (
      <View
        className={cn("flex-row items-center gap-3 py-3", !first && "border-separator")}
        style={separator}
      >
        <ProviderIcon provider={pool.driver} size={ICON_SIZE} />
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
          {pool.windows.length === 0 ? "Every hub account is off." : "Every limit is hidden."}
        </Text>
        {entry.actions(() => {})}
      </View>
    );
  }
  const { layout, rows } = shown;
  const { lead } = layout;
  const leadReset = nextRefill(lead, now);
  return (
    <View className={cn(!first && "border-separator")} style={separator}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${lead.remainingPercent}% left${leadReset ? `, resets in ${formatDuration(leadReset - now)}` : ""}`}
        accessibilityHint="Show limit details"
        onPress={() => setOpen(true)}
        className="gap-2.5 py-3.5 active:opacity-60"
      >
        <Row
          label={<ProviderIcon provider={pool.driver} size={ICON_SIZE} />}
          window={lead}
          color={color}
          now={now}
          lead
          text={`${label} ${labelOf(lead)}`}
          columns={columns}
        />
        {rows.map((window) => {
          const reset = nextRefill(window, now);
          return (
            <Row
              key={`${window.kind}:${window.id}`}
              label={
                <Text numberOfLines={1} className="text-[11px] text-foreground-muted">
                  {window.kind === "session" ? labelOf(window) : shortLimitLabel(labelOf(window))}
                </Text>
              }
              window={window}
              color={color}
              now={now}
              lead={false}
              text={labelOf(window)}
              columns={columns}
              // A limit that resets with the lead would only repeat its countdown.
              hideReset={
                reset !== undefined &&
                leadReset !== undefined &&
                Math.abs(reset - leadReset) < 60_000
              }
            />
          );
        })}
      </Pressable>
      {entry.notes ? <View className="-mt-1 pb-3">{entry.notes}</View> : null}
      {open ? (
        <Sheet title={label} onClose={() => setOpen(false)}>
          <ScrollView
            contentInsetAdjustmentBehavior="automatic"
            contentContainerClassName="px-5 pt-2 pb-8"
          >
            <View className="flex-row items-center justify-between gap-2">
              <ProviderIcon provider={pool.driver} size={ICON_SIZE} />
              {entry.actions(() => setOpen(false))}
            </View>
            {[lead, ...layout.others, ...layout.sessions].map((window) => (
              <WindowDetails
                key={`${window.kind}:${window.id}`}
                entry={entry}
                window={window}
                now={now}
              />
            ))}
          </ScrollView>
        </Sheet>
      ) : null}
    </View>
  );
}

function Row({
  label,
  window,
  color,
  now,
  lead,
  text,
  columns,
  hideReset = false,
}: {
  readonly label: ReactNode;
  readonly window: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly lead: boolean;
  readonly text: string;
  readonly columns: Columns;
  readonly hideReset?: boolean;
}) {
  const reset = nextRefill(window, now);
  const banked = bankedSummary(poolWindowResets(window));
  return (
    <View className="flex-row items-center gap-3">
      <View style={{ width: columns.label }}>{label}</View>
      <LimitBar
        className="min-w-8 flex-1"
        color={color}
        remaining={window.remainingPercent}
        pace={window.paceRemainingPercent}
        size={lead ? "lead" : "limit"}
        label={`${text}: ${window.remainingPercent}% left`}
      />
      <Text
        className={cn(
          "w-10 text-right tabular-nums",
          lead ? "text-sm text-foreground" : "text-[11px] text-foreground-muted",
        )}
      >
        {window.remainingPercent}%
      </Text>
      <View className="w-[72px] flex-row items-center justify-end gap-1">
        {reset !== undefined && !hideReset ? (
          <>
            <SymbolView
              name="arrow.clockwise"
              size={lead ? 12 : 10}
              tintColorClassName={lead ? "accent-foreground" : "accent-foreground-muted"}
            />
            <Text
              numberOfLines={1}
              className={cn(
                "tabular-nums",
                lead ? "text-xs text-foreground" : "text-[11px] text-foreground-muted",
              )}
            >
              {formatDuration(reset - now)}
            </Text>
          </>
        ) : null}
      </View>
      {columns.banked ? (
        <View className="w-9 flex-row justify-end">
          {banked ? (
            <BankedTicket count={banked.count} expiresAt={banked.soonest} now={now} />
          ) : null}
        </View>
      ) : null}
      {columns.banked && columns.expiry ? (
        <View className="w-8 flex-row justify-end">
          {banked ? <BankedExpiry expiresAt={banked.soonest} now={now} /> : null}
        </View>
      ) : null}
    </View>
  );
}

function BankedExpiry({
  expiresAt,
  now,
}: {
  readonly expiresAt: number | undefined;
  readonly now: number;
}) {
  if (expiresAt === undefined) return null;
  const urgent = expiresSoon(expiresAt, now);
  return (
    <Text
      className={cn(
        "text-xs tabular-nums",
        urgent ? "font-t3-medium text-foreground" : "text-foreground-muted opacity-75",
      )}
    >
      {formatExpiresIn(expiresAt - now)}
    </Text>
  );
}

function WindowDetails({
  entry,
  window,
  now,
}: {
  readonly entry: OverviewPool;
  readonly window: LimitPoolWindow;
  readonly now: number;
}) {
  const { color } = entry;
  const reset = nextRefill(window, now);
  const label = entry.labelOf(window);
  const accounts = [...window.members, ...window.offMembers];
  const several = entry.pool.accounts.length > 1;
  return (
    <View
      className="mt-3 gap-2 border-separator pt-3"
      style={{ borderTopWidth: StyleSheet.hairlineWidth }}
    >
      <View className="flex-row items-baseline justify-between gap-3">
        <Text numberOfLines={1} className="min-w-0 flex-1 text-sm font-t3-medium text-foreground">
          {label}
        </Text>
        <Text className="text-sm tabular-nums text-foreground">
          {window.remainingPercent}% left
        </Text>
      </View>
      <LimitBar
        color={color}
        remaining={window.remainingPercent}
        pace={window.paceRemainingPercent}
        size="limit"
        label={`${label}: ${window.remainingPercent}% left`}
      />
      <View className="flex-row justify-between gap-3">
        <Text className="text-xs tabular-nums text-foreground-muted">
          {window.paceRemainingPercent !== null ? `Even pace ${window.paceRemainingPercent}%` : ""}
        </Text>
        <Text className="text-xs tabular-nums text-foreground-muted">
          {reset !== undefined ? `resets in ${formatDuration(reset - now)}` : "unused"}
        </Text>
      </View>
      {entry.showAccounts && accounts.length > 1 ? (
        <View className="gap-1.5 pt-1">
          {accounts.map((member) => {
            const name = entry.accountName(member.account);
            const left = remainingPercent(member.window);
            return (
              <View
                key={member.account.key}
                className={cn(
                  "flex-row items-center gap-2.5",
                  member.account.disabled && "opacity-45",
                )}
              >
                <View className="w-32 flex-row items-center gap-1.5">
                  <AccountChip email={member.account.email} image={member.account.image} />
                  <Text numberOfLines={1} className="min-w-0 shrink text-xs text-foreground-muted">
                    {name}
                  </Text>
                </View>
                <LimitBar
                  className="min-w-8 flex-1"
                  color={color}
                  remaining={left}
                  pace={null}
                  size="slim"
                  label={`${name}: ${left}% left`}
                />
                <Text className="w-10 text-right text-xs tabular-nums text-foreground-muted">
                  {left}%
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}
      {poolWindowResets(window).map(({ account, reset: banked }) =>
        account.redeem ? (
          <BankedResetRow
            key={`${account.key}:${banked.key}`}
            reset={banked}
            environmentId={account.redeem.environmentId}
            accountName={entry.accountName(account)}
            showAccount={several}
            now={now}
          />
        ) : null,
      )}
    </View>
  );
}

function BankedResetRow({
  reset,
  environmentId,
  accountName,
  showAccount,
  now,
}: {
  readonly reset: BankedReset;
  readonly environmentId: EnvironmentId;
  readonly accountName: string;
  readonly showAccount: boolean;
  readonly now: number;
}) {
  const { canManage, busy, redeem } = useRedeemBankedReset(environmentId);
  const next = reset.expiries[0];
  const urgent = expiresSoon(next, now);
  const disabled = busy || !canManage;
  return (
    <View className="flex-row items-center gap-2 rounded-lg bg-subtle-strong py-1.5 ps-2.5 pe-1.5">
      <SymbolView
        name="ticket"
        size={14}
        tintColorClassName={urgent ? "accent-warning-foreground" : "accent-foreground-muted"}
      />
      <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground">
        {reset.availableCount > 1 ? `${reset.label} ×${reset.availableCount}` : reset.label}
        {showAccount ? <Text className="text-xs text-foreground-muted"> {accountName}</Text> : null}
      </Text>
      {next !== undefined ? (
        <Text
          className={cn(
            "text-xs tabular-nums",
            urgent ? "font-t3-medium text-foreground" : "text-foreground-muted",
          )}
        >
          expires in {formatExpiresIn(next - now)}
        </Text>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Use a ${reset.label.toLowerCase()} on ${accountName}`}
        accessibilityState={{ disabled, busy }}
        disabled={disabled}
        hitSlop={8}
        onPress={() => confirmRedeem(reset, accountName, redeem)}
        className={cn(
          "min-w-12 items-center rounded-full border border-border bg-screen px-3 py-1 active:opacity-60",
          disabled && "opacity-50",
        )}
      >
        <Text className="text-xs font-t3-medium text-foreground">{busy ? "…" : "Use"}</Text>
      </Pressable>
    </View>
  );
}
