import type {
  ResetPlanKind,
  ResetPlans,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { ResetPlanOffer } from "@t3tools/contracts/usagePage";

import { lastOffScheduleRefill } from "./usageLimitRunway.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const WINDOW_KIND_ORDER = { session: 0, weekly: 1, monthly: 2, other: 3 } as const;

/** A window with the reset its owner expects ahead of its schedule. */
export interface LimitWindow extends ServerProviderUsageWindow {
  readonly plan?: {
    /** Comes from using a banked reset, so it can also be used early. */
    readonly banked: boolean;
    /** Epoch millis; past once the reset is due. */
    readonly at: number;
    readonly plannedAt: number;
    readonly remainingPercent: number;
  };
}

const millis = (iso: string | undefined) => {
  const at = iso === undefined ? Number.NaN : Date.parse(iso);
  return Number.isFinite(at) ? at : null;
};

/** The window a banked reset is mainly for; one that doesn't say what it refills is for the weekly, else the longest. */
export function bankedResetWindow(
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  refills: ReadonlyArray<string> | undefined,
): ServerProviderUsageWindow | undefined {
  for (const id of refills ?? []) {
    const window = windows.find((candidate) => candidate.id === id);
    if (window) return window;
  }
  return (
    windows.find((window) => window.kind === "weekly") ??
    [...windows].sort(
      (left, right) => WINDOW_KIND_ORDER[right.kind] - WINDOW_KIND_ORDER[left.kind],
    )[0]
  );
}

/** Each kind of banked reset with the window it is mainly for. */
export function bankedCredits(limits: ServerProviderUsageLimits) {
  const credits = limits.resetCredits;
  if (!credits?.availableCount) return [];
  const kinds = credits.options ?? [
    {
      creditId: credits.nextCreditId,
      availableCount: credits.availableCount,
      expiresAt: credits.nextExpiresAt,
      refills: undefined,
    },
  ];
  return kinds
    .filter((kind) => kind.availableCount > 0)
    .map(({ creditId, availableCount, expiresAt, refills }) => ({
      creditId,
      availableCount,
      expiresAt: millis(expiresAt),
      window: bankedResetWindow(limits.windows, refills),
    }));
}

const windowStart = (window: ServerProviderUsageWindow) => {
  const resetsAt = millis(window.resetsAt);
  return resetsAt === null || !window.windowDurationMins
    ? null
    : resetsAt - window.windowDurationMins * MINUTE;
};

/** How long to keep expecting a reset that is late. */
const LATE = 6 * 60 * MINUTE;

/**
 * A plan lapses with the week it was due in, and once a reset refills the window after it was made.
 * One for a banked reset goes with that reset, and one for a reset that never came, some hours late.
 */
function currentPlan(
  limits: ServerProviderUsageLimits,
  plans: ResetPlans | undefined,
  window: ServerProviderUsageWindow,
  now: number,
) {
  const plan = plans?.[window.id];
  const at = millis(plan?.at);
  const plannedAt = millis(plan?.plannedAt);
  if (!plan || at === null || plannedAt === null) return null;
  const { creditId, kind, remainingPercent } = plan;
  if (creditId === undefined) {
    if (now > at + LATE) return null;
  } else if (!bankedCredits(limits).some((credit) => credit.creditId === creditId)) return null;
  const start = windowStart(window) ?? -Infinity;
  if (at < start || plannedAt < (lastOffScheduleRefill(window) ?? -Infinity)) return null;
  // A window already in use that starts over has reset early. An unused one only starts on first use.
  if (remainingPercent < 100 && start > plannedAt + MINUTE) return null;
  return { kind, at, plannedAt, remainingPercent, creditId };
}

/** Lays the reset expected ahead of the window's schedule over it. */
export function withResetPlan(
  limits: ServerProviderUsageLimits,
  plans: ResetPlans | undefined,
  window: ServerProviderUsageWindow,
  now: number,
): LimitWindow {
  const plan = currentPlan(limits, plans, window, now);
  if (!plan) return window;
  const { at, plannedAt, remainingPercent, creditId } = plan;
  return { ...window, plan: { at, plannedAt, remainingPercent, banked: creditId !== undefined } };
}

/** When the window resets by itself: on its schedule, or when the provider is expected to before that. */
export function expectedReset(window: LimitWindow): number | null {
  const resetsAt = millis(window.resetsAt);
  const { plan } = window;
  return resetsAt === null || !plan || plan.banked ? resetsAt : Math.min(resetsAt, plan.at);
}

/**
 * Where even pace runs: down to nothing at the window's reset, or at one expected before it. It starts full with the window or its last refill, or from what was left when planned.
 * A plan for as soon as possible ends where it starts, or just before by a client's slower clock.
 */
export function paceLine(window: LimitWindow) {
  const start = windowStart(window);
  const resetsAt = millis(window.resetsAt);
  if (start === null || resetsAt === null) return null;
  const refilledAt = Math.max(start, lastOffScheduleRefill(window) ?? start);
  const { plan } = window;
  if (!plan || plan.at >= resetsAt) {
    return { from: refilledAt, startPercent: 100, to: resetsAt };
  }
  return plan.plannedAt > refilledAt
    ? {
        from: plan.plannedAt,
        startPercent: plan.remainingPercent,
        to: plan.at,
      }
    : { from: refilledAt, startPercent: 100, to: plan.at };
}

/** Percent an even pace leaves at `now`; null for a window without a clock. */
export function evenRemaining(window: LimitWindow, now: number): number | null {
  const line = paceLine(window);
  if (!line) return null;
  if (now >= line.to || line.from >= line.to) return 0;
  const left = Math.min(1, (line.to - now) / (line.to - line.from));
  return line.startPercent * left;
}

const PLAN_LABELS: Record<Exclude<ResetPlanKind, "custom">, string> = {
  soon: "Banked reset, as soon as possible",
  even: "Banked reset, evenly through the week",
  expiry: "Banked reset, when it expires",
};

const rate = (percent: number, ms: number) => {
  const perDay = percent / (ms / DAY);
  return perDay < 1 ? "<1%" : `${Math.round(perDay)}%`;
};

/** What it takes to empty the window by `at`, and the daily spend that empties a banked refill by its reset. */
function planNote(
  remaining: number,
  at: number,
  resetsAt: number,
  now: number,
  banked: boolean,
): string {
  if (at >= resetsAt) return "Your limit resets first";
  // Under a day, a daily rate says nothing.
  const before =
    at <= now
      ? null
      : at - now < DAY
        ? `${Math.round(remaining)}% to spend by then`
        : `${rate(remaining, at - now)} a day until then`;
  const after = banked ? `${rate(100, resetsAt - at)} a day after` : null;
  return [before, after].filter((part) => part !== null).join(", ") || "Due now";
}

/** When the login's window can be expected to reset; null when it has no clock to pace. */
export function resetPlanOffer(
  limits: ServerProviderUsageLimits,
  plans: ResetPlans | undefined,
  window: ServerProviderUsageWindow,
  now: number,
): ResetPlanOffer | null {
  const resetsAt = millis(window.resetsAt);
  if (window.kind === "session" || resetsAt === null || resetsAt <= now) return null;
  const remaining = 100 - window.usedPercent;
  const moment = (kind: ResetPlanKind, atMs: number, creditId: string | undefined) => ({
    kind,
    atMs,
    note: planNote(remaining, atMs, resetsAt, now, creditId !== undefined),
    ...(creditId === undefined ? {} : { creditId }),
  });
  // Several kinds of banked reset: the one lost soonest is the one to plan.
  const [credit] = bankedCredits(limits)
    .filter(
      ({ creditId, expiresAt, window: target }) =>
        creditId !== undefined &&
        target?.id === window.id &&
        (expiresAt === null || expiresAt > now),
    )
    .sort((left, right) => (left.expiresAt ?? Infinity) - (right.expiresAt ?? Infinity));
  const choices = [];
  if (credit) {
    const { expiresAt, availableCount, creditId } = credit;
    const choice = (kind: keyof typeof PLAN_LABELS, atMs: number) => ({
      ...moment(kind, atMs, creditId),
      label: PLAN_LABELS[kind],
    });
    // One steady burn to the reset: what is left now, plus a full window for each reset banked.
    const even = now + (resetsAt - now) * (remaining / (remaining + 100 * availableCount));
    choices.push(choice("soon", now));
    if (expiresAt === null || even < expiresAt) choices.push(choice("even", even));
    if (expiresAt !== null) choices.push(choice("expiry", expiresAt));
  }
  const plan = currentPlan(limits, plans, window, now);
  return {
    windowId: window.id,
    label: `${window.label} reset`,
    selected: plan && moment(plan.kind, plan.at, plan.creditId),
    choices,
    scheduledAtMs: resetsAt,
  };
}
