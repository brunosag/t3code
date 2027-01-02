import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ColabUsageSnapshot } from "@t3tools/contracts/colabUsage";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderConsumeResetCreditInput } from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type {
  UsageBankDaySpend,
  UsageBankDetail,
  UsageCharge,
  UsageChargeDay,
  UsageDetailAccount,
  UsageDetailBankedOption,
  UsageFactsDetail,
  UsageFactTone,
  UsagePaceBar,
  UsagePageRow,
  UsagePageSnapshot,
  UsageProviderDetail,
} from "@t3tools/contracts/usagePage";
import { formatExpiresIn } from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useMessages } from "gt-react";
import {
  ChevronDownIcon,
  RotateCwIcon,
  SlidersHorizontalIcon,
  TicketIcon,
  XIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ColabIcon, ElevenLabsIcon, GoogleCloudIcon } from "../Icons";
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
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { AccountChip } from "./AccountChip";
import { expiresSoon, ResetPlanSelect } from "./BankedResets";
import { ColabPlanForm } from "./ColabUsageSection";
import { RESET_OUTCOME_TEXT } from "./UsageLimits";

type Redeeming = {
  readonly account: UsageDetailAccount;
  readonly option: UsageDetailBankedOption;
};

const dayFormatter = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  day: "numeric",
  month: "short",
});
const shortDateFormatter = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
const timeFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function colorVar(light: string, dark: string): string {
  return light === dark ? light : `light-dark(${light}, ${dark})`;
}

function RowIcon({
  icon,
  displayName,
  className,
}: {
  readonly icon: string;
  readonly displayName: string;
  readonly className?: string;
}) {
  if (icon === "colab") {
    return <ColabIcon aria-hidden className={cn("size-6.5 shrink-0", className)} />;
  }
  if (icon === "googleCloud") {
    return <GoogleCloudIcon aria-hidden className={cn("size-6.5 shrink-0", className)} />;
  }
  if (icon === "elevenLabs") {
    return (
      <ElevenLabsIcon
        aria-hidden
        className={cn("size-6.5 shrink-0 text-foreground/85", className)}
      />
    );
  }
  return (
    <ProviderInstanceIcon
      driverKind={ProviderDriverKind.make(icon)}
      displayName={displayName}
      indicatorBackground="var(--card)"
      className={cn("size-6.5 shrink-0", className)}
      iconClassName="size-6 text-foreground/85"
    />
  );
}

/**
 * Shared Usage page renderer for desktop/web. Mirrors T3 One's polished card-per-row layout
 * while using desktop's native cards, floating-glass popovers, switches, tooltips, and dialogs.
 */
export function UsageLimitsOverview({
  snapshot,
  now,
  actionsFor,
  showAccountsFor,
  colabConfig,
}: {
  readonly snapshot: UsagePageSnapshot;
  readonly now: number;
  readonly actionsFor?: (driver: string) => ReactNode;
  readonly showAccountsFor?: (driver: string) => boolean;
  readonly colabConfig?: {
    readonly snapshot: ColabUsageSnapshot;
    readonly canEdit: boolean;
    readonly onSave: (next: {
      readonly monthlyGrant: number | null;
      readonly billingDay: number | null;
    }) => Promise<void>;
  } | null;
}) {
  const [redeeming, setRedeeming] = useState<Redeeming | null>(null);
  const [confirming, setConfirming] = useState(false);

  return (
    <div className="flex flex-col gap-2.5">
      {snapshot.rows.map((row) => (
        <UsageRowCard
          key={row.id}
          row={row}
          reserveTickets={snapshot.reserveTicketsColumn}
          now={now}
          actions={row.detail.kind === "provider" ? actionsFor?.(row.detail.driver) : null}
          showAccounts={
            row.detail.kind === "provider" ? (showAccountsFor?.(row.detail.driver) ?? true) : true
          }
          colabConfig={row.detail.kind === "bank" ? (colabConfig ?? null) : null}
          onRedeem={(next) => {
            setRedeeming(next);
            setConfirming(true);
          }}
        />
      ))}
      {redeeming ? (
        <RedeemConfirm redeeming={redeeming} open={confirming} onOpenChange={setConfirming} />
      ) : null}
    </div>
  );
}

