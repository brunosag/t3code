import { AuthProvidersManageScope, type EnvironmentId } from "@t3tools/contracts";
import {
  bankedSummary,
  limitLayout,
  type PaceStanding,
  paceStanding,
  paceStandingLabel,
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
import { RotateCwIcon, TicketIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentScope } from "../../state/session";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { AccountChip } from "./AccountChip";
import { BankedTicket, expiresSoon, useRedeemBankedReset } from "./BankedResets";
import { LimitBar } from "./LimitBar";
import { barColor } from "./UsageLimits";

type Redeeming = {
  readonly reset: BankedReset;
  readonly environmentId: EnvironmentId;
  readonly accountName: string;
};

export type OverviewPool = {
  readonly pool: LimitPool;
  /** The pool's windows that aren't hidden, in display order. */
  readonly windows: readonly LimitPoolWindow[];
  readonly labelOf: (window: LimitPoolWindow) => string;
  readonly accountName: (account: LimitAccount) => string;
  readonly showAccounts: boolean;
  readonly actions: ReactNode;
  readonly notes: ReactNode;
};

const nextRefill = (window: LimitPoolWindow, now: number) =>
  window.resets.find((reset) => reset.at > now && reset.restoresPercent > 0)?.at;

/** Each provider's lead limit as a bar, a session that's about to run out under it, and everything else a tap away. */
export function UsageLimitsOverview({
  pools,
  now,
  children,
}: {
  readonly pools: readonly OverviewPool[];
  readonly now: number;
  /** Rows for anything that isn't a provider pool; they share the grid's columns. */
  readonly children?: ReactNode;
}) {
  const [redeeming, setRedeeming] = useState<Redeeming | null>(null);
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="@container/limits flex flex-1 flex-col">
      {/* The providers fill the first row, so whatever follows them sits at the bottom of the tab. */}
      <div className="grid flex-1 grid-cols-[auto_minmax(0,1fr)_auto_auto_auto_auto] grid-rows-[1fr_auto] items-center gap-x-3 @lg/limits:grid-cols-[auto_minmax(0,1fr)_auto_auto_auto_auto_auto] @lg/limits:gap-x-4">
        <div className="col-span-full grid grid-cols-subgrid items-center self-start">
          {pools.map((entry) => (
            <OverviewProvider
              key={entry.pool.driver}
              entry={entry}
              now={now}
              onRedeem={(next) => {
                setRedeeming(next);
                setConfirming(true);
              }}
            />
          ))}
        </div>
        {children}
      </div>
      {/* Mounted outside the popovers, which stack above dialogs and unmount on close. */}
      {redeeming ? (
        <RedeemConfirm redeeming={redeeming} open={confirming} onOpenChange={setConfirming} />
      ) : null}
    </div>
  );
}

function OverviewProvider({
  entry,
  now,
  onRedeem,
}: {
  readonly entry: OverviewPool;
  readonly now: number;
  readonly onRedeem: (redeeming: Redeeming) => void;
}) {
  const { pool, windows, labelOf } = entry;
  const [open, setOpen] = useState(false);
  const color = barColor(pool.driver);
  const providerLabel = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const layout = limitLayout(windows);
  const icon = (
    <ProviderInstanceIcon
      driverKind={pool.driver}
      displayName={providerLabel}
      indicatorBackground="var(--background)"
      className="size-5"
      iconClassName="size-4 text-foreground/80"
    />
  );
  if (layout === null) {
    return (
      <div className="col-span-full grid grid-cols-subgrid items-center py-2.5">
        {icon}
        <span className="col-span-full col-start-2 text-xs text-muted-foreground">
          {pool.windows.length === 0 ? "Every hub account is off." : "Every limit is hidden."}
        </span>
      </div>
    );
  }
  const { lead } = layout;
  const leadReset = nextRefill(lead, now);
  const leadStanding = paceStanding(lead);
  const rows = layout.sessions.filter((session) => sessionShownInline(session, lead));
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="col-span-full -mx-2 grid cursor-pointer grid-cols-subgrid items-center gap-y-2.5 rounded-lg px-2 py-2.5 text-start outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-popup-open:bg-accent/40"
            />
          }
          aria-label={`${[
            `${providerLabel}: ${lead.remainingPercent}% left`,
            leadStanding ? paceStandingLabel(leadStanding).toLowerCase() : null,
            leadReset ? `resets in ${formatDuration(leadReset - now)}` : null,
          ]
            .filter(Boolean)
            .join(", ")}. Show details`}
        >
          <Row
            label={icon}
            window={lead}
            color={color}
            now={now}
            size="lead"
            text={`${providerLabel} ${labelOf(lead)}`}
          />
          {rows.map((window) => {
            const reset = nextRefill(window, now);
            return (
              <Row
                key={`${window.kind}:${window.id}`}
                label={
                  <span className="max-w-24 truncate text-2xs text-muted-foreground">
                    {labelOf(window)}
                  </span>
                }
                window={window}
                color={color}
                now={now}
                size="slim"
                text={labelOf(window)}
                // A limit that resets with the lead would only repeat its countdown.
                hideReset={
                  reset !== undefined &&
                  leadReset !== undefined &&
                  Math.abs(reset - leadReset) < 60_000
                }
              />
            );
          })}
        </PopoverTrigger>
        <PopoverPopup side="bottom" width="md" className="max-w-[calc(100vw-2rem)]">
          <div className="flex items-center gap-2">
            {icon}
            <span className="text-sm font-medium text-foreground">{providerLabel}</span>
            <span className="ms-auto">{entry.actions}</span>
          </div>
          {[lead, ...layout.others, ...layout.sessions].map((window) => (
            <WindowDetails
              key={`${window.kind}:${window.id}`}
              entry={entry}
              window={window}
              color={color}
              now={now}
              onRedeem={(redeeming) => {
                setOpen(false);
                onRedeem(redeeming);
              }}
            />
          ))}
        </PopoverPopup>
      </Popover>
      {entry.notes ? <div className="col-span-full pb-2">{entry.notes}</div> : null}
    </>
  );
}

