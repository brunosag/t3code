import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";

import type { LimitWindow } from "./resetPlan.ts";
import type { LimitPace } from "./usageLimits.ts";

/** The pool's accounts, each through its own reading of the window. */
interface Pool {
  readonly members: ReadonlyArray<{
    readonly window: LimitWindow;
    /** Part of the pool's quota; equal parts when omitted. */
    readonly share?: number;
  }>;
}

const shareOf = (pool: Pool, member: Pool["members"][number]) =>
  member.share ?? 1 / pool.members.length;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PAST = 2 * DAY;
/** How far back a day-or-longer window's burn reads. */
const BURN = 12 * HOUR;
/** How far back a session's burn reads, and how recent its last spend must be to count as in use. */
const RECENT = HOUR;
const IN_USE = 20 * MINUTE;
/** Burn under this part of the safe pace has room for a heavier day; up to the safe pace it is on pace. */
const ROOM = 0.8;
const EPSILON = 1e-9;
/** Smaller drops outside a scheduled reset are replica jitter or temporary holds settling, not refills. */
const MIN_OFF_SCHEDULE_REFILL = 5;
/** A step holds its last reading, so a cleared window can already show most of an hour's use. */
const MAX_USED_AFTER_CLEARING = 15;

export interface RunwayPoint {
  readonly at: number;
  /** Pool percent left. */
  readonly remaining: number;
}

export interface LimitRunway {
  /** Up to two days back, or now when nothing is recorded. */
  readonly from: number;
  readonly to: number;
  /** Whether the safe pace applies: day-or-longer windows. Shorter ones fill in bursts. */
  readonly paced: boolean;
  /** Recorded pool balance in unbroken stretches, the last ending now; empty until the server has readings. */
  readonly past: ReadonlyArray<readonly RunwayPoint[]>;
  /** Balance ahead at the current burn; at the safe pace while the burn is unknown, or with no more use without a pace. */
  readonly projection: readonly RunwayPoint[];
  readonly refills: ReadonlyArray<{
    readonly at: number;
    readonly percent: number;
    /** Comes from using a banked reset, not from the limit's own. */
    readonly banked: boolean;
  }>;
  /** The first stretch the current burn leaves nothing; null while the burn is unknown. */
  readonly out: { readonly at: number; readonly until: number } | null;
  /**
   * Pool percent per day at the last 12 hours' rate; null until some account has 12 hours of readings.
   * A session's is over the last hour, and null unless some account spent in the last 20 minutes.
   */
  readonly burnPerDay: number | null;
  /** The fastest steady burn that never runs out before quota comes back, and the refill that sets it. */
  readonly safe: { readonly perDay: number; readonly until: number } | null;
  /** The burn against the safe pace; null while either is unknown. */
  readonly pace: LimitPace | null;
}

interface Account {
  balance: number;
  reset: number;
  /** When a reset ahead of schedule refills it; null without one expected. */
  planned: number | null;
  /** The planned one is banked, so it is used as soon as the account runs out. */
  readonly banked: boolean;
  readonly period: number;
  readonly cap: number;
}

/** A session the pool blocks behind its spent weekly quota: no clock of its own, nothing usable. */
function blocked(window: ServerProviderUsageWindow) {
  return window.windowDurationMins === undefined && window.usedPercent >= 100;
}

function accountsOf(pool: Pool, now: number): Account[] | null {
  const accounts: Account[] = [];
  for (const member of pool.members) {
    const { window } = member;
    const cap = 100 * shareOf(pool, member);
    if (blocked(window)) {
      const reset = window.resetsAt ? Date.parse(window.resetsAt) : Infinity;
      accounts.push({
        balance: 0,
        reset: reset > now ? reset : Infinity,
        planned: null,
        banked: false,
        period: Infinity,
        cap,
      });
      continue;
    }
    const period = (window.windowDurationMins ?? 0) * MINUTE;
    let reset = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    // An unused session has no clock yet; it starts full and starts counting on first use.
    if (!Number.isFinite(reset) && period > 0 && period < DAY && window.usedPercent === 0) {
      reset = Infinity;
    }
    if (period <= 0 || Number.isNaN(reset)) return null;
    // A reading taken before its own reset means the window has since refilled.
    const missed = reset > now ? 0 : Math.floor((now - reset) / period) + 1;
    accounts.push({
      balance: missed > 0 ? cap : ((100 - window.usedPercent) / 100) * cap,
      reset: reset + missed * period,
      // A late reset the provider is expected to give has no moment left to count on.
      planned: window.plan && (window.plan.banked || window.plan.at > now) ? window.plan.at : null,
      banked: window.plan?.banked ?? false,
      period,
      cap,
    });
  }
  return accounts.some((account) => Number.isFinite(account.period)) ? accounts : null;
}

