import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, type UsageProviderKind } from "@t3tools/contracts";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { environmentIdsKey } from "@t3tools/client-runtime/state/usage";
import {
  hubLimitPools,
  limitLayout,
  moveProvider,
  NO_PENDING_HUB_CHANGES,
  type PendingHubChanges,
  routeByResetHubs,
  accountRowsShown,
  shortLimitLabel,
} from "@t3tools/client-runtime/usage-limit-controls";
import { limitRunway } from "@t3tools/shared/usageLimitRunway";
import {
  bankedResets,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  paceRemainingPercent,
  remainingPercent,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  staleLimitAccounts,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
  formatDuration,
} from "@t3tools/shared/usageLimitsCopy";
import { type ReactNode, use, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useNowMinuteMs } from "../../lib/clock";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { ProviderIcon } from "../../components/ProviderIcon";
import { cn } from "../../lib/cn";
import { m as resolveNow } from "../../i18n/messages";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useAtomValueWhileVisible } from "../home/home-route-visibility";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { AccountChip, emailInitials } from "./AccountChip";
import { BankedResetButton } from "./BankedResets";
import { ColabUsageSection, useColabUsage } from "./ColabUsageSection";
import { LimitBar } from "./LimitBar";
import { ProviderRunway, type RunwayLimit } from "./UsageLimitRunway";
import { UsageLimitsOverview } from "./UsageLimitsOverview";
import { ResetCredits, resetLabels } from "./UsageLimitsSection";
import { hubPermissionsAtom, useUsageLimitsLayout } from "./usageLimitsLayout";
import { PROVIDER_LABEL, usageProviderKind, useProviderColors } from "./usageProviders";

function accountName(account: LimitAccount) {
  if (account.displayName) return account.displayName;
  if (!account.email) return providerClients.get(account.driver)?.label ?? account.driver;
  return emailInitials(account.email) || "Account";
}

function providerLabel(driver: LimitPool["driver"]) {
  return providerClients.get(driver)?.label ?? driver;
}