function Row({
  label,
  window,
  color,
  now,
  size,
  text,
  hideReset = false,
}: {
  readonly label: ReactNode;
  readonly window: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly size: "lead" | "slim";
  readonly text: string;
  readonly hideReset?: boolean;
}) {
  const reset = nextRefill(window, now);
  const banked = bankedSummary(poolWindowResets(window));
  const standing = paceStanding(window);
  const lead = size === "lead";
  return (
    <span className="col-span-full grid grid-cols-subgrid items-center">
      <span className="flex min-w-0 items-center">{label}</span>
      <LimitBar
        color={color}
        remaining={window.remainingPercent}
        pace={window.paceRemainingPercent}
        size={size}
        label={`${text}: ${window.remainingPercent}% left`}
      />
      <span
        className={cn(
          "text-end tabular-nums",
          lead ? "text-sm text-foreground" : "text-2xs text-muted-foreground",
        )}
      >
        {window.remainingPercent}%
      </span>
      {/* Even spending is the bar's tick; only a limit that's off it gets words. */}
      {standing && (standing.out || standing.pace !== "on") ? (
        <PaceTag standing={standing} short size={lead ? "lead" : "limit"} />
      ) : (
        <span />
      )}
      <span
        className={cn(
          "flex items-center gap-1 whitespace-nowrap tabular-nums",
          lead ? "text-xs text-foreground" : "text-2xs text-muted-foreground",
        )}
      >
        {reset !== undefined && !hideReset ? (
          <>
            <RotateCwIcon aria-hidden className={lead ? "size-3" : "size-2.5"} />
            {formatDuration(reset - now)}
          </>
        ) : null}
      </span>
      {banked ? (
        <BankedTicket
          count={banked.count}
          expiresAt={banked.soonest}
          now={now}
          // Pulled in so the count and its expiry read as one figure.
          expiryClassName="-ms-2.5 hidden text-end @lg/limits:block"
        />
      ) : (
        <>
          <span />
          <span className="hidden @lg/limits:block" />
        </>
      )}
    </span>
  );
}

const PACE_TONE: Record<LimitPace | "out", { readonly text: string; readonly dot: string }> = {
  ahead: { text: "text-warning", dot: "bg-warning" },
  out: { text: "text-warning", dot: "bg-warning" },
  on: { text: "text-muted-foreground", dot: "bg-muted-foreground/70" },
  under: { text: "text-success", dot: "bg-success" },
};

/** Whether a limit is being spent faster or slower than its clock runs down; just the dot in narrow grids. */
function PaceTag({
  standing,
  short = false,
  size,
}: {
  readonly standing: PaceStanding;
  readonly short?: boolean;
  readonly size: "lead" | "limit";
}) {
  const tone = PACE_TONE[standing.out ? "out" : standing.pace];
  const label = paceStandingLabel(standing, short);
  return (
    <span
      className={cn(
        "flex items-center gap-1.5 whitespace-nowrap tabular-nums",
        size === "lead" ? "text-xs" : "text-2xs",
        tone.text,
        size === "lead" && standing.pace !== "on" && "font-medium",
      )}
    >
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", tone.dot)} />
      <span className={short ? "sr-only @md/limits:not-sr-only" : undefined}>{label}</span>
    </span>
  );
}