function UsageRowCard({
  row,
  reserveTickets,
  now,
  actions,
  showAccounts,
  colabConfig,
  onRedeem,
}: {
  readonly row: UsagePageRow;
  readonly reserveTickets: boolean;
  readonly now: number;
  readonly actions: ReactNode;
  readonly showAccounts: boolean;
  readonly colabConfig: {
    readonly snapshot: ColabUsageSnapshot;
    readonly canEdit: boolean;
    readonly onSave: (next: {
      readonly monthlyGrant: number | null;
      readonly billingDay: number | null;
    }) => Promise<void>;
  } | null;
  readonly onRedeem: (redeeming: Redeeming) => void;
}) {
  const [open, setOpen] = useState(false);
  const [editingPlan, setEditingPlan] = useState(false);
  const baseColor = colorVar(row.colorLight, row.colorDark);

  const cardBody = (
    <div className="flex flex-col gap-1.5">
      {row.message !== null || row.lead === null ? (
        <div className="flex items-center gap-3.5 py-1">
          <span className="flex w-8 shrink-0 items-center">
            <RowIcon icon={row.icon} displayName={row.displayName} />
          </span>
          <span className="text-xs text-muted-foreground">{row.message}</span>
        </div>
      ) : (
        <>
          <div className="flex items-start gap-3.5">
            <span className="mt-4 flex h-4 w-8 shrink-0 items-center">
              <RowIcon icon={row.icon} displayName={row.displayName} />
            </span>
            <div className="min-w-0 flex-1">
              <SharedPaceBar bar={row.lead} color={baseColor} lead now={now} />
            </div>
            {reserveTickets ? (
              <span className="mt-4 flex h-4 w-11 shrink-0 items-center justify-end">
                {row.leadBanked ? (
                  <QuietTicket
                    count={row.leadBanked.count}
                    expiresAtMs={row.leadBanked.soonestExpiryMs}
                    now={now}
                  />
                ) : null}
              </span>
            ) : null}
          </div>
          {row.inlineSessions.map((session) => (
            <div key={session.key} className="flex items-start gap-3.5">
              <span className="w-8 shrink-0" />
              <div className="min-w-0 flex-1">
                <SharedPaceBar bar={session.bar} color={baseColor} lead={false} now={now} />
              </div>
              {reserveTickets ? (
                <span className="flex h-4 w-11 shrink-0 items-center justify-end">
                  {session.banked ? (
                    <QuietTicket
                      count={session.banked.count}
                      expiresAtMs={session.banked.soonestExpiryMs}
                      now={now}
                    />
                  ) : null}
                </span>
              ) : null}
            </div>
          ))}
        </>
      )}
      {row.staleNotes.map((note) => (
        <p
          key={`${note.accountLabel}:${note.checkedAtMs}`}
          className="pt-1 text-xs text-muted-foreground"
        >
          <span className="font-semibold text-foreground">{note.accountLabel}</span> couldn't be
          read just now; showing its reading from{" "}
          {formatDuration(Math.max(0, now - note.checkedAtMs))} ago.
        </p>
      ))}
    </div>
  );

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
            aria-label={row.accessibilityLabel}
            className="w-full cursor-pointer rounded-2xl border border-border/50 bg-card px-5 py-3 text-start transition-colors outline-none hover:bg-accent/35 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-popup-open:bg-accent/35"
          />
        }
      >
        {cardBody}
      </PopoverTrigger>
      <PopoverPopup
        side="bottom"
        width={row.detail.kind === "facts" && row.detail.chargeDays ? "lg" : "md"}
        className="max-h-[80vh] max-w-[calc(100vw-2rem)] overflow-y-auto"
      >
        {row.detail.kind === "provider" ? (
          <ProviderDetailView
            row={row}
            detail={row.detail}
            color={baseColor}
            now={now}
            actions={actions}
            showAccounts={showAccounts}
            onRedeem={(next) => {
              setOpen(false);
              onRedeem(next);
            }}
          />
        ) : row.detail.kind === "bank" ? (
          <BankDetailView
            row={row}
            detail={row.detail}
            color={baseColor}
            editingPlan={editingPlan}
            setEditingPlan={setEditingPlan}
            colabConfig={colabConfig}
          />
        ) : (
          <FactsDetailView row={row} detail={row.detail} color={baseColor} now={now} />
        )}
      </PopoverPopup>
    </Popover>
  );
}

/**
 * T3 One's PaceBar rendered in React: spare share keeps the fill color (not brighter),
 * ahead-of-pace stretch is faded with its note above it, inline session bars keep the
 * same height but dimmer with no note, and the refresh countdown centers under the pace tick.
 */
