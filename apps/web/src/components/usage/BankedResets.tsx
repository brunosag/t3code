import { AuthProvidersManageScope, type EnvironmentId } from "@t3tools/contracts";
import {
  type BankedReset,
  formatExpiresIn,
  formatExpiryDate,
  RESET_EXPIRY_SOON_MS,
} from "@t3tools/shared/usageLimits";
import { useMessages } from "gt-react";
import { TicketIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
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
  environmentId,
  accountName,
  chip,
  now,
}: {
  readonly reset: BankedReset;
  readonly environmentId: EnvironmentId;
  readonly accountName: string;
  /** Shown where the button stands without its account's row. */
  readonly chip?: { readonly email: string | undefined; readonly image: string | undefined };
  readonly now: number;
}) {
  const { canManage, busy, redeem } = useRedeemBankedReset(environmentId);
  const [open, setOpen] = useState(false);
  const next = reset.expiries[0];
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
        <div className="mt-4 flex justify-end gap-2">
          <PopoverClose render={<Button size="sm" variant="secondary" />}>Cancel</PopoverClose>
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
