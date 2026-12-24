import type {
  ColabUsageConfig,
  ColabUsageReading,
  ColabUsageSnapshot,
} from "@t3tools/contracts/colabUsage";
import * as DateTime from "effect/DateTime";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const COLAB_EXPIRY_DAYS = 90;
const EXPIRY_MS = COLAB_EXPIRY_DAYS * DAY;
const REFILL_MIN_JUMP = 5;
/** Short of the day or so that parts a grant from the expiry of the one three months before it. */
const CORRECTION_WITHIN_MS = 6 * HOUR;
const EXPIRY_MIN_DROP = 1;
const SPEND_MIN_DROP = 0.005;
const EPSILON = 1e-6;

export type ColabWindowDays = 7 | 30 | 90;

export interface ColabRefillEvent {
  readonly at: number;
  readonly amount: number;
  /** What first arrived, before Colab corrected it: the old plan's grant when the plan changed. */
  readonly credited: number;
  readonly balanceAfter: number;
}

/** One of the refills a projection expects. */
export type ColabUpcomingRefill = Omit<ColabRefillEvent, "credited">;

export interface ColabExpiryEvent {
  readonly at: number;
  readonly amount: number;
  readonly balanceAfter: number;
}

export interface ColabSpendInterval {
  readonly from: number;
  readonly to: number;
  readonly amount: number;
  readonly hardware: Readonly<Record<string, number>>;
}

export interface ColabPlan {
  readonly monthlyGrant: number | null;
  readonly billingDay: number | null;
  readonly maxBank: number | null;
  readonly nextRefillAt: number | null;
  readonly source: "configured" | "detected" | "unknown";
}

export interface ColabFifoBatch {
  readonly id: string;
  readonly grantedAt: number | null;
  readonly expiresAt: number | null;
  readonly original: number;
  readonly remaining: number;
  readonly estimated: boolean;
}

export interface ColabHardwareSpend {
  readonly label: string;
  readonly units: number;
  readonly share: number;
}

export interface ColabChartPoint {
  readonly at: number;
  readonly balance: number;
  readonly hardware?: Readonly<Record<string, number>>;
}

export interface ColabProjectedExpiry {
  readonly at: number;
  readonly amount: number;
}

/** Spending this billing month against an even spend of one monthly grant. */
export interface ColabPace {
  readonly pace: "ahead" | "on" | "under";
  /** Percentage points of the grant between what was spent and an even spend. */
  readonly by: number;
  /** The same gap as time on the billing month's clock. */
  readonly byMs: number;
  /** The balance an even spend would have left by now. */
  readonly evenBalance: number;
}

export interface ColabVerdict {
  readonly kind: "out" | "tight" | "expiring" | "healthy" | "idle";
  readonly label: string;
}

export interface ColabAnalysis {
  readonly balance: number;
  readonly burnPerHour: number;
  readonly activeVms: number;
  readonly hardware: Readonly<Record<string, number>>;
  readonly checkedAt: number | null;
  readonly plan: ColabPlan;
  readonly batches: ReadonlyArray<ColabFifoBatch>;
  readonly refills: ReadonlyArray<ColabRefillEvent>;
  readonly expiries: ReadonlyArray<ColabExpiryEvent>;
  readonly burnPerDay24h: number | null;
  readonly burnPerDay7d: number | null;
  readonly effectiveBurnPerDay: number | null;
  readonly spentInWindow: number;
  readonly hardwareSpend: ReadonlyArray<ColabHardwareSpend>;
  readonly from: number;
  readonly to: number;
  readonly maxY: number;
  readonly past: ReadonlyArray<ColabChartPoint>;
  readonly projection: ReadonlyArray<ColabChartPoint>;
  readonly upcomingRefills: ReadonlyArray<ColabUpcomingRefill>;
  readonly projectedExpiries: ReadonlyArray<ColabProjectedExpiry>;
  readonly runsOutAt: number | null;
  readonly recoversAt: number | null;
  readonly verdict: ColabVerdict;
  /** Null without a known grant and billing day, or with under a day of this month on record. */
  readonly pace: ColabPace | null;
}