function SharedPaceBar({
  bar,
  color,
  lead,
  now,
}: {
  readonly bar: UsagePaceBar;
  readonly color: string;
  readonly lead: boolean;
  readonly now: number;
}) {
  const effectiveColor =
    bar.colorLight && bar.colorDark ? colorVar(bar.colorLight, bar.colorDark) : color;
  const barColor = lead
    ? effectiveColor
    : `color-mix(in oklab, ${effectiveColor} 50%, var(--card))`;
  const faintColor = `color-mix(in oklab, ${effectiveColor} 32%, var(--card))`;
  const left = Math.max(0, Math.min(1, bar.remaining));
  const even = bar.pace !== null ? Math.max(0, Math.min(1, bar.pace)) : null;
  const ahead = even !== null && bar.standing === "ahead" && even > left;
  const mid = even !== null ? (left + even) * 50 : left * 50;

  let countdownAt = even !== null ? even * 100 : 100;
  let cellsContent: ReactNode = null;
  let firstCellFillPct = left * 100;

  if (bar.cells && bar.cells.length > 0) {
    const totalWeight = Math.max(
      0.0001,
      bar.cells.reduce((acc, c) => acc + c.weight, 0),
    );
    let offsetPct = 0;
    const parts: ReactNode[] = [];
    bar.cells.forEach((cell, i) => {
      const sharePct = (cell.weight / totalWeight) * 100;
      const cellLeft = Math.max(0, Math.min(1, cell.left));
      const cellPace = cell.pace !== undefined ? Math.max(0, Math.min(1, cell.pace)) : null;
      if (i === 0) firstCellFillPct = sharePct * cellLeft;
      if (cellPace !== null) countdownAt = offsetPct + sharePct * cellPace;
      parts.push(
        <div
          key={`${cell.weight}:${cell.left}:${cell.pace ?? "none"}:${offsetPct}`}
          className="relative h-2 min-w-3 overflow-visible rounded-full bg-foreground/10"
          style={{ flexGrow: cell.weight, flexBasis: 0 }}
        >
          {cellLeft > 0 ? (
            <div
              className="absolute inset-y-0 left-0 rounded-full"
              style={{
                width: `${cellLeft * 100}%`,
                backgroundColor: barColor,
              }}
            />
          ) : null}
          {cellPace !== null ? (
            <span
              aria-hidden
              className="absolute top-1/2 h-3.5 w-[2px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/70"
              style={{ left: `clamp(1px, ${cellPace * 100}%, calc(100% - 1px))` }}
            />
          ) : null}
        </div>,
      );
      offsetPct += sharePct;
    });
    cellsContent = <div className="flex items-center gap-0.75">{parts}</div>;
  }

  const noteCenter = bar.cells ? firstCellFillPct : mid;
  const noteColor =
    bar.noteTone === "muted"
      ? "var(--color-muted-foreground)"
      : bar.noteTone === "danger"
        ? "#EA4335"
        : bar.noteTone === "spent"
          ? `color-mix(in oklab, ${effectiveColor} 72%, var(--card))`
          : effectiveColor;

  const countdownText =
    bar.resetsAtMs !== null
      ? bar.resetsAtMs > now
        ? formatDuration(bar.resetsAtMs - now)
        : "now"
      : null;

  const notePosStyle =
    noteCenter < 8
      ? { left: 0 }
      : noteCenter > 92
        ? { right: 0 }
        : { left: `${noteCenter}%`, transform: "translateX(-50%)" };

  const countdownPosStyle =
    countdownAt < 10
      ? { left: 0 }
      : countdownAt > 90
        ? { right: 0 }
        : { left: `${countdownAt}%`, transform: "translateX(-50%)" };

  return (
    <SharedTooltipTrigger
      render={
        <div role="img" aria-label={bar.accessibilityLabel} className="flex min-w-0 flex-col" />
      }
      label={bar.accessibilityLabel}
    >
      {lead ? (
        <div aria-hidden className="relative h-4 text-xs whitespace-nowrap tabular-nums">
          {bar.note ? (
            <span className="absolute bottom-0.5" style={{ ...notePosStyle, color: noteColor }}>
              {bar.note}
            </span>
          ) : null}
          {bar.capNote && noteCenter <= 60 ? (
            <span className="absolute right-0 bottom-0.5 text-muted-foreground">{bar.capNote}</span>
          ) : null}
        </div>
      ) : null}
      <div className="relative py-1">
        {cellsContent ?? (
          <div className="relative h-2 rounded-full bg-foreground/10">
            {ahead && even !== null ? (
              <div
                className="absolute inset-y-0 left-0 rounded-full"
                style={{ width: `${even * 100}%`, backgroundColor: faintColor }}
              />
            ) : null}
            {left > 0 ? (
              <div
                className="absolute inset-y-0 left-0 rounded-full"
                style={{ width: `${left * 100}%`, backgroundColor: barColor }}
              />
            ) : null}
            {/* Spare share past the tick keeps the fill color per T3 One (under is already inside left). */}
            {even !== null ? (
              <span
                aria-hidden
                className={cn(
                  "absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/70",
                  lead ? "h-3.5 w-[2px]" : "h-3 w-[1.5px]",
                )}
                style={{ left: `clamp(1px, ${even * 100}%, calc(100% - 1px))` }}
              />
            ) : null}
          </div>
        )}
      </div>
      {countdownText ? (
        <div
          aria-hidden
          className="relative h-4 text-2xs whitespace-nowrap text-muted-foreground tabular-nums"
        >
          <span className="absolute top-0 inline-flex items-center gap-1" style={countdownPosStyle}>
            {bar.countsToPlannedUse ? (
              <TicketIcon className="size-3 shrink-0" />
            ) : (
              <RotateCwIcon className="size-2.5 shrink-0" />
            )}
            {countdownText}
          </span>
        </div>
      ) : null}
    </SharedTooltipTrigger>
  );
}

