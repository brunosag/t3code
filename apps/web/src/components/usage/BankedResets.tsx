import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ResetPlanKind } from "@t3tools/contracts/providerUsageLimits";
import type { ResetPlanOffer } from "@t3tools/contracts/usagePage";
import { resetPlanOffer } from "@t3tools/shared/resetPlan";
import {
  type BankedReset,
  formatExpiresIn,
  formatExpiryDate,
  type LimitAccount,
  RESET_EXPIRY_SOON_MS,
} from "@t3tools/shared/usageLimits";
import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react";
import { TicketIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { AccountChip } from "./AccountChip";
import { RESET_OUTCOME_TEXT } from "./UsageLimits";

export const expiresSoon = (expiresAt: number | undefined, now: number) =>
  expiresAt !== undefined && expiresAt - now < RESET_EXPIRY_SOON_MS;

/** Spends one banked reset and reports the outcome in a toast. */
export function useRedeemBankedReset(environmentId: EnvironmentId) {
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const consume = useAtomCommand(serverEnvironment.consumeResetCredit, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const m = useMessages();
  const redeem = async (reset: BankedReset) => {
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    setBusy(true);
    const result = await consume({ environmentId, input: reset.input });
    setBusy(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: result.value.outcome === "reset" ? "success" : "info",
        title: result.value.warning ?? m(RESET_OUTCOME_TEXT[result.value.outcome]),
      });
      return;
    }
    toastManager.add({
      type: "error",
      title:
        "error" in result.cause && result.cause.error instanceof Error
          ? result.cause.error.message
          : "Could not use the reset credit.",
    });
  };
  return { canManage, busy, redeem };
}