export interface ColabParsedReading {
  readonly at: number;
  readonly balance: number;
  readonly burnPerHour: number;
  readonly activeVms: number;
  readonly hardware: Readonly<Record<string, number>>;
}

const HARDWARE_WEIGHTS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\bH100\b/i, 12],
  [/\bG4\b/i, 10],
  [/\bA100\b/i, 8],
  [/\bV6E/i, 6],
  [/\bV5E/i, 5],
  [/\bL4\b/i, 2],
  [/\bT4\b/i, 1.5],
  [/High-RAM/i, 0.26],
  [/\bCPU\b/i, 0.08],
];

function hardwareWeight(label: string): number {
  for (const [pattern, weight] of HARDWARE_WEIGHTS) {
    if (pattern.test(label)) return weight;
  }
  return 1;
}

function parseReadings(readings: ReadonlyArray<ColabUsageReading>): ColabParsedReading[] {
  const byTime = new Map<number, ColabParsedReading>();
  for (const reading of readings) {
    const at = Date.parse(reading.at);
    if (!Number.isFinite(at) || !Number.isFinite(reading.balance)) continue;
    byTime.set(at, {
      at,
      balance: Math.max(0, reading.balance),
      burnPerHour: Math.max(0, reading.burnPerHour),
      activeVms: Math.max(0, reading.activeVms),
      hardware: reading.hardware ?? {},
    });
  }
  return [...byTime.values()].sort((a, b) => a.at - b.at);
}

function mergeHardware(
  left: Readonly<Record<string, number>>,
  right: Readonly<Record<string, number>>,
): Readonly<Record<string, number>> {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  if (keys.size === 0) return {};
  const merged: Record<string, number> = {};
  for (const key of keys) {
    const count = Math.max(left[key] ?? 0, right[key] ?? 0);
    if (count > 0) merged[key] = count;
  }
  return merged;
}

/** A drop that no running machine explains. */
function isUnspentDrop(prev: ColabParsedReading, curr: ColabParsedReading): boolean {
  const drop = prev.balance - curr.balance;
  if (drop < EXPIRY_MIN_DROP) return false;
  const hours = Math.max(0, (curr.at - prev.at) / HOUR);
  const idle =
    prev.activeVms === 0 &&
    curr.activeVms === 0 &&
    prev.burnPerHour === 0 &&
    curr.burnPerHour === 0;
  return (idle && hours <= 2) || (hours > 0 && drop > Math.max(50, hours * 60));
}

/**
 * Reads the balance's history as grants, expiries and spending. When a plan changes, Colab first
 * credits the old plan's grant and takes the difference back within the hour; the grant then
 * counts as what was left of it, and the returned readings never show the excess.
 */
export function detectColabEvents(readings: ReadonlyArray<ColabUsageReading>): {
  readonly readings: ColabParsedReading[];
  readonly refills: ColabRefillEvent[];
  readonly expiries: ColabExpiryEvent[];
  readonly spends: ColabSpendInterval[];
} {
  const parsed = parseReadings(readings);
  const refills: ColabRefillEvent[] = [];
  const expiries: ColabExpiryEvent[] = [];
  const spends: ColabSpendInterval[] = [];
  let refillIndex = -1;

  for (let index = 1; index < parsed.length; index++) {
    const prev = parsed[index - 1]!;
    const curr = parsed[index]!;
    const delta = curr.balance - prev.balance;

    if (delta >= REFILL_MIN_JUMP) {
      refills.push({ at: curr.at, amount: delta, credited: delta, balanceAfter: curr.balance });
      refillIndex = index;
    } else if (isUnspentDrop(prev, curr)) {
      const refill = refills.at(-1);
      if (refill && curr.at - refill.at <= CORRECTION_WITHIN_MS && -delta < refill.amount) {
        refills[refills.length - 1] = {
          ...refill,
          amount: refill.amount + delta,
          balanceAfter: refill.balanceAfter + delta,
        };
        for (let i = refillIndex; i < index; i++) {
          parsed[i] = { ...parsed[i]!, balance: Math.max(0, parsed[i]!.balance + delta) };
        }
      } else {
        expiries.push({ at: curr.at, amount: -delta, balanceAfter: curr.balance });
      }
    } else if (delta < -SPEND_MIN_DROP) {
      spends.push({
        from: prev.at,
        to: curr.at,
        amount: -delta,
        hardware: mergeHardware(prev.hardware, curr.hardware),
      });
    }
  }

  return { readings: parsed, refills, expiries, spends };
}