/** Quota is lost at an account's next refill; one planned for as soon as it runs out comes first. */
const nextRefill = (account: Account) => Math.min(account.reset, account.planned ?? Infinity);

/**
 * Spends from the account that refills first, since its quota is lost then. A planned reset comes at
 * its moment; a banked one is used `early` when the account runs out before it.
 */
function simulate(
  start: readonly Account[],
  perDay: number,
  now: number,
  end: number,
  early: boolean,
) {
  const accounts = start.map((account) => ({ ...account }));
  const total = () => accounts.reduce((sum, account) => sum + account.balance, 0);
  const perMs = perDay / DAY;
  const points: RunwayPoint[] = [{ at: now, remaining: total() }];
  const refills: Array<{ at: number; percent: number; banked: boolean }> = [];
  let out: { at: number; until: number } | null = null;
  let t = now;
  const refill = (refilled: readonly Account[], planned: boolean) => {
    let restored = 0;
    for (const account of refilled) {
      restored += account.cap - account.balance;
      account.balance = account.cap;
      if (planned) account.planned = null;
      else account.reset += account.period;
    }
    if (restored <= EPSILON) return;
    refills.push({
      at: t,
      percent: restored,
      banked: planned && refilled.some((account) => account.banked),
    });
    points.push({ at: t, remaining: total() });
  };
  while (t < end) {
    // One already due waits for the account to run out rather than waste what it has left.
    refill(
      accounts.filter(
        ({ balance, planned, banked }) =>
          planned !== null && banked && balance <= EPSILON && (early || planned <= t),
      ),
      true,
    );
    const due = (account: Account) =>
      account.planned !== null && account.planned > t ? account.planned : Infinity;
    const refillAt = Math.min(...accounts.map((account) => Math.min(account.reset, due(account))));
    const draining = accounts
      .filter((account) => account.balance > EPSILON)
      .sort((left, right) => nextRefill(left) - nextRefill(right))[0];
    if (!draining && perMs > 0 && out === null) out = { at: t, until: refillAt };
    const emptiesAt = draining && perMs > 0 ? t + draining.balance / perMs : Infinity;
    const stop = Math.min(refillAt, emptiesAt, end);
    if (draining && perMs > 0) {
      draining.balance = stop === emptiesAt ? 0 : draining.balance - (stop - t) * perMs;
    }
    const planned = accounts.filter((account) => due(account) === stop);
    t = stop;
    points.push({ at: t, remaining: total() });
    refill(planned, true);
    refill(
      accounts.filter((account) => account.reset === t),
      false,
    );
  }
  return { points, refills, out };
}

function safeBurn(accounts: readonly Account[], now: number) {
  if (accounts.every((account) => account.balance <= EPSILON)) return null;
  // Every account has refilled once by the last first refill; past it the window repeats. A reset
  // due already has no moment to pace to, so its quota spreads up to the account's own reset.
  const horizon = Math.max(
    ...accounts.map((account) =>
      account.planned !== null && account.planned > now ? nextRefill(account) : account.reset,
    ),
  );
  const runsOut = (perDay: number) => {
    const { out } = simulate(accounts, perDay, now, horizon, false);
    return out !== null && out.at < horizon ? out : null;
  };
  let low = 0;
  let high = 1;
  while (!runsOut(high) && high < 1e6) high *= 2;
  for (let step = 0; step < 40; step++) {
    const middle = (low + high) / 2;
    if (runsOut(middle)) high = middle;
    else low = middle;
  }
  const binding = runsOut(high);
  return binding ? { perDay: low, until: binding.until } : null;
}

function readings(window: ServerProviderUsageWindow, now: number) {
  const history = window.history;
  if (!history) return null;
  const start = Date.parse(history.startsAt);
  const step = (history.stepMins ?? 60) * MINUTE;
  // Each bucket holds its step's last reading, so date it to the step's end.
  return [
    ...history.usedPercent.flatMap((used, index) =>
      used === null ? [] : [{ at: Math.min(start + (index + 1) * step, now), used }],
    ),
    { at: now, used: window.usedPercent },
  ];
}

function scheduledResetBetween(window: ServerProviderUsageWindow) {
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const period = (window.windowDurationMins ?? 0) * MINUTE;
  const step = (window.history?.stepMins ?? 60) * MINUTE;
  // A reading is dated to its step's end, so a reset may fall up to one step before it.
  return (from: number, to: number) =>
    period > 0 &&
    Number.isFinite(reset) &&
    [1, 2, 3].some((k) => from - step < reset - k * period && reset - k * period <= to);
}

