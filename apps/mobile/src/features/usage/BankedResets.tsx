import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type BankedReset,
  formatExpiresIn,
  formatExpiryDate,
  RESET_EXPIRY_SOON_MS,
} from "@t3tools/shared/usageLimits";
import { useState } from "react";
import { Pressable, View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { AccountChip } from "./AccountChip";
import { useMessages } from "gt-react-native";
import { RESET_OUTCOME_TEXT } from "./UsageLimitsSection";

export const expiresSoon = (expiresAt: number | undefined, now: number) =>
  expiresAt !== undefined && expiresAt - now < RESET_EXPIRY_SOON_MS;

/** Spends one banked reset and reports the outcome in a dialog. */
export function useRedeemBankedReset(environmentId: EnvironmentId) {
  const m = useMessages();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const consume = useAtomCommand(serverEnvironment.consumeResetCredit, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const redeem = async (reset: BankedReset) => {
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    setBusy(true);
    const result = await consume({ environmentId, input: reset.input });
    setBusy(false);
    Dialog.alert(
      result._tag === "Success"
        ? (result.value.warning ?? m(RESET_OUTCOME_TEXT[result.value.outcome]))
        : "error" in result.cause && result.cause.error instanceof Error
          ? result.cause.error.message
          : "Could not use the reset credit.",
    );
  };
  return { canManage, busy, redeem };
}

/** A banked count beside its ticket, faint until one of them is about to expire. */
export function BankedTicket({
  count,
  expiresAt,
  now,
  showExpiry = false,
  expiryClassName,
  quiet = false,
}: {
  readonly count: number | string;
  readonly expiresAt: number | undefined;
  readonly now: number;
  /** Whether the countdown to the soonest expiry shows. */
  readonly showExpiry?: boolean;
  readonly expiryClassName?: string;
  /** A solid, dimmer gray until the soonest expiry is close, for rows where the bars come first. */
  readonly quiet?: boolean;
}) {
  const urgent = expiresSoon(expiresAt, now);
  const calm = quiet ? "text-foreground-tertiary" : "text-foreground-muted opacity-75";
  const tone = urgent ? "font-t3-medium text-foreground" : calm;
  return (
    <>
      <View className={cn("flex-row items-center gap-1", !urgent && !quiet && "opacity-75")}>
        <SymbolView
          name="ticket"
          size={14}
          tintColorClassName={
            urgent
              ? "accent-warning-foreground"
              : quiet
                ? "accent-foreground-tertiary"
                : "accent-foreground-muted"
          }
        />
        <Text
          className={cn(
            "text-xs tabular-nums",
            urgent
              ? "font-t3-medium text-foreground"
              : quiet
                ? "text-foreground-tertiary"
                : "text-foreground-muted",
          )}
        >
          {count}
        </Text>
      </View>
      {showExpiry ? (
        <Text className={cn("text-xs tabular-nums", tone, expiryClassName)}>
          {expiresAt === undefined ? "" : formatExpiresIn(expiresAt - now)}
        </Text>
      ) : null}
    </>
  );
}

/** Asks before spending a banked reset, since a used one can't come back. */
export function confirmRedeem(
  reset: BankedReset,
  accountName: string,
  redeem: (reset: BankedReset) => Promise<void>,
) {
  Dialog.confirm({
    title: `Use a ${reset.label.toLowerCase()}?`,
    message: `This spends one banked reset on ${accountName}. It can't be undone.`,
    confirmText: "Use reset",
    onConfirm: () => void redeem(reset),
  });
}

/** One kind of banked reset on an account: its count and soonest expiry; tapping lists every expiry and redeems. */
export function BankedResetButton({
  reset,
  environmentId,
  accountName,
  chip,
  showExpiry = false,
  now,
}: {
  readonly reset: BankedReset;
  readonly environmentId: EnvironmentId;
  readonly accountName: string;
  /** Shown where the button stands without its account's row. */
  readonly chip?: { readonly email: string | undefined; readonly image: string | undefined };
  readonly showExpiry?: boolean;
  readonly now: number;
}) {
  const { canManage, busy, redeem } = useRedeemBankedReset(environmentId);
  const next = reset.expiries[0];
  const nextIn = next === undefined ? null : formatExpiresIn(next - now);

  const open = () => {
    const lines = [
      ...reset.expiries.map(
        (at) => `in ${formatExpiresIn(at - now)} · ${formatExpiryDate(at, now)}`,
      ),
      ...Array.from(
        { length: Math.max(0, reset.availableCount - reset.expiries.length) },
        () => "Never",
      ),
    ];
    Dialog.alert(
      `${accountName} · ${reset.label}`,
      `Expires\n${lines.join("\n")}`,
      canManage
        ? [
            { text: "Cancel", style: "cancel" },
            { text: "Use reset", onPress: () => void redeem(reset) },
          ]
        : [{ text: "OK", style: "cancel" }],
    );
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${accountName}: ${reset.availableCount} ${reset.label.toLowerCase()}${reset.availableCount === 1 ? "" : "s"}${nextIn ? `, next expires in ${nextIn}` : ""}`}
      disabled={busy}
      onPress={open}
      hitSlop={8}
      className="flex-row items-center gap-1.5 active:opacity-60"
    >
      {chip ? <AccountChip email={chip.email} image={chip.image} /> : null}
      <BankedTicket
        count={busy ? "…" : reset.availableCount}
        expiresAt={next}
        now={now}
        showExpiry={showExpiry}
      />
    </Pressable>
  );
}