function QuietTicket({
  count,
  expiresAtMs,
  now,
}: {
  readonly count: number;
  readonly expiresAtMs: number | null;
  readonly now: number;
}) {
  const urgent = expiresSoon(expiresAtMs ?? undefined, now);
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 text-xs tabular-nums",
        urgent ? "font-semibold text-foreground" : "text-muted-foreground/55",
      )}
    >
      <TicketIcon
        aria-hidden
        className={cn("size-3.5 shrink-0", urgent ? "text-warning-foreground" : "opacity-55")}
      />
      {count}
    </span>
  );
}

function ProviderDetailView({
  row,
  detail,
  color,
  now,
  actions,
  showAccounts,
  onRedeem,
}: {
  readonly row: UsagePageRow;
  readonly detail: UsageProviderDetail;
  readonly color: string;
  readonly now: number;
  readonly actions: ReactNode;
  readonly showAccounts: boolean;
  readonly onRedeem: (next: Redeeming) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <RowIcon icon={row.icon} displayName={row.displayName} className="size-5" />
        <span className="text-sm font-medium text-foreground">{row.displayName}</span>
        <span className="ms-auto">{actions}</span>
      </div>

      <section className="flex flex-col gap-2.5 border-t border-border/45 pt-3">
        {detail.windows.map((w) => {
          const reset =
            w.resetsAtMs !== null
              ? w.resetsAtMs > now
                ? formatDuration(w.resetsAtMs - now)
                : "now"
              : null;
          return (
            <div key={w.id} className="flex flex-col gap-1.5">
              <div className="flex items-baseline gap-2 text-xs tabular-nums">
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                  {w.label}
                </span>
                <span className="text-foreground">{w.remainingPercent}%</span>
                {reset ? <span className="text-muted-foreground">{reset}</span> : null}
              </div>
              <ThinBar
                remaining={w.remainingPercent / 100}
                pace={w.paceRemainingPercent !== null ? w.paceRemainingPercent / 100 : null}
                color={color}
              />
            </div>
          );
        })}
      </section>

      {showAccounts && detail.accounts.length > 0 ? (
        <section className="flex flex-col gap-3 border-t border-border/45 pt-3">
          {detail.accounts.map((acc) => (
            <AccountDetailRow
              key={acc.key}
              account={acc}
              color={color}
              showWindowBars={detail.accounts.length > 1}
              now={now}
              onRedeem={onRedeem}
            />
          ))}
        </section>
      ) : null}
    </div>
  );
}

function AccountDetailRow({
  account,
  color,
  showWindowBars,
  now,
  onRedeem,
}: {
  readonly account: UsageDetailAccount;
  readonly color: string;
  readonly showWindowBars: boolean;
  readonly now: number;
  readonly onRedeem: (next: Redeeming) => void;
}) {
  const envId = account.envKey ? EnvironmentId.make(account.envKey) : null;
  const canManage = useEnvironmentScope(
    envId ?? EnvironmentId.make("local"),
    AuthProvidersManageScope,
  );
  const setDisabled = useAtomCommand(serverEnvironment.setUsageLimitSourceAccountDisabled);
  const canToggle =
    envId !== null && account.sourceId !== null && account.accountId !== null && canManage;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <AccountChip email={account.email} image={account.image} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium text-foreground">{account.label}</div>
          {account.disabled ? <div className="text-2xs text-muted-foreground">Paused</div> : null}
        </div>
        {canToggle ? (
          <Switch
            checked={!account.disabled}
            aria-label={`Enable ${account.label}`}
            onCheckedChange={(checked) => {
              void setDisabled({
                environmentId: envId!,
                input: {
                  sourceId: UsageLimitSourceId.make(account.sourceId!),
                  accountId: account.accountId!,
                  disabled: !checked,
                },
              });
            }}
          />
        ) : null}
      </div>
      {showWindowBars ? (
        <div className={cn("flex flex-col gap-1.5", account.disabled && "opacity-50")}>
          {account.windows.map((w) => (
            <div key={w.label} className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-2 text-2xs text-muted-foreground tabular-nums">
                <span className="truncate">{w.label}</span>
                <span>{w.remainingPercent}%</span>
              </div>
              <ThinBar remaining={w.remainingPercent / 100} pace={null} color={color} slim />
            </div>
          ))}
        </div>
      ) : null}
      {account.bankedOptions.map((opt, idx) => {
        const exp = opt.expiresAtMs !== null ? formatExpiresIn(opt.expiresAtMs - now) : null;
        return (
          <div
            key={`${opt.creditId ?? idx}:${opt.label}`}
            className="flex flex-col gap-1 rounded-lg bg-muted/60 py-1.5 ps-2.5 pe-1.5 text-xs"
          >
            <div className="flex items-center gap-2">
              <TicketIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-foreground">
                  {opt.availableCount > 1 ? `${opt.label} ×${opt.availableCount}` : opt.label}
                </div>
                {exp ? (
                  <div className="text-2xs text-muted-foreground tabular-nums">
                    Expires in {exp}
                  </div>
                ) : null}
              </div>
              <Button
                size="xs"
                variant="outline"
                disabled={!canManage || envId === null}
                onClick={() => onRedeem({ account, option: opt })}
              >
                Use
              </Button>
            </div>
          </div>
        );
      })}
      {account.accountId === null
        ? null
        : account.resets.map((offer) => (
            <ResetPlanSelect
              key={offer.windowId}
              accountId={account.accountId!}
              offer={offer}
              now={now}
            />
          ))}
    </div>
  );
}