function daysInUtcMonth(year: number, monthIndex: number): number {
  const normalizedYear = year + Math.floor(monthIndex / 12);
  const normalizedMonth = ((monthIndex % 12) + 12) % 12;
  const leap =
    normalizedYear % 4 === 0 && (normalizedYear % 100 !== 0 || normalizedYear % 400 === 0);
  const lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return lengths[normalizedMonth]!;
}

function clampDayOfMonth(year: number, monthIndex: number, day: number): number {
  return Math.min(Math.max(1, day), daysInUtcMonth(year, monthIndex));
}

/**
 * Returns the UTC timestamp for the given billing day in `(year, monthIndex)` anchored to noon UTC
 * so it lands on the same calendar date across time zones (including UTC-3).
 */
function billingDateUtc(year: number, monthIndex: number, billingDay: number): number {
  const clamped = clampDayOfMonth(year, monthIndex, billingDay);
  return Date.UTC(year, monthIndex, clamped, 12, 0, 0, 0);
}

function nextBillingDate(billingDay: number, afterMs: number): number {
  const parts = DateTime.toPartsUtc(DateTime.makeUnsafe(afterMs));
  const year = parts.year;
  const month = parts.month - 1;
  const thisMonth = billingDateUtc(year, month, billingDay);
  if (thisMonth > afterMs) return thisMonth;
  return billingDateUtc(year, month + 1, billingDay);
}