function isRefill(
  previous: { readonly at: number; readonly used: number },
  current: { readonly at: number; readonly used: number },
  resetBetween: (from: number, to: number) => boolean,
) {
  // A refill at least halves the reading; off-schedule, require a drop larger than replica jitter.
  return (
    current.used < previous.used / 2 &&
    (previous.used - current.used >= MIN_OFF_SCHEDULE_REFILL ||
      resetBetween(previous.at, current.at))
  );
}

/** When the window was last cleared outside its own schedule since it started, as using a banked reset does. */
export function lastOffScheduleRefill(window: ServerProviderUsageWindow): number | null {
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const start = reset - (window.windowDurationMins ?? 0) * MINUTE;
  const samples = readings(window, Infinity)?.slice(0, -1);
  if (!samples || !(start < reset)) return null;
  const resetBetween = scheduledResetBetween(window);
  for (let index = samples.length - 1; index > 0; index--) {
    const [previous, current] = [samples[index - 1]!, samples[index]!];
    if (previous.at <= start) return null;
    if (
      isRefill(previous, current, resetBetween) &&
      !resetBetween(previous.at, current.at) &&
      // One that only gives part back, such as Claude's Fable reset, doesn't start the window over.
      current.used <= MAX_USED_AFTER_CLEARING &&
      // A spike in one reading isn't quota that was spent and came back.
      (samples[index - 2]?.used ?? previous.used) > current.used * 2
    ) {
      return current.at - (window.history?.stepMins ?? 60) * MINUTE;
    }
  }
  return null;
}

function smoothSamples(
  samples: ReadonlyArray<{ readonly at: number; readonly used: number }>,
  step: number,
  resetBetween: (from: number, to: number) => boolean,
) {
  const smoothed = samples.map((sample) => ({ ...sample }));
  // Trim transient holds and replica spikes backward toward the settled reading, stopping at gaps and refills.
  for (let index = smoothed.length - 2; index >= 0; index--) {
    const previous = samples[index]!;
    const rawNext = samples[index + 1]!;
    if (rawNext.at - previous.at > step || isRefill(previous, rawNext, resetBetween)) continue;
    const current = smoothed[index]!;
    const next = smoothed[index + 1]!;
    if (current.used > next.used) current.used = next.used;
  }
  return smoothed;
}

/** Spend from `base` on. Readings waver by a point or two, so outside a refill only a new high is spent. */
function spending(
  samples: ReadonlyArray<{ readonly at: number; readonly used: number }>,
  base: number,
  resetBetween: (from: number, to: number) => boolean,
) {
  let spent = 0;
  let peak = samples[base]!.used;
  let lastSpendAt = -Infinity;
  for (let index = base + 1; index < samples.length; index++) {
    const previous = samples[index - 1]!;
    const current = samples[index]!;
    const refill = isRefill(previous, current, resetBetween);
    const reset = refill && resetBetween(previous.at, current.at);
    const rise = reset ? current.used : Math.max(0, current.used - peak);
    peak = refill ? current.used : Math.max(peak, current.used);
    spent += rise;
    if (rise > 0) lastSpendAt = current.at;
  }
  return { spent, lastSpendAt };
}

function burnPerDay(pool: Pool, now: number): number | null {
  let total = 0;
  let longEnough = false;
  for (const member of pool.members) {
    const { window } = member;
    const samples = readings(window, now);
    if (!samples) return null;
    const base = samples.findLastIndex((sample) => sample.at <= now - BURN);
    longEnough ||= base >= 0;
    const resetBetween = scheduledResetBetween(window);
    // An account first read within those hours joined the pool then; what it spent since is theirs.
    const { spent } = spending(samples, Math.max(base, 0), resetBetween);
    total += (shareOf(pool, member) * spent) / ((base < 0 ? BURN : now - samples[base]!.at) / DAY);
  }
  return longEnough ? total : null;
}