/** One account's own reading under a limit; switched-off logins are dimmed and left out of the pool. */
function AccountRow({
  member: { account, window },
  weighted,
  color,
  now,
  off,
  banked,
  onPress,
}: {
  readonly member: Pick<LimitPoolMember, "account" | "window">;
  readonly weighted: boolean;
  readonly color: string;
  readonly now: number;
  readonly off: boolean;
  /** Whether the rows have a column for banked resets. */
  readonly banked: boolean;
  readonly onPress: () => void;
}) {
  const name = accountName(account);
  const remaining = remainingPercent(window);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const resetsIn = resetsAt > now ? formatDuration(resetsAt - now) : null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${name}${off ? ", off" : ""}, ${remaining}% left${resetsIn ? `, resets in ${resetsIn}` : ""}`}
      accessibilityHint="Show account details"
      onPress={onPress}
      className={cn("min-h-9 flex-row items-center gap-3 active:opacity-60", off && "opacity-45")}
    >
      <View className="w-32 flex-row items-center gap-1.5">
        <AccountChip email={account.email} image={account.image} />
        <Text numberOfLines={1} className="min-w-0 shrink text-xs text-foreground-muted">
          {name}
        </Text>
        {weighted && account.capacity !== 1 ? (
          <Text className="text-xs text-foreground-muted opacity-60">×{account.capacity}</Text>
        ) : null}
        {off ? <Text className="text-xs text-foreground-muted">· off</Text> : null}
        <View className="flex-1" />
        <Text className="text-xs tabular-nums text-foreground-muted">{remaining}%</Text>
      </View>
      <LimitBar
        className="min-w-8 flex-1"
        color={color}
        remaining={remaining}
        pace={null}
        size="slim"
        label={`${name}: ${remaining}% left`}
      />
      <View className="w-[72px] flex-row items-center justify-end gap-1">
        {resetsIn ? (
          <>
            <SymbolView
              name="arrow.clockwise"
              size={10}
              tintColorClassName="accent-foreground-muted"
            />
            <Text className="text-xs tabular-nums text-foreground-muted">{resetsIn}</Text>
          </>
        ) : null}
      </View>
      {banked ? (
        <View className="min-w-7 flex-row justify-end gap-1">
          {memberResets([{ account, window }]).map(({ reset, environmentId }) => (
            <BankedResetButton
              key={reset.key}
              reset={reset}
              environmentId={environmentId}
              accountName={name}
              now={now}
            />
          ))}
        </View>
      ) : null}
    </Pressable>
  );
}

/** Each account's reading for this window; accounts without one are left out. */
function AccountRows({
  pool,
  color,
  now,
  onOpenAccount,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly onOpenAccount: (account: LimitAccount) => void;
}) {
  // Plan sizes only weigh the pool when every account's is known.
  const weighted = pool.members.every((member) => member.account.capacity !== undefined);
  const banked = memberResets([...pool.members, ...pool.offMembers]).length > 0;
  return (
    <View>
      {pool.members.map((member) => (
        <AccountRow
          key={member.account.key}
          member={member}
          weighted={weighted}
          color={color}
          now={now}
          off={false}
          banked={banked}
          onPress={() => onOpenAccount(member.account)}
        />
      ))}
      {pool.offMembers.map((member) => (
        <AccountRow
          key={member.account.key}
          member={member}
          weighted={weighted}
          color={color}
          now={now}
          off
          banked={banked}
          onPress={() => onOpenAccount(member.account)}
        />
      ))}
    </View>
  );
}

/** Each account's banked resets that refill mainly its window here. */
function memberResets(members: ReadonlyArray<Pick<LimitPoolMember, "account" | "window">>) {
  return members.flatMap(({ account, window }) => {
    const redeem = account.redeem;
    return redeem
      ? bankedResets(account)
          .filter((reset) => reset.windowId === window.id)
          .map((reset) => ({ reset, account, environmentId: redeem.environmentId }))
      : [];
  });
}

/** With account rows hidden, the window's banked resets stand on their own, with their account when there are several. */
function WindowBankedResets({
  resets,
  several,
  now,
}: {
  readonly resets: ReturnType<typeof memberResets>;
  readonly several: boolean;
  readonly now: number;
}) {
  if (resets.length === 0) return null;
  return (
    <View className="flex-row items-center gap-2">
      {resets.map(({ reset, account, environmentId }) => (
        <BankedResetButton
          key={`${account.key}:${reset.key}`}
          reset={reset}
          environmentId={environmentId}
          accountName={accountName(account)}
          {...(several ? { chip: { email: account.email, image: account.image } } : {})}
          now={now}
        />
      ))}
    </View>
  );
}

/** Pools keep a login's earlier reading when the hub's last read of it failed; old ones are noted. */
function StaleReadings({ pool, now }: { readonly pool: LimitPool; readonly now: number }) {
  const stale = staleLimitAccounts(pool.accounts, now);
  if (stale.length === 0) return null;
  return (
    <View className="gap-1 px-1">
      {stale.map((account) => (
        <Text key={account.key} className="text-xs text-foreground-muted">
          <Text className="text-xs font-t3-medium text-foreground">{accountName(account)}</Text>{" "}
          couldn't be read just now; showing its reading from{" "}
          {formatDuration(Math.max(0, now - Date.parse(account.limits.checkedAt)))} ago.
        </Text>
      ))}
    </View>
  );
}

const staleNotes = (pool: LimitPool, now: number) =>
  staleLimitAccounts(pool.accounts, now).length > 0 ? (
    <StaleReadings pool={pool} now={now} />
  ) : null;

const limitKey = (pool: LimitPool, window: LimitPoolWindow) => `${pool.driver}:${window.id}`;

function windowLabel(pool: LimitPool, window: LimitPoolWindow) {
  return (
    (pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool)?.label : undefined) ??
    window.label
  );
}

export function UsageLimitsSection({
  now,
  failedLabels,
  selectedEnvironmentIds,
  wide = false,
}: {
  readonly now: number;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly wide?: boolean;
}) {
  const navigation = useNavigation();
  const presentations = useAtomValueWhileVisible(
    environmentPresentations.presentationsWithProvidersAtom,
    use(NativeWorkspaceTabActivityContext)?.active ?? true,
  );
  const layout = useUsageLimitsLayout();
  const { providerOrder, hiddenProviders, hiddenLimits, hiddenAccountRows } = layout;
  const selected =
    selectedEnvironmentIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedEnvironmentIds.has(id)));
  const [pending, setPending] = useState<PendingHubChanges>(NO_PENDING_HUB_CHANGES);
  const resolved = hubLimitPools(selected, pending, now);
  // Dropped during render once the hub reports a change, or the login is gone.
  if (resolved.pending !== pending) setPending(resolved.pending);
  const rank = (pool: LimitPool) => {
    const provider = usageProviderKind(pool.driver);
    return provider ? providerOrder.indexOf(provider) : providerOrder.length;
  };
  const pools = resolved.pools
    .filter((pool) => {
      const provider = usageProviderKind(pool.driver);
      return provider === null || !hiddenProviders.has(provider);
    })
    .sort((left, right) => rank(left) - rank(right));
  const environmentIds = [...selected.keys()];
  const permissions = useAtomValue(hubPermissionsAtom(environmentIdsKey(environmentIds)));
  const mayRoute = (account: LimitAccount) =>
    account.routing !== null && permissions.route.has(account.routing.environmentId);
  const setRouteByReset = useAtomCommand(
    serverEnvironment.setUsageLimitSourceRouteByReset,
    "Change hub routing",
  );
  const toggleRouteByReset = (pool: LimitPool) => {
    const routable = routeByResetHubs(pool, mayRoute);
    if (routable === null) return;
    const enabled = !routable.on;
    for (const [key, routing] of routable.hubs) {
      setPending((previous) => ({
        ...previous,
        byReset: new Map([...previous.byReset, [key, enabled]]),
      }));
      void setRouteByReset({
        environmentId: routing.environmentId,
        input: { sourceId: routing.sourceId, driver: pool.driver, enabled },
      }).then((result) => {
        if (result._tag === "Failure") {
          setPending((previous) => ({
            ...previous,
            byReset: new Map([...previous.byReset].filter(([entry]) => entry !== key)),
          }));
        }
      });
    }
  };
  const environmentParam = selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds];
  const openAccount = (pool: LimitPoolWindow) => (account: LimitAccount) =>
    navigation.navigate("SettingsUsageAccount", {
      accountKey: account.key,
      windowId: pool.id,
      windowKind: pool.kind,
      environmentIds: environmentParam,
    });
  const shownProviders = pools.flatMap((pool) => usageProviderKind(pool.driver) ?? []);
  /** `onLeave` runs before an action that leaves the screen or drops the provider from it. */
  const menuFor = (pool: LimitPool, onLeave?: () => void) => {
    const provider = usageProviderKind(pool.driver);
    if (!provider) return null;
    const label = providerLabel(pool.driver);
    const index = shownProviders.indexOf(provider);
    const limits = displayLimitWindows(pool).map((window) => ({
      key: limitKey(pool, window),
      label: windowLabel(pool, window),
    }));
    const accountsShown = !hiddenAccountRows.has(provider);
    const routeByReset = routeByResetHubs(pool, mayRoute);
    const hasHubControls =
      pool.accounts.some(mayRoute) ||
      resolved.hubLogins.some(
        (login) =>
          login.driver === pool.driver &&
          (permissions.disable.has(login.environmentId) ||
            permissions.rename.has(login.environmentId)),
      );
    const actions: MenuAction[] = [
      {
        id: "up",
        title: "Move up",
        image: "arrow.up",
        attributes: { disabled: index <= 0 },
      },
      {
        id: "down",
        title: "Move down",
        image: "arrow.down",
        attributes: { disabled: index === -1 || index >= shownProviders.length - 1 },
      },
      ...(limits.length > 1
        ? [
            {
              id: "limits",
              title: "Limits",
              image: "list.number",
              subactions: limits.map((limit): MenuAction => ({
                id: `limit:${limit.key}`,
                title: limit.label,
                state: hiddenLimits.has(limit.key) ? "off" : "on",
              })),
            } satisfies MenuAction,
          ]
        : []),
      {
        id: "accounts",
        title: "Show accounts",
        state: accountsShown ? "on" : "off",
      } satisfies MenuAction,
      ...(routeByReset
        ? [
            {
              id: "route-by-reset",
              title: "Route by earliest reset",
              state: routeByReset.on ? "on" : "off",
            } satisfies MenuAction,
          ]
        : []),
      ...(hasHubControls
        ? [{ id: "hub", title: "Hub accounts", image: "person.2" } satisfies MenuAction]
        : []),
      { id: "hide", title: `Hide ${label}`, image: "eye.slash" },
    ];
    const onAction = (id: string) => {
      if (id === "up" || id === "down") {
        layout.update({
          providerOrder: moveProvider(
            providerOrder,
            shownProviders,
            provider,
            id === "up" ? -1 : 1,
          ),
        });
      } else if (id.startsWith("limit:")) {
        const key = id.slice("limit:".length);
        layout.update({
          hiddenLimits: hiddenLimits.has(key)
            ? [...hiddenLimits].filter((entry) => entry !== key)
            : [...hiddenLimits, key],
        });
      } else if (id === "accounts") {
        layout.update({
          hiddenAccountRows: accountsShown
            ? [...hiddenAccountRows, provider]
            : [...hiddenAccountRows].filter((entry) => entry !== provider),
        });
      } else if (id === "route-by-reset") {
        toggleRouteByReset(pool);
      } else if (id === "hub") {
        onLeave?.();
        navigation.navigate("SettingsUsageHub", {
          driver: pool.driver,
          environmentIds: environmentParam,
        });
      } else if (id === "hide") {
        onLeave?.();
        layout.update({ hiddenProviders: [...hiddenProviders, provider] });
      }
    };
    return (
      <Menu
        accessible
        accessibilityRole="button"
        accessibilityLabel={`${label} limit actions`}
        title={label}
        actions={actions}
        onPressAction={({ nativeEvent }) => onAction(nativeEvent.event)}
      >
        <ControlPill icon="ellipsis" accessibilityLabel={`${label} limit actions`} />
      </Menu>
    );
  };
  const quotaSources = collectHttpQuotaSources(selected);
  const notices = collectLimitNotices(selected);
  const externalLinks = collectExternalUsageLinks(selected);
  const colors = useProviderColors();
  const colorOf = (pool: LimitPool) => colors[usageProviderKind(pool.driver) ?? "codex"];
  const shownWindows = (pool: LimitPool) =>
    displayLimitWindows(pool).filter((window) => !hiddenLimits.has(limitKey(pool, window)));
  const showAccountsFor = (pool: LimitPool) =>
    accountRowsShown(usageProviderKind(pool.driver), hiddenAccountRows);
  const hiddenCount = resolved.pools.length - pools.length;
  const connectedIds = [...selected]
    .filter(([, entry]) => entry.serverConfig !== null)
    .map(([environmentId]) => environmentId);
  const hasColab = useColabUsage(connectedIds) !== null;
  const colab =
    connectedIds.length > 0 ? (
      <ColabUsageSection
        environmentIds={connectedIds}
        view={layout.view}
        now={now}
        first={pools.length === 0}
      />
    ) : null;
  return (
    <View className="flex-1 gap-6">
      {pools.length === 0 &&
      notices.length === 0 &&
      failedLabels.length === 0 &&
      externalLinks.length === 0 &&
      quotaSources.length === 0 &&
      !hasColab ? (
        <Text className="py-12 text-center text-base text-foreground-muted">
          {selected.size === 0
            ? "Select an environment to see limits."
            : hiddenCount > 0
              ? "Every provider with limits is hidden. Show one from the provider filter."
              : "No provider on the selected environments reports subscription limits."}
        </Text>
      ) : null}
      {quotaSources.map((source) => (
        <View key={source.key} className="gap-3 rounded-[24px] bg-grouped-card p-4">
          <Text className="text-base font-t3-medium text-foreground">{source.label}</Text>
          {source.quotaAccounts?.map((account) => (
            <View key={account.id} className="gap-1">
              <Text className="text-sm font-t3-medium text-foreground">{account.label}</Text>
              {account.windows.map((window) => {
                const reset = resetLabels(window, now, resolveNow);
                return (
                  <View key={window.id} className="flex-row justify-between gap-3">
                    <Text className="shrink text-sm text-foreground-muted">{window.label}</Text>
                    <Text className="text-sm text-foreground-muted">
                      {remainingPercent(window)}% left
                      {reset ? ` · ${reset.compact}` : ""}
                    </Text>
                  </View>
                );
              })}
            </View>
          ))}
        </View>
      ))}
      {pools.length === 0 ? null : layout.view === "overview" ? (
        <UsageLimitsOverview
          now={now}
          wide={wide}
          pools={pools.map((pool) => ({
            pool,
            windows: shownWindows(pool),
            color: colorOf(pool),
            labelOf: (window) => windowLabel(pool, window),
            accountName,
            showAccounts: showAccountsFor(pool),
            actions: (onLeave) => menuFor(pool, onLeave),
            notes: staleNotes(pool, now),
          }))}
        >
          {colab}
        </UsageLimitsOverview>
      ) : (
        <View className="gap-5">
          {pools.map((pool, index) => (
            <PoolSection
              key={pool.driver}
              pool={pool}
              windows={shownWindows(pool)}
              color={colorOf(pool)}
              now={now}
              actions={menuFor(pool)}
              showAccounts={showAccountsFor(pool)}
              allOff={resolved.hubLogins.every(
                (login) => login.driver !== pool.driver || login.disabled,
              )}
              onOpenAccount={openAccount}
              wide={wide}
              first={index === 0}
            />
          ))}
        </View>
      )}
      {pools.length > 0 && layout.view === "overview" ? null : colab}
      {externalLinks.map((link) => (
        <View key={link.url} className="gap-3 rounded-xl border border-border-subtle p-4">
          <Text className="text-base font-t3-medium text-foreground">{link.label}</Text>
          <Text className="text-xs text-foreground-muted">{link.accounts.join(", ")}</Text>
          {link.message ? (
            <Text className="text-sm text-foreground-muted">{link.message}</Text>
          ) : null}
          <Pressable
            accessibilityRole="link"
            className="min-h-11 justify-center"
            onPress={() => void tryOpenExternalUrl(link.url)}
          >
            <Text className="text-sm font-t3-medium text-primary">Manage usage</Text>
          </Pressable>
        </View>
      ))}
      {notices.length > 0 || failedLabels.length > 0 ? (
        <View
          accessible
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="flex-row items-start gap-2 rounded-xl border border-warning-border bg-warning px-3.5 py-3"
        >
          <SymbolView
            name="exclamationmark.triangle"
            size={16}
            tintColorClassName="accent-warning-foreground"
          />
          <View className="min-w-0 flex-1 gap-0.5">
            {notices.map((notice) => (
              <Text key={notice} className="text-sm font-t3-medium text-warning-foreground">
                {notice}
              </Text>
            ))}
            {failedLabels.length > 0 ? (
              <Text className="text-sm font-t3-medium text-warning-foreground">
                {failedLabels.join(", ")} could not refresh limits. Showing the last known values.
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

function PoolSection({
  pool,
  windows,
  color,
  now,
  actions,
  showAccounts,
  allOff,
  onOpenAccount,
  wide,
  first,
}: {
  readonly pool: LimitPool;
  readonly windows: readonly LimitPoolWindow[];
  readonly color: string;
  readonly now: number;
  readonly actions: ReactNode;
  readonly showAccounts: boolean;
  readonly allOff: boolean;
  readonly onOpenAccount: (window: LimitPoolWindow) => (account: LimitAccount) => void;
  readonly wide: boolean;
  readonly first: boolean;
}) {
  const layout = limitLayout(windows);
  const several = pool.accounts.length > 1;
  const icon = <ProviderIcon provider={pool.driver} size={20} />;
  if (layout === null) {
    return (
      <View
        className={cn("flex-row items-center gap-2.5", !first && "border-separator pt-5")}
        style={first ? undefined : { borderTopWidth: StyleSheet.hairlineWidth }}
      >
        {icon}
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted">
          {pool.windows.length === 0 && allOff
            ? "Every hub account is off."
            : "Every limit is hidden."}
        </Text>
        {actions}
      </View>
    );
  }
  const limit = (window: LimitPoolWindow): RunwayLimit => {
    const resets = memberResets([...window.members, ...window.offMembers]);
    return {
      window,
      // A session keeps its kind, so "Gemini · 5-hour" isn't read as the Gemini weekly limit.
      label:
        window.kind === "session"
          ? windowLabel(pool, window)
          : shortLimitLabel(windowLabel(pool, window)),
      runway: limitRunway(window, now),
      banked:
        showAccounts || resets.length === 0 ? null : (
          <WindowBankedResets resets={resets} several={several} now={now} />
        ),
      accounts: showAccounts ? (
        <AccountRows pool={window} color={color} now={now} onOpenAccount={onOpenAccount(window)} />
      ) : null,
    };
  };
  return (
    <ProviderRunway
      icon={icon}
      actions={actions}
      lead={limit(layout.lead)}
      rows={[...layout.others, ...layout.sessions].map(limit)}
      color={color}
      now={now}
      notes={staleNotes(pool, now)}
      wide={wide}
      first={first}
    />
  );
}

/** The header filter that hides providers from the Limits view and shows them again. */
export function useUsageLimitsProviderMenu() {
  const layout = useUsageLimitsLayout();
  const { providerOrder, hiddenProviders } = layout;
  return {
    title: "Filter limit providers",
    icon: "slider.horizontal.3" as const,
    items: [
      {
        id: "all-providers",
        title: "All providers",
        selected: hiddenProviders.size === 0,
        onPress: () => layout.update({ hiddenProviders: [] }),
      },
      ...providerOrder.map((provider: UsageProviderKind) => ({
        id: `provider:${provider}`,
        title: PROVIDER_LABEL[provider],
        selected: !hiddenProviders.has(provider),
        onPress: () =>
          layout.update({
            hiddenProviders: hiddenProviders.has(provider)
              ? [...hiddenProviders].filter((entry) => entry !== provider)
              : [...hiddenProviders, provider],
          }),
      })),
    ],
  };
}

type AccountScreenProps = StaticScreenProps<{
  accountKey: string;
  windowId: string;
  windowKind: LimitPoolWindow["kind"];
  environmentIds: readonly string[] | null;
}>;

export function UsageLimitAccountScreen({ route }: AccountScreenProps) {
  const insets = useSafeAreaInsets();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const { accountKey, windowId, windowKind, environmentIds } = route.params;
  const now = useNowMinuteMs();
  const selectedIds =
    environmentIds === null ? null : new Set(environmentIds.map((id) => EnvironmentId.make(id)));
  const selected =
    selectedIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedIds.has(id)));
  const accounts = collectLimitAccounts(selected);
  const account = accounts.find((candidate) => candidate.key === accountKey);
  const pool = collectLimitPools(accounts, now)
    .find((candidate) => candidate.driver === account?.driver)
    ?.windows.find((candidate) => candidate.id === windowId && candidate.kind === windowKind);
  const poolMembers = pool ? [...pool.members, ...pool.offMembers] : [];
  const member = poolMembers.find((candidate) => candidate.account.key === accountKey);
  const window = member?.window;
  const evenPace = window ? paceRemainingPercent(window, now) : null;
  const reset = pool?.resets.find((candidate) => candidate.member.account.key === accountKey);
  const [revealed, setRevealed] = useState(false);
  return (
    <SettingsScreen title="Account">
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      >
        {!account || !window ? (
          <Text className="text-base text-foreground-muted">
            This account is no longer reporting limits on the selected environments.
          </Text>
        ) : (
          <>
            <View className="gap-2">
              <View className="flex-row items-center gap-2">
                <ProviderIcon provider={account.driver} size={24} />
                <Text className="flex-1 text-xl font-t3-bold text-foreground">
                  {account.displayName ?? providerLabel(account.driver)}
                </Text>
              </View>
              {account.email ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={revealed ? "Hide account email" : "Reveal account email"}
                  onPress={() => setRevealed((value) => !value)}
                  className="min-h-[44px] justify-center"
                >
                  <Text className="text-sm text-foreground-muted">
                    {revealed ? account.email : "••••••@••••••"}
                  </Text>
                </Pressable>
              ) : null}
              {account.plan ? (
                <Text selectable className="text-sm text-foreground-muted">
                  {account.plan}
                </Text>
              ) : null}
              {account.disabled ? (
                <Text className="text-sm text-foreground-muted">
                  Switched off in the hub, so the pool leaves it out.
                </Text>
              ) : null}
            </View>
            <View className="gap-3 rounded-[24px] border-continuous bg-grouped-card p-4">
              <Text className="text-sm font-t3-medium text-foreground">{window.label}</Text>
              <Text className="text-3xl font-t3-bold tabular-nums text-foreground">
                {remainingPercent(window)}% left
              </Text>
              {window.resetsAt ? (
                <Text selectable className="text-sm text-foreground-muted">
                  Resets{" "}
                  {new Date(window.resetsAt).toLocaleString(undefined, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </Text>
              ) : null}
              {evenPace !== null ? (
                <Text className="text-sm text-foreground-muted">
                  Even pace: {evenPace}% left by now
                </Text>
              ) : null}
              {reset && reset.restoresPercent > 0 ? (
                <Text className="text-sm text-foreground-muted">
                  Restores {reset.restoresPercent}% of the pool
                </Text>
              ) : null}
            </View>
            <View className="gap-2 rounded-[24px] border-continuous bg-grouped-card p-4">
              <Text className="text-sm font-t3-medium text-foreground">
                {account.environments.length ? "Signed in" : "Source"}
              </Text>
              {account.environments.length ? (
                account.environments.map((environment) => (
                  <Text key={environment.environmentId} className="text-sm text-foreground-muted">
                    {environment.label}
                  </Text>
                ))
              ) : (
                <Text className="text-sm text-foreground-muted">{account.sourceLabel}</Text>
              )}
            </View>
            {account.redeem && account.limits.resetCredits ? (
              <View className="gap-3 rounded-[24px] border-continuous bg-grouped-card p-4">
                <Text className="text-sm font-t3-medium text-foreground">Reset credits</Text>
                <ResetCredits
                  key={account.key}
                  environmentId={account.redeem.environmentId}
                  input={account.redeem.input}
                  credits={account.limits.resetCredits}
                  now={now}
                />
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