function recentBillingDates(billingDay: number, atMs: number, count: number): number[] {
  const parts = DateTime.toPartsUtc(DateTime.makeUnsafe(atMs));
  const year = parts.year;
  let month = parts.month - 1;
  let candidate = billingDateUtc(year, month, billingDay);
  if (candidate > atMs) {
    month -= 1;
    candidate = billingDateUtc(year, month, billingDay);
  }
  const dates: number[] = [];
  for (let i = 0; i < count; i++) {
    dates.push(billingDateUtc(year, month - i, billingDay));
  }
  return [...dates].reverse();
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

export function resolveColabPlan(
  refills: readonly ColabRefillEvent[],
  config: ColabUsageConfig,
  now: number,
): ColabPlan {
  const detectedGrant = median(refills.map((r) => r.amount));
  const latestRefill = refills.at(-1);
  const detectedDay = latestRefill
    ? DateTime.toPartsUtc(DateTime.makeUnsafe(latestRefill.at)).day
    : null;

  const monthlyGrant = config.monthlyGrant ?? detectedGrant;
  const billingDay = config.billingDay ?? detectedDay;
  const source: ColabPlan["source"] =
    config.monthlyGrant !== undefined || config.billingDay !== undefined
      ? "configured"
      : refills.length > 0
        ? "detected"
        : "unknown";

  return {
    monthlyGrant: monthlyGrant !== null ? Math.round(monthlyGrant * 100) / 100 : null,
    billingDay,
    maxBank: monthlyGrant !== null ? Math.round(monthlyGrant * 3 * 100) / 100 : null,
    nextRefillAt: billingDay !== null ? nextBillingDate(billingDay, now) : null,
    source,
  };
}

export function computeFifoBatches(
  balance: number,
  refills: readonly ColabRefillEvent[],
  spends: readonly ColabSpendInterval[],
  plan: ColabPlan,
  now: number,
): ColabFifoBatch[] {
  if (balance <= EPSILON) return [];

  const activeRefills = refills.filter((r) => r.at <= now && r.at + EXPIRY_MS > now);

  if (activeRefills.length > 0) {
    const oldestAt = activeRefills[0]!.at;
    const batches: Array<{
      id: string;
      grantedAt: number | null;
      expiresAt: number | null;
      original: number;
      remaining: number;
      estimated: boolean;
    }> = [];

    // Replay chronological refills and spends starting from the oldest active refill.
    type TimelineItem =
      | { readonly kind: "refill"; readonly at: number; readonly amount: number }
      | { readonly kind: "spend"; readonly at: number; readonly amount: number };

    const timeline: TimelineItem[] = [
      ...activeRefills.map((r) => ({ kind: "refill" as const, at: r.at, amount: r.amount })),
      ...spends
        .filter((s) => s.to >= oldestAt && s.to <= now)
        .map((s) => ({ kind: "spend" as const, at: s.to, amount: s.amount })),
    ].sort((a, b) => a.at - b.at || (a.kind === "refill" ? -1 : 1));

    for (const item of timeline) {
      for (const batch of batches) {
        if (batch.expiresAt !== null && batch.expiresAt <= item.at) batch.remaining = 0;
      }
      if (item.kind === "refill") {
        batches.push({
          id: `refill-${item.at}`,
          grantedAt: item.at,
          expiresAt: item.at + EXPIRY_MS,
          original: item.amount,
          remaining: item.amount,
          estimated: false,
        });
      } else {
        let toSpend = item.amount;
        for (const batch of batches) {
          if (toSpend <= EPSILON) break;
          if (batch.remaining <= EPSILON) continue;
          const take = Math.min(batch.remaining, toSpend);
          batch.remaining -= take;
          toSpend -= take;
        }
      }
    }

    // Expire any batches past `now`.
    for (const batch of batches) {
      if (batch.expiresAt !== null && batch.expiresAt <= now) batch.remaining = 0;
    }

    const alive = batches.filter((b) => b.remaining > 0.01);
    const trackedTotal = alive.reduce((sum, b) => sum + b.remaining, 0);

    if (balance > trackedTotal + 0.05) {
      const earlier = balance - trackedTotal;
      let grantedAt: number | null = null;
      let expiresAt: number | null = null;
      if (plan.billingDay !== null) {
        const prior = recentBillingDates(plan.billingDay, oldestAt - DAY, 1)[0];
        if (prior !== undefined && prior + EXPIRY_MS > now) {
          grantedAt = prior;
          expiresAt = prior + EXPIRY_MS;
        }
      }
      alive.unshift({
        id: "earlier",
        grantedAt,
        expiresAt,
        original: Math.max(earlier, plan.monthlyGrant ?? earlier),
        remaining: earlier,
        estimated: true,
      });
    } else if (trackedTotal > balance + 0.05) {
      let excess = trackedTotal - balance;
      for (const batch of alive) {
        if (excess <= EPSILON) break;
        const trim = Math.min(batch.remaining, excess);
        batch.remaining -= trim;
        excess -= trim;
      }
    }

    return alive.filter((b) => b.remaining > 0.01);
  }

  // Exact FIFO backward fill when plan grant + billing day are configured (even before first observed refill).
  if (plan.monthlyGrant !== null && plan.billingDay !== null) {
    const grant = plan.monthlyGrant;
    const dates = recentBillingDates(plan.billingDay, now, 3).filter(
      (date) => date + EXPIRY_MS > now,
    );
    if (dates.length === 0) return [];
    let left = balance;
    const filled: ColabFifoBatch[] = [];
    for (let i = dates.length - 1; i >= 0; i--) {
      if (left <= 0.01) break;
      const date = dates[i]!;
      const take = i === 0 ? left : Math.min(left, grant);
      left -= take;
      filled.push({
        id: `est-${date}`,
        grantedAt: date,
        expiresAt: date + EXPIRY_MS,
        original: Math.max(grant, take),
        remaining: take,
        estimated: true,
      });
    }
    return [...filled].reverse();
  }

  return [];
}

function spendInRange(spends: readonly ColabSpendInterval[], since: number, until: number): number {
  let total = 0;
  for (const s of spends) {
    if (s.to <= since || s.from >= until) continue;
    const span = s.to - s.from;
    if (span <= 0) {
      total += s.amount;
      continue;
    }
    const overlap = Math.min(s.to, until) - Math.max(s.from, since);
    total += s.amount * (overlap / span);
  }
  return total;
}

export function computeHardwareSpend(
  spends: readonly ColabSpendInterval[],
  since: number,
  until: number,
): ColabHardwareSpend[] {
  const totals = new Map<string, number>();
  let grandTotal = 0;

  for (const s of spends) {
    if (s.to <= since || s.from >= until) continue;
    const span = s.to - s.from;
    const amount =
      span <= 0 ? s.amount : s.amount * ((Math.min(s.to, until) - Math.max(s.from, since)) / span);
    if (amount <= EPSILON) continue;
    grandTotal += amount;

    const entries = Object.entries(s.hardware).filter(([, count]) => count > 0);
    if (entries.length === 0) {
      totals.set("Unattributed", (totals.get("Unattributed") ?? 0) + amount);
      continue;
    }
    const weighted = entries.map(([label, count]) => ({
      label,
      weight: count * hardwareWeight(label),
    }));
    const weightSum = weighted.reduce((sum, item) => sum + item.weight, 0);
    for (const item of weighted) {
      const share = weightSum > 0 ? item.weight / weightSum : 1 / weighted.length;
      totals.set(item.label, (totals.get(item.label) ?? 0) + amount * share);
    }
  }

  if (grandTotal <= EPSILON) return [];

  return [...totals.entries()]
    .map(([label, units]) => ({
      label,
      units: Math.round(units * 100) / 100,
      share: units / grandTotal,
    }))
    .sort((a, b) => b.units - a.units);
}

function simulateForward(
  startBalance: number,
  startBatches: readonly ColabFifoBatch[],
  burnPerDay: number,
  plan: ColabPlan,
  now: number,
  end: number,
): {
  readonly projection: ColabChartPoint[];
  readonly upcomingRefills: ColabUpcomingRefill[];
  readonly projectedExpiries: ColabProjectedExpiry[];
  readonly runsOutAt: number | null;
  readonly recoversAt: number | null;
} {
  const perMs = Math.max(0, burnPerDay) / DAY;
  const batches: Array<{ remaining: number; expiresAt: number }> =
    startBatches.length > 0
      ? startBatches.map((b) => ({
          remaining: b.remaining,
          expiresAt: b.expiresAt ?? Number.POSITIVE_INFINITY,
        }))
      : startBalance > EPSILON
        ? [{ remaining: startBalance, expiresAt: Number.POSITIVE_INFINITY }]
        : [];

  const total = () => batches.reduce((sum, b) => sum + b.remaining, 0);
  const projection: ColabChartPoint[] = [{ at: now, balance: total() }];
  const upcomingRefills: ColabUpcomingRefill[] = [];
  const projectedExpiries: ColabProjectedExpiry[] = [];
  let runsOutAt: number | null = startBalance <= EPSILON ? now : null;
  let recoversAt: number | null = null;

  const refillSchedule: number[] = [];
  if (plan.monthlyGrant !== null && plan.billingDay !== null) {
    let next = nextBillingDate(plan.billingDay, now);
    while (next <= end) {
      refillSchedule.push(next);
      next = nextBillingDate(plan.billingDay, next + DAY);
    }
  }

  let t = now;
  let refillIdx = 0;

  while (t < end - 1000) {
    const nextRefill = refillSchedule[refillIdx] ?? Number.POSITIVE_INFINITY;
    const nextExpiry = batches.reduce(
      (soonest, b) =>
        b.remaining > EPSILON && b.expiresAt > t ? Math.min(soonest, b.expiresAt) : soonest,
      Number.POSITIVE_INFINITY,
    );
    const active = batches
      .filter((b) => b.remaining > EPSILON)
      .sort((a, b) => a.expiresAt - b.expiresAt);
    const draining = active[0];
    const emptiesAt =
      draining && perMs > 0 ? t + draining.remaining / perMs : Number.POSITIVE_INFINITY;
    // Step at least every 2 days for smooth chart geometry if no events happen.
    const nextTick = Math.min(end, t + 2 * DAY);
    const stop = Math.min(nextRefill, nextExpiry, emptiesAt, nextTick, end);

    if (draining && perMs > 0 && stop > t) {
      draining.remaining =
        stop === emptiesAt ? 0 : Math.max(0, draining.remaining - (stop - t) * perMs);
    }
    t = stop;
    const balAfterDrain = total();
    if (balAfterDrain <= EPSILON && runsOutAt === null && perMs > 0) {
      runsOutAt = t;
    }
    projection.push({ at: t, balance: balAfterDrain });

    if (t === nextExpiry) {
      let expiredAmount = 0;
      for (const b of batches) {
        if (b.expiresAt <= t && b.remaining > EPSILON) {
          expiredAmount += b.remaining;
          b.remaining = 0;
        }
      }
      if (expiredAmount > 0.05) {
        projectedExpiries.push({ at: t, amount: Math.round(expiredAmount * 100) / 100 });
        projection.push({ at: t, balance: total() });
      }
    }

    if (t === nextRefill && plan.monthlyGrant !== null) {
      refillIdx += 1;
      batches.push({ remaining: plan.monthlyGrant, expiresAt: t + EXPIRY_MS });
      const balAfter = total();
      upcomingRefills.push({ at: t, amount: plan.monthlyGrant, balanceAfter: balAfter });
      if (runsOutAt !== null && recoversAt === null && balAfter > EPSILON) {
        recoversAt = t;
      }
      projection.push({ at: t, balance: balAfter });
    }
  }

  return { projection, upcomingRefills, projectedExpiries, runsOutAt, recoversAt };
}

/**
 * Measures from the billing date, or from the first reading when tracking began after it, so a
 * month that's only partly on record is still judged by the days that are.
 */
export function computeColabPace(input: {
  readonly balance: number;
  readonly spends: readonly ColabSpendInterval[];
  readonly plan: ColabPlan;
  readonly trackedSince: number;
  readonly now: number;
}): ColabPace | null {
  const { balance, spends, plan, trackedSince, now } = input;
  if (plan.monthlyGrant === null || plan.monthlyGrant <= 0) return null;
  if (plan.billingDay === null || plan.nextRefillAt === null) return null;
  const cycleStart = recentBillingDates(plan.billingDay, now, 1)[0]!;
  const since = Math.max(cycleStart, trackedSince);
  if (now - since < DAY) return null;
  const spent = spendInRange(spends, since, now);
  const even = (plan.monthlyGrant * (now - since)) / (plan.nextRefillAt - cycleStart);
  const gap = ((spent - even) / plan.monthlyGrant) * 100;
  return {
    pace: gap > 5 ? "ahead" : gap < -5 ? "under" : "on",
    by: Math.round(Math.abs(gap)),
    byMs: Math.round((Math.abs(gap) / 100) * (plan.nextRefillAt - cycleStart)),
    evenBalance: Math.max(0, balance + spent - even),
  };
}

function formatShortDays(ms: number): string {
  const days = Math.max(1, Math.round(ms / DAY));
  return `${days}d`;
}

export function formatComputeUnits(units: number): string {
  if (units >= 100) return Math.round(units).toLocaleString("en-US");
  if (units >= 10) return units.toFixed(1).replace(/\.0$/, "");
  return units.toFixed(2).replace(/0$/, "").replace(/\.0$/, "");
}

function buildVerdict(input: {
  readonly balance: number;
  readonly burnPerDay: number | null;
  readonly plan: ColabPlan;
  readonly runsOutAt: number | null;
  readonly projectedExpiries: readonly ColabProjectedExpiry[];
  readonly pace: ColabPace | null;
  readonly now: number;
}): ColabVerdict {
  const { balance, burnPerDay, plan, runsOutAt, projectedExpiries, pace, now } = input;
  if (balance <= EPSILON) {
    return { kind: "out", label: "No compute units" };
  }
  if (runsOutAt !== null && runsOutAt - now <= 14 * DAY) {
    return { kind: "tight", label: `Runs out in ${formatShortDays(runsOutAt - now)}` };
  }
  const firstExpiry = projectedExpiries[0];
  if (firstExpiry && firstExpiry.amount >= 1) {
    return {
      kind: "expiring",
      label: `${formatComputeUnits(firstExpiry.amount)} CU expire in ${formatShortDays(firstExpiry.at - now)}`,
    };
  }
  if (burnPerDay !== null && burnPerDay > 0.1) {
    if (pace !== null) {
      if (pace.pace === "ahead" && runsOutAt !== null) {
        return { kind: "tight", label: `Runs out in ${formatShortDays(runsOutAt - now)}` };
      }
      return { kind: "healthy", label: pace.pace === "under" ? "Room to spare" : "On pace" };
    }
    if (plan.monthlyGrant !== null) {
      const sustainablePerDay = plan.monthlyGrant / 30;
      if (burnPerDay > sustainablePerDay * 1.1 && runsOutAt !== null) {
        return { kind: "tight", label: `Runs out in ${formatShortDays(runsOutAt - now)}` };
      }
      if (burnPerDay < sustainablePerDay * 0.8) {
        return { kind: "healthy", label: "Room to spare" };
      }
      return { kind: "healthy", label: "On pace" };
    }
    return { kind: "healthy", label: `${formatComputeUnits(burnPerDay)} CU/day` };
  }
  return { kind: "idle", label: `${formatComputeUnits(balance)} CU available` };
}

export function analyzeColabUsage(
  snapshot: ColabUsageSnapshot,
  now: number,
  windowDays: ColabWindowDays = 30,
): ColabAnalysis {
  const { readings: parsed, refills, expiries, spends } = detectColabEvents(snapshot.readings);
  const latest = parsed.at(-1);
  const balance = snapshot.balance ?? latest?.balance ?? 0;
  const burnPerHour = snapshot.burnPerHour ?? latest?.burnPerHour ?? 0;
  const activeVms = snapshot.activeVms ?? latest?.activeVms ?? 0;
  const hardware =
    Object.keys(snapshot.hardware).length > 0 ? snapshot.hardware : (latest?.hardware ?? {});
  const checkedAt = snapshot.checkedAt ? Date.parse(snapshot.checkedAt) : (latest?.at ?? null);

  const plan = resolveColabPlan(refills, snapshot.config, now);
  const batches = computeFifoBatches(balance, refills, spends, plan, now);

  const oldestAt = parsed[0]?.at ?? now;
  const spanMs = Math.max(0, now - oldestAt);
  const spanDays = spanMs / DAY;

  const burnPerDay24h =
    spanMs >= 6 * HOUR ? spendInRange(spends, now - DAY, now) / Math.min(1, spanDays) : null;
  const burnPerDay7d =
    spanMs >= DAY ? spendInRange(spends, now - 7 * DAY, now) / Math.min(7, spanDays) : null;
  const effectiveBurnPerDay =
    burnPerDay7d ?? burnPerDay24h ?? (burnPerHour > 0 ? burnPerHour * 24 : null);

  const windowMs = windowDays * DAY;
  const from = now - windowMs;
  const to = now + windowMs;
  const spentInWindow = spendInRange(spends, from, now);
  const hardwareSpend = computeHardwareSpend(spends, from, now);

  const past: ColabChartPoint[] = parsed
    .filter((r) => r.at >= from && r.at <= now)
    .map((r) => ({ at: r.at, balance: r.balance, hardware: r.hardware }));

  // Anchor left edge if we have a reading just before `from`.
  const beforeFrom = parsed.findLast((r) => r.at < from);
  if (beforeFrom && (past.length === 0 || past[0]!.at > from)) {
    past.unshift({ at: from, balance: beforeFrom.balance, hardware: beforeFrom.hardware });
  }
  if (past.length === 0 || now - past.at(-1)!.at > 60_000) {
    past.push({ at: now, balance, hardware });
  }

  const sim = simulateForward(balance, batches, effectiveBurnPerDay ?? 0, plan, now, to);
  const allBalances = [
    ...past.map((p) => p.balance),
    ...sim.projection.map((p) => p.balance),
    plan.maxBank ?? 0,
    balance,
  ];
  const rawMax = Math.max(100, ...allBalances);
  const maxY = Math.ceil((rawMax * 1.08) / 100) * 100;

  const pace = computeColabPace({ balance, spends, plan, trackedSince: oldestAt, now });
  const verdict = buildVerdict({
    balance,
    burnPerDay: effectiveBurnPerDay,
    plan,
    runsOutAt: sim.runsOutAt,
    projectedExpiries: sim.projectedExpiries,
    pace,
    now,
  });

  return {
    balance,
    burnPerHour,
    activeVms,
    hardware,
    checkedAt: checkedAt !== null && Number.isFinite(checkedAt) ? checkedAt : null,
    plan,
    batches,
    refills,
    expiries,
    burnPerDay24h,
    burnPerDay7d,
    effectiveBurnPerDay,
    spentInWindow,
    hardwareSpend,
    from,
    to,
    maxY,
    past,
    projection: sim.projection,
    upcomingRefills: sim.upcomingRefills,
    projectedExpiries: sim.projectedExpiries,
    runsOutAt: sim.runsOutAt,
    recoversAt: sim.recoversAt,
    verdict,
    pace,
  };
}

/**
 * Picks the freshest Colab snapshot across connected environments and merges their readings
 * so gaps on one host are filled by another.
 */
export function mergeColabUsageSnapshots<EnvId extends string>(
  entries: ReadonlyArray<{
    readonly environmentId: EnvId;
    readonly snapshot: ColabUsageSnapshot;
  }>,
): { readonly environmentId: EnvId; readonly snapshot: ColabUsageSnapshot } | null {
  const available = entries.filter((entry) => entry.snapshot.available);
  if (available.length === 0) return null;

  const primary = [...available].sort((a, b) => {
    const aTime = a.snapshot.checkedAt ? Date.parse(a.snapshot.checkedAt) : 0;
    const bTime = b.snapshot.checkedAt ? Date.parse(b.snapshot.checkedAt) : 0;
    if (aTime !== bTime) return bTime - aTime;
    return b.snapshot.readings.length - a.snapshot.readings.length;
  })[0]!;

  if (available.length === 1) return primary;

  const mergedReadings = new Map<string, ColabUsageReading>();
  for (const entry of available) {
    for (const reading of entry.snapshot.readings) {
      const existing = mergedReadings.get(reading.at);
      if (
        !existing ||
        Object.keys(reading.hardware ?? {}).length > Object.keys(existing.hardware ?? {}).length
      ) {
        mergedReadings.set(reading.at, reading);
      }
    }
  }
  const readings = [...mergedReadings.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const config: ColabUsageConfig = {
    ...(primary.snapshot.config.monthlyGrant !== undefined
      ? { monthlyGrant: primary.snapshot.config.monthlyGrant }
      : available.find((e) => e.snapshot.config.monthlyGrant !== undefined)?.snapshot.config
            .monthlyGrant !== undefined
        ? {
            monthlyGrant: available.find((e) => e.snapshot.config.monthlyGrant !== undefined)!
              .snapshot.config.monthlyGrant,
          }
        : {}),
    ...(primary.snapshot.config.billingDay !== undefined
      ? { billingDay: primary.snapshot.config.billingDay }
      : available.find((e) => e.snapshot.config.billingDay !== undefined)?.snapshot.config
            .billingDay !== undefined
        ? {
            billingDay: available.find((e) => e.snapshot.config.billingDay !== undefined)!.snapshot
              .config.billingDay,
          }
        : {}),
  };

  return {
    environmentId: primary.environmentId,
    snapshot: {
      ...primary.snapshot,
      readings,
      config,
    },
  };
}