const toLocalInput = (ms: number) => {
  const date = new Date(ms);
  return new Date(ms - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

/** Moves a hub login's limit reset ahead of its schedule, which the limit's pace then aims at. */
export function ResetPlanSelect({
  accountId,
  offer,
  now,
  className,
}: {
  readonly accountId: string;
  readonly offer: ResetPlanOffer;
  readonly now: number;
  readonly className?: string;
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const setResetPlan = useAtomCommand(
    serverEnvironment.setUsageLimitSourceResetPlan,
    "Change reset time",
  );
  // Each server keeps its own copy of the hub's settings and the freshest reading shows, so all change together.
  const writable = [...presentations].flatMap(([environmentId, { serverConfig }]) =>
    readEnvironmentScope(environmentId, AuthProvidersManageScope)
      ? (serverConfig?.usageLimitSources ?? [])
          .filter((source) => source.accounts.some((account) => account.id === accountId))
          .map((source) => ({ environmentId, sourceId: source.id }))
      : [],
  );
  const { windowId, label, selected, choices, scheduledAtMs } = offer;
  const save = (
    plan: {
      readonly kind: ResetPlanKind;
      readonly atMs: number;
      readonly creditId?: string | undefined;
    } | null,
  ) => {
    const input = plan && {
      kind: plan.kind,
      at: new Date(plan.atMs).toISOString(),
      ...(plan.creditId === undefined ? {} : { creditId: plan.creditId }),
    };
    for (const { environmentId, sourceId } of writable) {
      void setResetPlan({ environmentId, input: { sourceId, accountId, windowId, plan: input } });
    }
  };
  const items = [
    { value: "none", label: "On schedule", atMs: scheduledAtMs },
    ...choices.map(({ kind, label, atMs }) => ({
      value: kind,
      label,
      atMs: kind === "soon" ? null : atMs,
    })),
    { value: "custom", label: "Pick a time", atMs: null },
  ];
  const custom = selected?.kind === "custom" ? selected.atMs : null;
  return (
    <div className={cn("flex flex-col gap-1.5 text-xs", className)}>
      <div className="flex items-center justify-between gap-3">
        <span className="text-muted-foreground">{label}</span>
        <Select
          items={items}
          value={selected?.kind ?? "none"}
          disabled={writable.length === 0}
          onValueChange={(value) => {
            if (value === "custom") {
              const start =
                selected && selected.atMs > now ? selected.atMs : (now + scheduledAtMs) / 2;
              save({ kind: "custom", atMs: Math.min(start, scheduledAtMs) });
            } else save(choices.find((choice) => choice.kind === value) ?? null);
          }}
        >
          <SelectTrigger size="xs" variant="ghost" aria-label={label}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup align="end">
            {items.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                <span className="flex items-baseline justify-between gap-6">
                  {item.label}
                  {item.atMs === null ? null : (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {formatExpiryDate(item.atMs, now)}
                    </span>
                  )}
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      {custom !== null ? (
        <Input
          key={custom}
          type="datetime-local"
          nativeInput
          size="sm"
          aria-label={`${label} time`}
          defaultValue={toLocalInput(custom)}
          min={toLocalInput(now)}
          max={toLocalInput(scheduledAtMs)}
          onBlur={(event) => {
            const at = Date.parse(event.target.value);
            if (event.target.value === toLocalInput(custom)) return;
            if (at > now && at <= scheduledAtMs) save({ kind: "custom", atMs: at });
            else event.target.value = toLocalInput(custom);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
      ) : null}
      {selected ? <p className="text-2xs text-muted-foreground">{selected.note}</p> : null}
    </div>
  );
}

/** A banked count beside its ticket, faint until one of them is about to expire. */
export function BankedTicket({
  count,
  expiresAt,
  now,
  expiryClassName,
  quiet = false,
}: {
  readonly count: number;
  readonly expiresAt: number | undefined;
  readonly now: number;
  /** Where the countdown to the soonest expiry shows; hidden when omitted. */
  readonly expiryClassName?: string;
  /** Dimmer until the soonest expiry is close, for rows where the bars come first. */
  readonly quiet?: boolean;
}) {
  const urgent = expiresSoon(expiresAt, now);
  const calm = quiet ? "text-muted-foreground/55" : "text-muted-foreground/75";
  return (
    <>
      <span
        className={cn(
          "inline-flex items-center gap-1 text-xs tabular-nums",
          urgent ? "font-medium text-foreground" : calm,
        )}
      >
        {/* The icon fades as one layer (opacity, not a translucent color), so its strokes don't
            darken where they cross; the widths match the regular and medium text beside it. */}
        <TicketIcon
          aria-hidden
          strokeWidth={urgent ? 2.2 : 1.9}
          className={cn(
            "size-3.5 shrink-0",
            urgent
              ? "text-warning-foreground"
              : cn("text-muted-foreground", quiet ? "opacity-55" : "opacity-75"),
          )}
        />
        {count}
      </span>
      {expiryClassName !== undefined ? (
        <span
          className={cn(
            "text-xs tabular-nums",
            urgent ? "font-medium text-foreground" : calm,
            expiryClassName,
          )}
        >
          {expiresAt === undefined ? "" : formatExpiresIn(expiresAt - now)}
        </span>
      ) : null}
    </>
  );
}

/** One kind of banked reset on an account: its count and soonest expiry, opening the expiries and redeem. */
export function BankedResetButton({
  reset,
  account,
  environmentId,
  accountName,
  chip,
  now,
}: {
  readonly reset: BankedReset;
  readonly account: LimitAccount;
  readonly environmentId: EnvironmentId;
  readonly accountName: string;
  /** Shown where the button stands without its account's row. */
  readonly chip?: { readonly email: string | undefined; readonly image: string | undefined };
  readonly now: number;
}) {
  const { canManage, busy, redeem } = useRedeemBankedReset(environmentId);
  const [open, setOpen] = useState(false);
  const next = reset.expiries[0];
  const window = account.limits.windows.find((candidate) => candidate.id === reset.windowId);
  const offer =
    account.resetPlans && window
      ? resetPlanOffer(account.limits, account.resetPlans, window, now)
      : null;
  const rows = [
    ...reset.expiries,
    ...Array.from(
      { length: Math.max(0, reset.availableCount - reset.expiries.length) },
      () => null,
    ),
  ];

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="-mx-1 inline-flex h-6 cursor-pointer items-center gap-2 justify-self-start rounded-md px-1 whitespace-nowrap outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-popup-open:bg-accent"
          />
        }
        aria-label={`${accountName}: ${reset.availableCount} ${reset.label.toLowerCase()}${reset.availableCount === 1 ? "" : "s"}${next === undefined ? "" : `, next expires in ${formatExpiresIn(next - now)}`}`}
      >
        {chip ? <AccountChip email={chip.email} image={chip.image} /> : null}
        <BankedTicket
          count={reset.availableCount}
          expiresAt={next}
          now={now}
          expiryClassName="hidden @md/pool:inline"
        />
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="end" width="sm">
        <PopoverTitle>{reset.label}</PopoverTitle>
        <p className="mt-3 mb-1.5 text-2xs text-muted-foreground">Expires</p>
        <ul className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs tabular-nums">
          {rows.map((at, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- resets with one expiry are interchangeable
            <li key={index} className="col-span-2 grid grid-cols-subgrid">
              {at === null ? (
                <span className="text-muted-foreground">Never</span>
              ) : (
                <>
                  <span
                    className={expiresSoon(at, now) ? "text-warning-foreground" : "text-foreground"}
                  >
                    in {formatExpiresIn(at - now)}
                  </span>
                  <span className="text-end text-muted-foreground">
                    {formatExpiryDate(at, now)}
                  </span>
                </>
              )}
            </li>
          ))}
        </ul>
        {offer && "accountId" in reset.input ? (
          <ResetPlanSelect
            accountId={reset.input.accountId}
            offer={offer}
            now={now}
            className="mt-4"
          />
        ) : null}
        <div className="mt-4 flex justify-end gap-2">
          <PopoverClose render={<Button size="sm" variant="outline" />}>Cancel</PopoverClose>
          <Button
            size="sm"
            disabled={busy || !canManage}
            onClick={() => void redeem(reset).then(() => setOpen(false))}
          >
            {busy ? "Using…" : "Use reset"}
          </Button>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