function ThinBar({
  remaining,
  pace,
  color,
  slim = false,
}: {
  readonly remaining: number;
  readonly pace: number | null;
  readonly color: string;
  readonly slim?: boolean;
}) {
  const pct = Math.max(0, Math.min(100, remaining * 100));
  return (
    <div className={cn("relative rounded-full bg-foreground/10", slim ? "h-1" : "h-1.5")}>
      {pct > 0 ? (
        <div
          className="absolute inset-y-0 left-0 rounded-full"
          style={{ width: `${pct}%`, backgroundColor: color }}
        />
      ) : null}
      {pace !== null ? (
        <span
          aria-hidden
          className="absolute top-1/2 h-3 w-[1.5px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/65"
          style={{ left: `clamp(1px, ${pace * 100}%, calc(100% - 1px))` }}
        />
      ) : null}
    </div>
  );
}

function BankDetailView({
  row,
  detail,
  color,
  editingPlan,
  setEditingPlan,
  colabConfig,
}: {
  readonly row: UsagePageRow;
  readonly detail: UsageBankDetail;
  readonly color: string;
  readonly editingPlan: boolean;
  readonly setEditingPlan: (next: boolean) => void;
  readonly colabConfig: {
    readonly snapshot: ColabUsageSnapshot;
    readonly canEdit: boolean;
    readonly onSave: (next: {
      readonly monthlyGrant: number | null;
      readonly billingDay: number | null;
    }) => Promise<void>;
  } | null;
}) {
  const [pickedDay, setPickedDay] = useState<UsageBankDaySpend | null>(null);
  const shownMachines = pickedDay ? pickedDay.machines : detail.spend.totals;
  const shownTotal = pickedDay ? pickedDay.spentText : detail.spend.totalText;
  const shownTitle = pickedDay
    ? dayFormatter.format(pickedDay.startMs)
    : `Last ${detail.spend.daysCount} days`;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <RowIcon icon={row.icon} displayName={row.displayName} className="size-5" />
        <span className="text-sm font-medium text-foreground">{row.displayName}</span>
        {colabConfig?.canEdit ? (
          <Button
            variant="ghost-muted"
            size="icon-xs"
            className="ms-auto"
            aria-label="Configure Colab plan schedule"
            onClick={() => setEditingPlan(!editingPlan)}
          >
            <SlidersHorizontalIcon className="size-3.5" aria-hidden />
          </Button>
        ) : null}
      </div>

      {editingPlan && colabConfig ? (
        <ColabPlanForm
          snapshot={colabConfig.snapshot}
          onSave={colabConfig.onSave}
          onDone={() => setEditingPlan(false)}
        />
      ) : (
        <>
          <div className="flex flex-col gap-0.5">
            <div className="flex items-baseline gap-1 tabular-nums">
              <span className="text-3xl font-semibold text-foreground">{detail.balanceText}</span>
              <span className="text-sm text-muted-foreground">{detail.unit}</span>
            </div>
            {detail.paceText ? (
              <span className="text-xs text-muted-foreground tabular-nums">{detail.paceText}</span>
            ) : null}
          </div>

          <BankStepChart chart={detail.chart} color={color} />

          {detail.running ? (
            <div className="flex items-center justify-between gap-2 border-t border-border/45 pt-3 text-xs tabular-nums">
              <div>
                <div className="font-medium text-foreground">{detail.running.label}</div>
                <div className="text-muted-foreground">{detail.running.rateText}</div>
              </div>
              <span className="text-muted-foreground">{detail.running.leftText}</span>
            </div>
          ) : null}

          <section className="flex flex-col gap-2 border-t border-border/45 pt-3">
            <h3 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
              GPUs
            </h3>
            {detail.gpus.map((g) => (
              <div key={g.name} className="flex items-start gap-3">
                <div className="w-14 shrink-0">
                  <div className="text-sm font-semibold text-foreground">{g.name}</div>
                  <div className="text-2xs text-muted-foreground">{g.memoryLabel}</div>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <div
                      className="h-2 min-w-1 rounded-full"
                      style={{
                        width: `${Math.max(2, g.share * 65)}%`,
                        backgroundColor: color,
                      }}
                    />
                    <span className="text-sm text-foreground tabular-nums">{g.hoursText}</span>
                  </div>
                  <div className="text-2xs text-muted-foreground tabular-nums">{g.rateText}</div>
                </div>
              </div>
            ))}
          </section>

          <section className="flex flex-col gap-2 border-t border-border/45 pt-3">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                disabled={!pickedDay}
                onClick={() => setPickedDay(null)}
                className={cn(
                  "inline-flex items-center gap-1 text-xs",
                  pickedDay
                    ? "cursor-pointer font-medium text-foreground"
                    : "cursor-default text-muted-foreground",
                )}
              >
                {shownTitle}
                {pickedDay ? <XIcon className="size-3.5 text-muted-foreground" /> : null}
              </button>
              <span className="text-xs font-medium text-foreground tabular-nums">{shownTotal}</span>
            </div>
            <BankSpendBars
              days={detail.spend.days}
              color={color}
              pickedStartMs={pickedDay?.startMs ?? null}
              onPick={setPickedDay}
            />
            <div className="flex flex-col gap-1.5 pt-1">
              {shownMachines.map((m) => (
                <div key={m.name} className="flex items-center gap-2 text-xs tabular-nums">
                  <span className="w-16 shrink-0 truncate text-foreground">{m.name}</span>
                  <div
                    className="h-1.5 min-w-1 rounded-full"
                    style={{ width: `${Math.max(2, m.share * 55)}%`, backgroundColor: color }}
                  />
                  <span className="text-muted-foreground">{m.amountText}</span>
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function BankStepChart({
  chart,
  color,
}: {
  readonly chart: UsageBankDetail["chart"];
  readonly color: string;
}) {
  const w = 360;
  const h = 152;
  const padLeft = 38;
  const padTop = 18;
  const padBottom = 20;
  const plotW = w - padLeft;
  const plotH = h - padTop - padBottom;
  const span = Math.max(1, chart.toMs - chart.fromMs);
  const x = (t: number) => padLeft + ((t - chart.fromMs) / span) * plotW;
  const y = (v: number) => padTop + plotH - (v / Math.max(1, chart.maxY)) * plotH;

  const pathOf = (pts: ReadonlyArray<{ readonly atMs: number; readonly balance: number }>) =>
    pts
      .map((p, i) => `${i === 0 ? "M" : "L"}${x(p.atMs).toFixed(1)},${y(p.balance).toFixed(1)}`)
      .join(" ");
  const areaOf = (pts: ReadonlyArray<{ readonly atMs: number; readonly balance: number }>) =>
    pts.length > 1
      ? `${pathOf(pts)} L${x(pts[pts.length - 1]!.atMs).toFixed(1)},${(padTop + plotH).toFixed(1)} L${x(pts[0]!.atMs).toFixed(1)},${(padTop + plotH).toFixed(1)} Z`
      : "";
  const nowX = x(chart.nowMs);

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      className="w-full select-none"
      role="img"
      aria-label="Balance chart"
    >
      <line
        x1={padLeft}
        y1={padTop + plotH}
        x2={w}
        y2={padTop + plotH}
        stroke="var(--color-border)"
        strokeWidth={1}
      />
      <line
        x1={padLeft}
        y1={y(chart.maxY / 2)}
        x2={w}
        y2={y(chart.maxY / 2)}
        stroke="var(--color-border)"
        strokeWidth={1}
      />
      <line
        x1={padLeft}
        y1={y(chart.maxY)}
        x2={w}
        y2={y(chart.maxY)}
        stroke="var(--color-border)"
        strokeWidth={1}
      />
      <text
        x={padLeft - 6}
        y={y(chart.maxY / 2) + 3}
        textAnchor="end"
        fontSize={10}
        fill="var(--color-muted-foreground)"
      >
        {chart.halfYText}
      </text>
      <text
        x={padLeft - 6}
        y={y(chart.maxY) + 3}
        textAnchor="end"
        fontSize={10}
        fill="var(--color-muted-foreground)"
      >
        {chart.maxYText}
      </text>

      {chart.months.map((m, i) => {
        const mx = x(m.startMs);
        const mid = (x(m.startMs) + x(m.endMs)) / 2;
        return (
          <g key={m.startMs}>
            {i > 0 ? (
              <line
                x1={mx}
                y1={padTop}
                x2={mx}
                y2={padTop + plotH}
                stroke="var(--color-border)"
                strokeWidth={1}
              />
            ) : null}
            <text
              x={mid}
              y={h - 4}
              textAnchor="middle"
              fontSize={10}
              fill={m.current ? "var(--color-foreground)" : "var(--color-muted-foreground)"}
            >
              {m.label}
            </text>
          </g>
        );
      })}

      {chart.future.length > 1 ? (
        <>
          <path d={areaOf(chart.future)} fill={color} fillOpacity={0.09} />
          <path
            d={pathOf(chart.future)}
            fill="none"
            stroke={color}
            strokeWidth={1.5}
            strokeDasharray="4 3"
          />
        </>
      ) : null}
      {chart.history.length > 1 ? (
        <>
          <path d={areaOf(chart.history)} fill={color} fillOpacity={0.22} />
          <path
            d={pathOf(chart.history)}
            fill="none"
            stroke={color}
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : null}

      {chart.steps.map((s) => {
        const sx = x(s.atMs);
        const down = s.to < s.from;
        const tx = sx + 48 <= w ? sx + 4 : sx - 4;
        const anchor = sx + 48 <= w ? "start" : "end";
        const ty = down ? (y(s.from) + y(s.to)) / 2 + 3 : y(s.to) - 4;
        return (
          <g key={`${s.atMs}:${s.from}:${s.to}`}>
            {down ? (
              <line
                x1={sx}
                y1={y(s.from)}
                x2={sx}
                y2={y(s.to)}
                stroke="var(--color-destructive)"
                strokeWidth={2}
                strokeLinecap="round"
              />
            ) : null}
            {!s.joined ? (
              <text
                x={tx}
                y={ty}
                textAnchor={anchor}
                fontSize={10}
                fill={down ? "var(--color-destructive)" : color}
              >
                {s.label}
              </text>
            ) : null}
          </g>
        );
      })}

      <line
        x1={nowX}
        y1={padTop}
        x2={nowX}
        y2={padTop + plotH}
        stroke="var(--color-muted-foreground)"
        strokeOpacity={0.5}
        strokeWidth={1}
      />
      <circle cx={nowX} cy={y(chart.future[0]?.balance ?? 0)} r={5} fill="var(--color-card)" />
      <circle cx={nowX} cy={y(chart.future[0]?.balance ?? 0)} r={3.5} fill={color} />
      <text
        x={Math.max(padLeft, Math.min(w - 28, nowX))}
        y={padTop - 5}
        textAnchor="middle"
        fontSize={10}
        fill="var(--color-muted-foreground)"
      >
        Today
      </text>
    </svg>
  );
}

function BankSpendBars({
  days,
  color,
  pickedStartMs,
  onPick,
}: {
  readonly days: ReadonlyArray<UsageBankDaySpend>;
  readonly color: string;
  readonly pickedStartMs: number | null;
  readonly onPick: (day: UsageBankDaySpend | null) => void;
}) {
  if (days.length === 0) return null;
  const max = Math.max(1, ...days.map((d) => d.spent));
  const tallestIdx = days.reduce((best, d, i) => (d.spent > days[best]!.spent ? i : best), 0);

  return (
    <div className="flex flex-col gap-1">
      <div className="flex h-20 items-end gap-0.5 border-b border-border/60 pb-px">
        {days.map((d, i) => {
          const shown = d.spent >= 0.5;
          const pct = shown ? Math.max(4, (d.spent / max) * 100) : 0;
          const selected = pickedStartMs === d.startMs;
          const dimmed = pickedStartMs !== null && !selected;
          return (
            <button
              key={d.startMs}
              type="button"
              disabled={!shown}
              aria-label={
                shown ? `${shortDateFormatter.format(d.startMs)}: ${d.spentText}` : undefined
              }
              onClick={() => onPick(selected ? null : d)}
              className={cn(
                "relative flex h-full flex-1 items-end justify-center",
                shown ? "cursor-pointer" : "cursor-default",
              )}
            >
              {shown ? (
                <>
                  {pickedStartMs === null && i === tallestIdx ? (
                    <span className="pointer-events-none absolute bottom-full mb-0.5 text-2xs whitespace-nowrap text-muted-foreground tabular-nums">
                      {d.spentText.replace(/ CU$/, "")}
                    </span>
                  ) : null}
                  <span
                    className="w-full rounded-t-xs transition-opacity"
                    style={{
                      height: `${pct}%`,
                      backgroundColor: color,
                      opacity: dimmed ? 0.35 : 1,
                    }}
                  />
                </>
              ) : null}
            </button>
          );
        })}
      </div>
      <div className="flex justify-between text-2xs text-muted-foreground tabular-nums">
        <span>{shortDateFormatter.format(days[0]!.startMs)}</span>
        <span>Today</span>
      </div>
    </div>
  );
}

const FACT_TONE_CLASS: Record<UsageFactTone, string> = {
  normal: "text-foreground",
  warning: "text-warning",
  danger: "text-destructive",
  muted: "text-muted-foreground",
};

/** A facts row's details outside its card, such as in Runway. */
export function FactsRowDetail({ row, now }: { readonly row: UsagePageRow; readonly now: number }) {
  return row.detail.kind === "facts" ? (
    <FactsDetailView
      row={row}
      detail={row.detail}
      color={colorVar(row.colorLight, row.colorDark)}
      now={now}
    />
  ) : null;
}

/** Each day's charges by app and model; one opens into the calls behind it. */
function ChargeDays({ days }: { readonly days: ReadonlyArray<UsageChargeDay> }) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-4 border-t border-border/45 pt-3">
      {days.map((day) => (
        <section key={day.day} className="flex flex-col gap-0.5">
          <h3 className="flex justify-between pb-0.5 text-2xs font-medium text-muted-foreground tabular-nums">
            <span>{day.label}</span>
            <span>{day.totalText}</span>
          </h3>
          {day.charges.map((charge) => (
            <ChargeRow
              key={charge.key}
              charge={charge}
              open={openKey === charge.key}
              onOpenChange={(open) => setOpenKey(open ? charge.key : null)}
            />
          ))}
        </section>
      ))}
    </div>
  );
}

function ChargeRow({
  charge,
  open,
  onOpenChange,
}: {
  readonly charge: UsageCharge;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const line = (
    <>
      <span className="shrink-0 text-foreground">{charge.app}</span>
      <span className="min-w-0 truncate text-muted-foreground">
        {charge.model}, {charge.callsText}
      </span>
      <span
        className={cn(
          "ms-auto shrink-0 tabular-nums",
          charge.pending ? "text-muted-foreground" : "text-foreground",
        )}
      >
        {charge.costText}
      </span>
    </>
  );
  if (charge.calls.length === 0) {
    return <div className="flex items-center gap-2 py-1 pe-5 text-xs">{line}</div>;
  }
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <CollapsibleTrigger className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-2 rounded-md px-2 py-1 text-start text-xs outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
        {line}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 gap-y-1 py-1 pe-5 text-xs text-muted-foreground tabular-nums">
          {charge.calls.map((call, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- two calls can share a moment
            <div key={`${call.atMs}-${index}`} className="contents">
              <dt>{timeFormatter.format(call.atMs)}</dt>
              <dd className="truncate text-foreground">{call.purpose}</dd>
              <dd className="text-end">{call.costText}</dd>
            </div>
          ))}
          {charge.unrecordedText ? (
            <div className="contents">
              <dt className="col-span-2">Calls not recorded</dt>
              <dd className="text-end">{charge.unrecordedText}</dd>
            </div>
          ) : null}
          {charge.chargedText ? (
            <div className="contents">
              <dt className="col-span-2">Charged after credits and discounts</dt>
              <dd className="text-end text-foreground">{charge.chargedText}</dd>
            </div>
          ) : null}
          {charge.pending ? <p className="col-span-3">Not billed yet</p> : null}
        </dl>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function FactsDetailView({
  row,
  detail,
  color,
  now,
}: {
  readonly row: UsagePageRow;
  readonly detail: UsageFactsDetail;
  readonly color: string;
  readonly now: number;
}) {
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <RowIcon icon={row.icon} displayName={row.displayName} className="size-5" />
        <span className="text-sm font-medium text-foreground">{row.displayName}</span>
        {detail.headline ? (
          <span
            className={cn(
              "ms-auto text-sm font-medium tabular-nums",
              FACT_TONE_CLASS[detail.headlineTone ?? "normal"],
            )}
          >
            {detail.headline}
          </span>
        ) : null}
      </div>
      {detail.bar ? <SharedPaceBar bar={detail.bar} color={color} lead now={now} /> : null}
      <div className="flex flex-col gap-3 border-t border-border/45 pt-3">
        {detail.groups.map((group) => (
          <div key={group.title} className="flex flex-col gap-1.5">
            <h3 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
              {group.title}
            </h3>
            <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 text-xs">
              {group.items.map((item) => (
                <div key={item.label} className="contents">
                  <dt className="text-muted-foreground">{item.label}</dt>
                  <dd
                    className={cn("text-end tabular-nums", FACT_TONE_CLASS[item.tone ?? "normal"])}
                  >
                    {item.value}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </div>
      {detail.chargeDays ? <ChargeDays days={detail.chargeDays} /> : null}
      {detail.footnote ? (
        <p className={cn("text-2xs", FACT_TONE_CLASS[detail.footnote.tone ?? "muted"])}>
          {detail.footnote.checkedAtMs !== undefined
            ? `${detail.footnote.text} ${timeFormatter.format(detail.footnote.checkedAtMs)}`
            : detail.footnote.text}
        </p>
      ) : null}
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
  const { account, option } = redeeming;
  const envId = account.envKey ? EnvironmentId.make(account.envKey) : EnvironmentId.make("local");
  const canManage = useEnvironmentScope(envId, AuthProvidersManageScope);
  const consume = useAtomCommand(serverEnvironment.consumeResetCredit, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const m = useMessages();

  const handleConfirm = async () => {
    setBusy(true);
    const input: ProviderConsumeResetCreditInput =
      account.sourceId !== null && account.accountId !== null && option.creditId !== null
        ? {
            sourceId: UsageLimitSourceId.make(account.sourceId),
            accountId: account.accountId,
            creditId: option.creditId,
          }
        : {
            instanceId: ProviderInstanceId.make(account.instanceId ?? ""),
            ...(option.creditId ? { creditId: option.creditId } : {}),
          };
    const result = await consume({ environmentId: envId, input });
    setBusy(false);
    onOpenChange(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: result.value.outcome === "reset" ? "success" : "info",
        title: result.value.warning ?? m(RESET_OUTCOME_TEXT[result.value.outcome]),
      });
    } else {
      toastManager.add({
        type: "error",
        title:
          "error" in result.cause && result.cause.error instanceof Error
            ? result.cause.error.message
            : "Could not use the reset credit.",
      });
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>Use a {option.label.toLowerCase()}?</AlertDialogTitle>
          <AlertDialogDescription>
            This spends one banked reset on {account.label}. It can't be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <Button disabled={busy || !canManage} onClick={() => void handleConfirm()}>
            {busy ? "Using…" : "Use reset"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
