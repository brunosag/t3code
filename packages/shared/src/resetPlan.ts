import type {
  ResetPlan,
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

/** A window with the banked reset its owner plans to use on it. */
export interface LimitWindow extends ServerProviderUsageWindow {
  readonly plan?: {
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

/** A plan lapses with the week it was due in, and once a reset refills the window after it was made. */
function currentPlan(plan: ResetPlan | undefined, window: ServerProviderUsageWindow) {
  const at = millis(plan?.at);
  const plannedAt = millis(plan?.plannedAt);
  if (!plan || at === null || plannedAt === null) return null;
  const since = Math.max(
    lastOffScheduleRefill(window) ?? -Infinity,
    at < (windowStart(window) ?? -Infinity) ? Infinity : -Infinity,
  );
  return plannedAt < since ? null : { at, plannedAt, remainingPercent: plan.remainingPercent };
}

/** Lays the soonest planned use of a banked reset meant for the window over it. */
export function withResetPlan(
  limits: ServerProviderUsageLimits,
  plans: ResetPlans | undefined,
  window: ServerProviderUsageWindow,
): LimitWindow {
  if (!plans) return window;
  const [plan] = bankedCredits(limits)
    .flatMap(({ creditId, window: target }) => {
      if (creditId === undefined || target?.id !== window.id) return [];
      return currentPlan(plans[creditId], window) ?? [];
    })
    .sort((left, right) => left.at - right.at);
  return plan ? { ...window, plan } : window;
}

/**
 * Where even pace runs: down to nothing at the window's reset, or at a banked reset's planned use
 * before it. It starts full with the window or its last refill, or from what was left when planned.
 * A plan for as soon as possible ends where it starts, or just before by a client's slower clock.
 */
export function paceLine(window: LimitWindow) {
  const start = windowStart(window);
  const resetsAt = millis(window.resetsAt);
  if (start === null || resetsAt === null) return null;
  const refilledAt = Math.max(start, lastOffScheduleRefill(window) ?? start);
  const { plan } = window;
  if (!plan || plan.at >= resetsAt) {
    return { from: refilledAt, startPercent: 100, to: resetsAt, planned: false };
  }
  return plan.plannedAt > refilledAt
    ? {
        from: plan.plannedAt,
        startPercent: plan.remainingPercent,
        to: plan.at,
        planned: true,
      }
    : { from: refilledAt, startPercent: 100, to: plan.at, planned: true };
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
  soon: "As soon as possible",
  even: "Evenly through the week",
  expiry: "When it expires",
};

const rate = (percent: number, ms: number) => {
  const perDay = percent / (ms / DAY);
  return perDay < 1 ? "<1%" : `${Math.round(perDay)}%`;
};

/** The daily spend that empties the window by `at`, and the one that empties the refill by its reset. */
function planNote(remaining: number, at: number, resetsAt: number, now: number): string {
  if (at >= resetsAt) return "Your limit resets first";
  const after = rate(100, resetsAt - at);
  // Under an hour, a daily rate says nothing.
  return at - now < 60 * MINUTE
    ? `Then ${after} a day until your limit resets`
    : `${rate(remaining, at - now)} a day until then, ${after} a day after`;
}

/** The moments the login's banked reset can be planned for; null when its window has no clock to pace. */
export function resetPlanOffer(
  limits: ServerProviderUsageLimits,
  plans: ResetPlans | undefined,
  creditId: string,
  now: number,
): ResetPlanOffer | null {
  const credit = bankedCredits(limits).find((candidate) => candidate.creditId === creditId);
  const window = credit?.window;
  const resetsAt = millis(window?.resetsAt);
  if (!credit || !window || window.kind === "session" || resetsAt === null || resetsAt <= now) {
    return null;
  }
  const expiresAt = credit.expiresAt;
  if (expiresAt !== null && expiresAt <= now) return null;
  const remaining = 100 - window.usedPercent;
  const moment = (kind: ResetPlanKind, atMs: number) => ({
    kind,
    atMs,
    note: planNote(remaining, atMs, resetsAt, now),
  });
  // One steady burn to the reset: what is left now, plus a full window for each reset banked.
  const even = now + (resetsAt - now) * (remaining / (remaining + 100 * credit.availableCount));
  const choice = (kind: keyof typeof PLAN_LABELS, atMs: number) => ({
    ...moment(kind, atMs),
    label: PLAN_LABELS[kind],
  });
  const plan = currentPlan(plans?.[creditId], window);
  return {
    selected: plan && plans?.[creditId] ? moment(plans[creditId].kind, plan.at) : null,
    choices: [
      choice("soon", now),
      ...(expiresAt === null || even < expiresAt ? [choice("even", even)] : []),
      ...(expiresAt === null ? [] : [choice("expiry", expiresAt)]),
    ],
    untilMs: expiresAt ?? resetsAt,
  };
}