function WindowDetails({
  entry,
  window,
  color,
  now,
  onRedeem,
}: {
  readonly entry: OverviewPool;
  readonly window: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly onRedeem: (redeeming: Redeeming) => void;
}) {
  const reset = nextRefill(window, now);
  const standing = paceStanding(window);
  const label = entry.labelOf(window);
  const accounts = [...window.members, ...window.offMembers];
  const several = entry.pool.accounts.length > 1;
  return (
    <section className="mt-3 flex flex-col gap-2 border-t border-border/45 pt-3 text-xs">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="min-w-0 truncate font-medium text-foreground">{label}</span>
        <span className="shrink-0 text-foreground tabular-nums">
          {window.remainingPercent}% left
        </span>
      </div>
      <LimitBar
        color={color}
        remaining={window.remainingPercent}
        pace={window.paceRemainingPercent}
        size="limit"
        label={`${label}: ${window.remainingPercent}% left`}
      />
      <div className="flex justify-between gap-3 text-muted-foreground tabular-nums">
        {standing ? <PaceTag standing={standing} size="lead" /> : <span />}
        <span>{reset !== undefined ? `resets in ${formatDuration(reset - now)}` : "unused"}</span>
      </div>
      {entry.showAccounts && accounts.length > 1 ? (
        <div className="grid grid-cols-[minmax(0,8rem)_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1.5 pt-1">
          {accounts.map((member) => {
            const name = entry.accountName(member.account);
            const left = remainingPercent(member.window);
            return (
              <span
                key={member.account.key}
                className={cn(
                  "col-span-full grid grid-cols-subgrid items-center",
                  member.account.disabled && "opacity-45",
                )}
              >
                <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                  <AccountChip email={member.account.email} image={member.account.image} />
                  <span className="truncate">{name}</span>
                </span>
                <LimitBar
                  color={color}
                  remaining={left}
                  pace={null}
                  size="slim"
                  label={`${name}: ${left}% left`}
                />
                <span className="text-end text-muted-foreground tabular-nums">{left}%</span>
              </span>
            );
          })}
        </div>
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
            onRedeem={onRedeem}
          />
        ) : null,
      )}
    </section>
  );
}

function BankedResetRow({
  reset,
  environmentId,
  accountName,
  showAccount,
  now,
  onRedeem,
}: {
  readonly reset: BankedReset;
  readonly environmentId: EnvironmentId;
  readonly accountName: string;
  readonly showAccount: boolean;
  readonly now: number;
  readonly onRedeem: (redeeming: Redeeming) => void;
}) {
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const next = reset.expiries[0];
  const urgent = expiresSoon(next, now);
  return (
    <div className="flex items-center gap-2 rounded-lg bg-muted/60 py-1.5 ps-2.5 pe-1.5">
      <TicketIcon
        aria-hidden
        className={cn("size-3.5 shrink-0", urgent ? "text-warning" : "text-muted-foreground")}
      />
      <span className="min-w-0 truncate text-foreground">
        {reset.availableCount > 1 ? `${reset.label} ×${reset.availableCount}` : reset.label}
        {showAccount ? <span className="text-muted-foreground"> {accountName}</span> : null}
      </span>
      <span
        className={cn(
          "ms-auto shrink-0 tabular-nums",
          urgent ? "font-medium text-foreground" : "text-muted-foreground",
        )}
      >
        {next === undefined ? "" : `expires in ${formatExpiresIn(next - now)}`}
      </span>
      <Button
        size="xs"
        variant="outline"
        disabled={!canManage}
        onClick={() => onRedeem({ reset, environmentId, accountName })}
      >
        Use
      </Button>
    </div>
  );
}

function RedeemConfirm({
  redeeming,
  open,
  onOpenChange,
}: {
  readonly redeeming: Redeeming;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { canManage, busy, redeem } = useRedeemBankedReset(redeeming.environmentId);
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>Use a {redeeming.reset.label.toLowerCase()}?</AlertDialogTitle>
          <AlertDialogDescription>
            This spends one banked reset on {redeeming.accountName}. It can't be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <Button
            disabled={busy || !canManage}
            onClick={() => void redeem(redeeming.reset).then(() => onOpenChange(false))}
          >
            {busy ? "Using…" : "Use reset"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