function recentBurnPerDay(pool: Pool, now: number): number | null {
  let total = 0;
  let inUse = false;
  for (const member of pool.members) {
    if (blocked(member.window)) continue;
    const samples = readings(member.window, now);
    if (!samples) return null;
    const base = Math.max(
      samples.findLastIndex((sample) => sample.at <= now - RECENT),
      0,
    );
    const span = now - samples[base]!.at;
    if (span <= 0) continue;
    const reset = member.window.resetsAt ? Date.parse(member.window.resetsAt) : Number.NaN;
    const period = (member.window.windowDurationMins ?? 0) * MINUTE;
    const step = (member.window.history?.stepMins ?? 60) * MINUTE;
    // A session restarts from zero no later than its current window's start, which its first use sets.
    const { spent, lastSpendAt } = spending(
      samples,
      base,
      (from) => Number.isNaN(reset) || from - step < reset - period,
    );
    if (lastSpendAt > now - IN_USE) inUse = true;
    total += (shareOf(pool, member) * spent) / (span / DAY);
  }
  return inUse ? total : null;
}

function paceOf(burn: number | null, safe: LimitRunway["safe"]): LimitPace | null {
  if (burn === null || safe === null) return null;
  if (burn > safe.perDay) return "ahead";
  return burn < ROOM * safe.perDay ? "under" : "on";
}

function pastBalance(pool: Pool, from: number, now: number): RunwayPoint[][] {
  // A blocked session's own readings show quota it cannot use, so it counts as empty.
  const byAccount = pool.members.map((member) => {
    if (blocked(member.window)) {
      return { share: shareOf(pool, member), hasHistory: true, samples: [] };
    }
    const raw = readings(member.window, now) ?? [];
    const step = (member.window.history?.stepMins ?? 60) * MINUTE;
    const series = [
      ...raw.slice(0, -1).filter((sample) => sample.at < now),
      { at: now, used: member.window.usedPercent },
    ];
    return {
      share: shareOf(pool, member),
      hasHistory: raw.length > 1,
      samples: smoothSamples(series, step, scheduledResetBetween(member.window)).slice(0, -1),
    };
  });
  // An account without readings would draw as empty, not as unknown.
  if (byAccount.some((account) => !account.hasHistory)) return [];
  const times = [
    ...new Set(byAccount.flatMap((account) => account.samples.map((sample) => sample.at))),
  ]
    .filter((at) => at >= from && at < now)
    .sort((left, right) => left - right);
  // An account adds its quota from its first reading, when it joined the pool; a missed read keeps its last.
  const remainingAt = (at: number) =>
    byAccount.reduce((sum, account) => {
      const last = account.samples.findLast((sample) => sample.at <= at);
      return sum + (last ? account.share * (100 - last.used) : 0);
    }, 0);
  const points = [
    ...times.map((at) => ({ at, remaining: remainingAt(at) })),
    {
      at: now,
      remaining: pool.members.reduce(
        (sum, member) => sum + shareOf(pool, member) * (100 - member.window.usedPercent),
        0,
      ),
    },
  ];
  // Readings stop while no client is open; joining across a gap would draw a reset as a slow climb.
  const step = Math.max(
    ...pool.members.map(({ window }) => (window.history?.stepMins ?? 60) * MINUTE),
  );
  const stretches: RunwayPoint[][] = [];
  for (const [index, point] of points.entries()) {
    const previous = points[index - 1];
    if (!previous || point.at - previous.at > step) {
      stretches.push([point]);
      continue;
    }
    // A refill shows up at a reading, so it draws as a jump there, not a climb from the one before.
    if (point.remaining > previous.remaining) {
      stretches.at(-1)!.push({ at: point.at, remaining: previous.remaining });
    }
    stretches.at(-1)!.push(point);
  }
  return stretches.filter((stretch) => stretch.length > 1);
}

/** Spans one window ahead and up to two days back; windows shorter than a day get only a recent burn. */
export function limitRunway(pool: Pool, now: number): LimitRunway | null {
  const accounts = accountsOf(pool, now);
  if (!accounts) return null;
  const period = Math.max(
    ...accounts.flatMap((account) => (Number.isFinite(account.period) ? [account.period] : [])),
  );
  const paced = accounts.every((account) => account.period >= DAY);
  const from = now - Math.min(PAST, period);
  const burn = paced ? burnPerDay(pool, now) : recentBurnPerDay(pool, now);
  const safe = paced ? safeBurn(accounts, now) : null;
  // Without a burn, assuming no more use stacks refills on an untouched balance and looks roomier than it is.
  const { points, refills, out } = simulate(
    accounts,
    burn ?? safe?.perDay ?? 0,
    now,
    now + period,
    true,
  );
  const past = pastBalance(pool, from, now);
  const recorded = past.length > 0;
  return {
    from: recorded ? from : now,
    to: now + period,
    paced,
    past: recorded ? past : [],
    projection: points,
    refills,
    out: burn === null ? null : out,
    burnPerDay: burn,
    safe,
    pace: paceOf(burn, safe),
  };
}
