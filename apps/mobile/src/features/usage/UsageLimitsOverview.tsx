import type { EnvironmentId } from "@t3tools/contracts";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  bankedSummary,
  limitLayout,
  type PaceStanding,
  paceStanding,
  paceStandingLabel,
  paceStretchLabel,
  poolWindowResets,
  sessionShownInline,
} from "@t3tools/client-runtime/usage-limit-controls";
import {
  type BankedReset,
  formatExpiresIn,
  type LimitAccount,
  type LimitPace,
  type LimitPool,
  type LimitPoolWindow,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { createContext, type ReactNode, useContext, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import { AccountChip } from "./AccountChip";
import { BankedTicket, confirmRedeem, expiresSoon, useRedeemBankedReset } from "./BankedResets";
import { LimitBar, PaceBar } from "./LimitBar";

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
/** The logo is the row's only name, so it gets the room the name had. */
const LOGO_SIZE = 28;

/** The lead bar's height and the note line plus gap above it, to line the logo up with the bar. */
const LEAD_BAR = 12;
const ABOVE_LEAD_BAR = 22;

/**
 * Width kept beside every bar for banked resets, so bars stay one length; zero when no provider
 * has any. Rows passed in as children (Colab) read it too.
 */
const BankedColumn = createContext(0);

export function useBankedColumn() {
  return useContext(BankedColumn);
}

/** Lines a row's logo up with its lead bar. */
export function OverviewLogo({ children }: { readonly children: ReactNode }) {
  return (
    <View className="justify-center" style={{ marginTop: ABOVE_LEAD_BAR, height: LEAD_BAR }}>
      {children}
    </View>
  );
}

const nextRefill = (window: LimitPoolWindow, now: number) =>
  window.resets.find((reset) => reset.at > now && reset.restoresPercent > 0)?.at;

const providerLabel = (driver: LimitPool["driver"]) =>
  providerClients.get(driver)?.label ?? String(driver);

/** Each provider's lead limit as a bar, a session that's about to run out under it, and everything else a tap away. */
export function UsageLimitsOverview({
  pools,
  now,
  wide,
  children,
}: {
  readonly pools: readonly OverviewPool[];
  readonly now: number;
  readonly wide: boolean;
  /** Rows for anything that isn't a provider pool, kept at the bottom of the tab. */
  readonly children?: ReactNode;
}) {
  const anyBanked = pools.some((entry) =>
    entry.windows.some((window) => bankedSummary(poolWindowResets(window)) !== null),
  );
  return (
    <BankedColumn.Provider value={anyBanked ? (wide ? 64 : 30) : 0}>
      <View className="flex-1">
        {pools.map((entry) => (
          <OverviewProvider key={entry.pool.driver} entry={entry} now={now} wide={wide} />
        ))}
        {children ? <View className="mt-auto pt-6">{children}</View> : null}
      </View>
    </BankedColumn.Provider>
  );
}

function OverviewProvider({
  entry,
  now,
  wide,
}: {
  readonly entry: OverviewPool;
  readonly now: number;
  readonly wide: boolean;
}) {
  const { pool, labelOf, color } = entry;
  const [open, setOpen] = useState(false);
  const label = providerLabel(pool.driver);
  const layout = limitLayout(entry.windows);
  if (layout === null) {
    return (
      <View className="flex-row items-center gap-3 py-3">
        <ProviderIcon provider={pool.driver} size={LOGO_SIZE} />
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
          {pool.windows.length === 0 ? "Every hub account is off." : "Every limit is hidden."}
        </Text>
        {entry.actions(() => {})}
      </View>
    );
  }
  const { lead } = layout;
  const leadReset = nextRefill(lead, now);
  const leadStanding = paceStanding(lead);
  const rows = layout.sessions.filter((session) => sessionShownInline(session, lead));
  // The contrast color reads dim at the shared bar brightness.
  const lighter = pool.driver === "codex";
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[
          `${label}: ${lead.remainingPercent}% left`,
          leadStanding ? paceStandingLabel(leadStanding).toLowerCase() : null,
          leadReset ? `resets in ${formatDuration(leadReset - now)}` : null,
        ]
          .filter(Boolean)
          .join(", ")}
        accessibilityHint="Show limit details"
        onPress={() => setOpen(true)}
        className="flex-row items-start gap-3 pt-1 pb-3 active:opacity-60"
      >
        <OverviewLogo>
          <ProviderIcon provider={pool.driver} size={LOGO_SIZE} />
        </OverviewLogo>
        <View className="min-w-0 flex-1 gap-2">
          <Limit
            window={lead}
            color={color}
            lighter={lighter}
            now={now}
            wide={wide}
            lead
            text={`${label} ${labelOf(lead)}`}
          />
          {rows.map((window) => (
            <Limit
              key={`${window.kind}:${window.id}`}
              title={
                <Text numberOfLines={1} className="min-w-0 shrink text-2xs text-foreground-muted">
                  {labelOf(window)}
                </Text>
              }
              window={window}
              color={color}
              lighter={lighter}
              now={now}
              wide={wide}
              lead={false}
              text={labelOf(window)}
            />
          ))}
        </View>
      </Pressable>
      {entry.notes ? <View className="pb-2 ps-10">{entry.notes}</View> : null}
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

const PACE_TONE: Record<LimitPace | "out", { readonly text: string; readonly dot: string }> = {
  ahead: { text: "text-adaptive-amber-500-400", dot: "bg-adaptive-amber-500-400" },
  out: { text: "text-adaptive-amber-500-400", dot: "bg-adaptive-amber-500-400" },
  on: { text: "text-foreground-muted", dot: "bg-foreground-muted" },
  under: { text: "text-adaptive-emerald-600-400", dot: "bg-adaptive-emerald-600-400" },
};

/** Whether a limit is being spent faster or slower than its clock runs down. */
function PaceTag({
  standing,
  lead,
  short = false,
}: {
  readonly standing: PaceStanding;
  readonly lead: boolean;
  readonly short?: boolean;
}) {
  const tone = PACE_TONE[standing.out ? "out" : standing.pace];
  return (
    <View className="min-w-0 shrink flex-row items-center gap-1.5">
      <View className={cn("size-1.5 rounded-full", tone.dot)} />
      <Text
        numberOfLines={1}
        className={cn(
          "tabular-nums",
          lead ? "text-xs" : "text-[11px]",
          tone.text,
          standing.pace !== "on" && lead && "font-t3-medium",
        )}
      >
        {paceStandingLabel(standing, short)}
      </Text>
    </View>
  );
}

/** One limit's bar, its pace note above and banked resets beside it; the logo names the lead. */
function Limit({
  title,
  window,
  color,
  lighter,
  now,
  wide,
  lead,
  text,
}: {
  readonly title?: ReactNode;
  readonly window: LimitPoolWindow;
  readonly color: string;
  readonly lighter: boolean;
  readonly now: number;
  readonly wide: boolean;
  readonly lead: boolean;
  readonly text: string;
}) {
  const column = useBankedColumn();
  const banked = bankedSummary(poolWindowResets(window));
  const standing = paceStanding(window);
  const reset = nextRefill(window, now);
  return (
    <View className="flex-row items-end gap-3">
      <View className="min-w-0 flex-1">
        <PaceBar
          color={color}
          lighter={lighter}
          remaining={window.remainingPercent}
          pace={window.paceRemainingPercent}
          standing={standing && !standing.out ? standing.pace : null}
          note={standing ? paceStretchLabel(standing) : null}
          size={lead ? "lead" : "slim"}
          title={title}
          label={[
            `${text}: ${window.remainingPercent}% left`,
            standing ? paceStandingLabel(standing).toLowerCase() : null,
            reset !== undefined ? `resets in ${formatDuration(reset - now)}` : null,
          ]
            .filter(Boolean)
            .join(", ")}
        />
      </View>
      {column > 0 ? (
        <View
          className="flex-row items-center justify-end gap-1.5"
          style={{ width: column, height: lead ? LEAD_BAR : 6 }}
        >
          {banked ? (
            <BankedTicket
              count={banked.count}
              expiresAt={banked.soonest}
              now={now}
              showExpiry={wide}
              quiet
            />
          ) : null}
        </View>
      ) : null}
    </View>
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
  const standing = paceStanding(window);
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
      <View className="flex-row items-center justify-between gap-3">
        {standing ? <PaceTag standing={standing} lead /> : <View />}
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
