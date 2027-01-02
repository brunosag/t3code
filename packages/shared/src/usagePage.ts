import type { ColabUsageSnapshot } from "@t3tools/contracts/colabUsage";
import type { ElevenLabsCreditsSnapshot } from "@t3tools/contracts/elevenLabsCredits";
import type {
  GoogleCloudCall,
  GoogleCloudCharge,
  GoogleCloudCredit,
  GoogleCloudCreditsSnapshot,
} from "@t3tools/contracts/googleCloudCredits";
import type {
  ResetPlans,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  UsageBankDaySpend,
  UsageBankDetail,
  UsageBankedSummary,
  UsageBankGpu,
  UsageBankMachineSpend,
  UsageBankMonth,
  UsageBankPoint,
  UsageBankStep,
  UsageDetailAccount,
  UsageDetailBankedOption,
  UsageDetailWindow,
  UsageCharge,
  UsageChargeDay,
  UsageFactGroup,
  UsageFactItem,
  UsageFactsDetail,
  UsageInlineSession,
  UsagePaceBar,
  UsagePaceBarCell,
  UsagePageExtraEnvironment,
  UsagePageProviderInput,
  UsagePageRow,
  UsagePageSnapshot,
  UsageStaleNote,
  UsagePageRunway,
} from "@t3tools/contracts/usagePage";

import * as DateTime from "effect/DateTime";
import { detectColabEvents, mergeColabUsageSnapshots } from "./colabUsage.ts";
import {
  bankedResetWindow,
  evenRemaining,
  expectedReset,
  type LimitWindow,
  paceLine,
  resetPlanOffer,
  withResetPlan,
} from "./resetPlan.ts";
import { limitRunway, type RunwayPoint } from "./usageLimitRunway.ts";
import { waitingOtherModelIds } from "./usageLimits.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const KEEP_MS = 90 * DAY_MS;
/** An expiry this close before or after a grant happens with it: 90 days is a day or two off three months. */
const COLAB_JOIN_MS = 3 * DAY_MS;
// Hubs are re-read every five minutes and a failed read is common, so a carried reading is only
// worth a notice once about two reads have gone by.
const STALE_READING_NOTICE_AFTER_MS = 2 * 5 * 60_000;

export const USAGE_PROVIDER_ORDER: ReadonlyArray<string> = [
  "codex",
  "claudeAgent",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
];

const WINDOW_KIND_ORDER: Readonly<Record<string, number>> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

const CODEX_PLAN_CAPACITY: Readonly<Record<string, number>> = {
  "ChatGPT Plus Subscription": 1,
  "ChatGPT Pro 100 Subscription": 5,
  "ChatGPT Pro 200 Subscription": 20,
};

const CLAUDE_SESSION_CAPACITY: Readonly<Record<string, number>> = {
  Pro: 1,
  Max: 5,
  Ultra: 20,
};

/** Colab's GPUs, strongest first: memory in GB, and CU/h until the user's own readings say. */
const COLAB_GPUS: ReadonlyArray<readonly [name: string, memoryGb: number, guessRate: number]> = [
  ["H100", 80, 14.0],
  ["G4", 96, 11.2],
  ["A100", 80, 9.6],
  ["L4", 24, 2.0],
  ["T4", 16, 1.3],
];
const COLAB_STRENGTH = COLAB_GPUS.map(([name]) => name);

export function usageProviderColors(driver: string): {
  readonly light: string;
  readonly dark: string;
  readonly lighter: boolean;
} {
  switch (driver) {
    case "claudeAgent":
    case "claude":
      return { light: "#D97757", dark: "#D97757", lighter: false };
    case "codex":
      return { light: "#3C3C43", dark: "#E6E6E6", lighter: true };
    case "grok":
      return { light: "#52525B", dark: "#A1A1AA", lighter: false };
    case "cursor":
      return { light: "#8B8B8B", dark: "#8B8B8B", lighter: false };
    case "opencode":
      return { light: "#5B9BBD", dark: "#5B9BBD", lighter: false };
    case "antigravity":
      return { light: "#3186F0", dark: "#3186F0", lighter: false };
    case "pi":
      return { light: "#4D9F8A", dark: "#4D9F8A", lighter: false };
    case "muse":
      return { light: "#0866FF", dark: "#0866FF", lighter: false };
    case "colab":
      return { light: "#F9AB00", dark: "#F9AB00", lighter: true };
    case "googleCloud":
      return { light: "#4285F4", dark: "#4285F4", lighter: false };
    case "elevenLabs":
      return { light: "#3C3C43", dark: "#E6E6E6", lighter: true };
    default:
      return { light: "#6B6B73", dark: "#9A9AA0", lighter: false };
  }
}

export function usageProviderLabel(driver: string): string {
  switch (driver) {
    case "claudeAgent":
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "grok":
      return "Grok";
    case "cursor":
      return "Cursor";
    case "opencode":
      return "OpenCode";
    case "antigravity":
      return "Antigravity";
    case "pi":
      return "Pi";
    case "muse":
      return "Muse";
    case "colab":
      return "Colab";
    case "googleCloud":
      return "Google Cloud";
    case "elevenLabs":
      return "ElevenLabs";
    default:
      return driver.length > 0 ? `${driver[0]!.toUpperCase()}${driver.slice(1)}` : driver;
  }
}

interface PooledWindow {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly resetsAtMs: number | null;
  /** When a banked reset is planned for, when that comes before any reset; past once due. */
  readonly plannedUseMs?: number;
  readonly paceRemainingPercent: number | null;
  readonly windowMs: number | null;
  readonly members: ReadonlyArray<{ readonly window: LimitWindow; readonly share: number }>;
}

/** As the desktop's Runway words it: day-or-longer windows burn per day, sessions per hour. */
function runwayOf(window: PooledWindow, nowMs: number): UsagePageRunway | null {
  const runway = limitRunway(window, nowMs);
  if (runway === null) return null;
  const rate = (value: number) => (value > 0 && value < 1 ? "<1%" : `${Math.round(value)}%`);
  const point = (p: RunwayPoint) => ({ atMs: p.at, remaining: p.remaining });
  const out = window.remainingPercent === 0;
  const safe = runway.paced && !out ? runway.safe : null;
  const burn = runway.burnPerDay;
  return {
    nowMs,
    fromMs: runway.from,
    toMs: runway.to,
    remaining: window.remainingPercent,
    past: runway.past.map((stretch) => stretch.map(point)),
    projection: runway.projection.map(point),
    refills: runway.refills.map((refill) => ({
      atMs: refill.at,
      percent: Math.round(refill.percent),
      top: runway.projection.findLast((p) => p.at === refill.at)?.remaining ?? 0,
      banked: refill.banked,
    })),
    out:
      runway.out && runway.out.at < runway.to
        ? { atMs: runway.out.at, untilMs: runway.out.until }
        : null,
    // Without a burn the projection is already drawn at the safe pace.
    safeEnd:
      safe && burn !== null
        ? {
            atMs: safe.until,
            remaining: window.remainingPercent - (safe.perDay * (safe.until - nowMs)) / 86_400_000,
          }
        : null,
    burnText: burn === null ? null : runway.paced ? `${rate(burn)}/day` : `${rate(burn / 24)}/h`,
    safeText: safe ? `${rate(safe.perDay)}/day` : null,
    ahead: runway.pace === "ahead",
  };
}

interface PaceStanding {
  readonly pace: "ahead" | "under" | "on";
  readonly out: boolean;
  readonly byPercent: number;
  readonly byMs: number | null;
}

interface AccountEntry {
  readonly key: string;
  readonly driver: string;
  readonly label: string;
  readonly email?: string;
  readonly image?: string;
  readonly plan?: string;
  readonly capacity?: number;
  readonly disabled: boolean;
  readonly envKey: string;
  readonly sourceId: string | null;
  readonly accountId: string | null;
  readonly instanceId: string | null;
  readonly limits: ServerProviderUsageLimits;
  readonly stale: boolean;
  readonly resetPlans?: ResetPlans;
}

export interface BuildUsagePageInput {
  readonly environments: ReadonlyArray<UsagePageExtraEnvironment>;
  readonly nowMs?: number;
  readonly timeZone?: string;
  readonly locale?: string;
  /** Optional provider ordering override (used by desktop preferences). */
  readonly providerOrder?: ReadonlyArray<string>;
  /** Optional hidden provider drivers (used by desktop preferences). */
  readonly hiddenDrivers?: ReadonlySet<string>;
  /** Optional hidden limit keys formatted as `${driver}:${windowId}` (used by desktop preferences). */
  readonly hiddenLimits?: ReadonlySet<string>;
  /** Lists Antigravity's untouched Claude and GPT limits, which are otherwise left out. */
  readonly showOtherModels?: boolean;
}

function parseIso(iso: string | undefined | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function formatDurationCompact(ms: number): string {
  const totalMinutes = Math.max(0, Math.round(ms / 60_000));
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (totalHours < 24) return mins > 0 ? `${totalHours}h ${mins}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

function formatResetCountdown(resetsAtMs: number | null, nowMs: number): string {
  if (resetsAtMs === null) return "";
  const diff = resetsAtMs - nowMs;
  if (diff <= 0) return "now";
  return formatDurationCompact(diff);
}

function formatComputeUnits(value: number): string {
  if (value >= 10 || value === 0) return Math.round(value).toLocaleString("en-US");
  return value.toFixed(1);
}

function formatRate(perHour: number): string {
  return perHour >= 10 ? String(Math.round(perHour)) : perHour.toFixed(1);
}

function formatHours(hours: number): string {
  return hours >= 10 ? `${Math.round(hours).toLocaleString("en-US")} h` : `${hours.toFixed(1)} h`;
}

function accountKey(
  driver: string,
  email: string | undefined,
  fingerprint: string | undefined,
): string | null {
  const normEmail = email?.trim().toLowerCase();
  if (normEmail) return `${driver}:${normEmail}`;
  if (fingerprint && fingerprint.trim().length > 0) return `${driver}:cred:${fingerprint}`;
  return null;
}

/**
 * An account is its email (or credential) within its workspace, so the same account reported
 * by a server's own provider and by a hub on each paired server is one row.
 */
function makeAccountKeyResolver(
  reports: ReadonlyArray<{
    readonly driver: string;
    readonly email?: string;
    readonly fingerprint?: string;
    readonly workspaceId?: string;
  }>,
): (
  driver: string,
  email: string | undefined,
  fingerprint: string | undefined,
  workspaceId: string | undefined,
) => string | null {
  const workspaces = new Map<string, Set<string>>();
  for (const r of reports) {
    const key = accountKey(r.driver, r.email, r.fingerprint);
    if (!key || !r.workspaceId) continue;
    let set = workspaces.get(key);
    if (!set) {
      set = new Set();
      workspaces.set(key, set);
    }
    set.add(r.workspaceId);
  }
  return (driver, email, fingerprint, workspaceId) => {
    const key = accountKey(driver, email, fingerprint);
    if (!key) return null;
    if (workspaceId) return `${key}:${workspaceId}`;
    const known = workspaces.get(key);
    if (!known) return key;
    if (known.size === 1) return `${key}:${[...known][0]}`;
    return null;
  };
}

function poolWindows(
  driver: string,
  accounts: ReadonlyArray<AccountEntry>,
  nowMs: number,
): PooledWindow[] {
  interface MemberWin {
    readonly account: AccountEntry;
    readonly win: LimitWindow;
    readonly resetsAtMs: number | null;
  }

  const buckets = new Map<string, MemberWin[]>();
  for (const acc of accounts) {
    const exhaustedWeekly = acc.limits.windows.find(
      (w) =>
        w.usedPercent >= 100 &&
        ((driver === "claudeAgent" && w.id === "seven_day") ||
          (driver === "codex" && w.kind === "weekly")),
    );
    const exhaustedResetMs = parseIso(exhaustedWeekly?.resetsAt);
    const seenBuckets = new Set<string>();

    for (const raw of acc.limits.windows) {
      let win = raw;
      if (raw.kind === "session" && exhaustedWeekly) {
        const rawResetMs = parseIso(raw.resetsAt);
        const alignedReset =
          exhaustedResetMs !== null && (rawResetMs === null || exhaustedResetMs > rawResetMs)
            ? exhaustedWeekly.resetsAt
            : raw.resetsAt;
        win = {
          ...raw,
          usedPercent: 100,
          ...(alignedReset !== undefined ? { resetsAt: alignedReset } : {}),
        };
        delete (win as { windowDurationMins?: number }).windowDurationMins;
      }

      let bucket = driver === "codex" ? win.kind : `${win.kind}:${win.id}`;
      if (seenBuckets.has(bucket)) bucket = `${win.kind}:${win.id}`;
      seenBuckets.add(bucket);

      let list = buckets.get(bucket);
      if (!list) {
        list = [];
        buckets.set(bucket, list);
      }
      const planned = withResetPlan(acc.limits, acc.resetPlans, win, nowMs);
      list.push({ account: acc, win: planned, resetsAtMs: expectedReset(planned) });
    }
  }

  const pooled: PooledWindow[] = [];
  for (const members of buckets.values()) {
    const first = members[0]!.win;
    const capacities = members.map(
      (m) =>
        m.account.capacity ??
        (driver === "codex" && m.account.plan
          ? CODEX_PLAN_CAPACITY[m.account.plan]
          : driver === "claudeAgent" && first.kind === "session" && m.account.plan
            ? CLAUDE_SESSION_CAPACITY[m.account.plan]
            : undefined),
    );
    const allValid = capacities.every((c) => c !== undefined && c > 0);
    const sum = allValid ? capacities.reduce<number>((acc, c) => acc + (c ?? 0), 0) : 0;
    const weights =
      allValid && sum > 0
        ? capacities.map((c) => (c ?? 0) / sum)
        : members.map(() => 1 / members.length);

    const used = Math.max(
      0,
      Math.min(
        100,
        Math.round(members.reduce((sum, m, i) => sum + m.win.usedPercent * weights[i]!, 0)),
      ),
    );
    const remaining = Math.max(0, Math.min(100, 100 - used));

    let timedWeight = 0;
    let elapsedSum = 0;
    let windowMsSum = 0;
    let plannedUseMs = Infinity;
    for (let i = 0; i < members.length; i++) {
      const m = members[i]!;
      const w = weights[i]!;
      const { win } = m;
      const line = paceLine(win);
      if (!line) continue;
      if (win.plan?.banked && line.to === win.plan.at) {
        plannedUseMs = Math.min(plannedUseMs, line.to);
      }
      timedWeight += w;
      elapsedSum += w * (1 - (evenRemaining(win, nowMs) ?? 0) / 100);
      // The time an even pace takes over a full window, which turns a gap into time.
      windowMsSum +=
        line.startPercent > 0
          ? (w * Math.max(0, line.to - line.from) * 100) / line.startPercent
          : 0;
    }
    const paceRemaining =
      timedWeight > 0
        ? Math.max(0, Math.min(100, Math.round((1 - elapsedSum / timedWeight) * 100)))
        : null;
    const windowMs = windowMsSum > 0 ? Math.round(windowMsSum / timedWeight) : null;
    const soonestReset = members
      .filter((m) => m.resetsAtMs !== null)
      .reduce<MemberWin | null>(
        (best, cur) => (best === null || cur.resetsAtMs! < best.resetsAtMs! ? cur : best),
        null,
      );

    pooled.push({
      id: first.id,
      kind: first.kind,
      label: first.label,
      usedPercent: used,
      remainingPercent: remaining,
      resetsAtMs: soonestReset?.resetsAtMs ?? null,
      ...(plannedUseMs < (soonestReset?.resetsAtMs ?? -Infinity) ? { plannedUseMs } : {}),
      paceRemainingPercent: paceRemaining,
      windowMs,
      members: members.map((m, i) => ({ window: m.win, share: weights[i]! })),
    });
  }

  return orderWindows(driver, pooled);
}

function orderWindows(driver: string, windows: PooledWindow[]): PooledWindow[] {
  if (driver === "cursor") {
    const ids = new Set(windows.map((w) => w.id));
    const filtered =
      ids.has("autoPercentUsed") && ids.has("apiPercentUsed")
        ? windows.filter((w) => w.id !== "totalPercentUsed")
        : windows;
    const order = ["totalPercentUsed", "autoPercentUsed", "apiPercentUsed"];
    return [...filtered].sort((a, b) => {
      const ia = order.indexOf(a.id);
      const ib = order.indexOf(b.id);
      return (ia < 0 ? Number.MAX_SAFE_INTEGER : ia) - (ib < 0 ? Number.MAX_SAFE_INTEGER : ib);
    });
  }
  if (driver === "antigravity") {
    const strip = (id: string) => id.replace(/-(5h|weekly|quota)$/, "");
    return [...windows].sort((a, b) => {
      const ag = (a.id.startsWith("gemini-") ? 0 : 1) - (b.id.startsWith("gemini-") ? 0 : 1);
      if (ag !== 0) return ag;
      const sa = strip(a.id);
      const sb = strip(b.id);
      if (sa !== sb) return sa.localeCompare(sb);
      return (WINDOW_KIND_ORDER[a.kind] ?? 99) - (WINDOW_KIND_ORDER[b.kind] ?? 99);
    });
  }
  return [...windows].sort(
    (a, b) => (WINDOW_KIND_ORDER[a.kind] ?? 99) - (WINDOW_KIND_ORDER[b.kind] ?? 99),
  );
}

function paceStandingOf(win: Omit<PooledWindow, "members">): PaceStanding | null {
  if (win.remainingPercent <= 0) {
    return { pace: "ahead", out: true, byPercent: 100, byMs: null };
  }
  if (win.paceRemainingPercent === null) return null;
  const gap = win.remainingPercent - win.paceRemainingPercent;
  const byPercent = Math.abs(gap);
  const pace: PaceStanding["pace"] = gap < -5 ? "ahead" : gap > 5 ? "under" : "on";
  const byMs = win.windowMs !== null ? Math.round((byPercent / 100) * win.windowMs) : null;
  return { pace, out: false, byPercent, byMs };
}

function paceStretchNote(standing: PaceStanding): string | null {
  if (standing.pace === "on") return null;
  if (standing.pace === "under") return `+${standing.byPercent}%`;
  return `\u2212${standing.byMs !== null ? formatDurationCompact(standing.byMs) : `${standing.byPercent}%`}`;
}

function paceStandingText(standing: PaceStanding): string {
  if (standing.out) return "used up";
  if (standing.pace === "on") return "on pace";
  const gap =
    standing.byMs !== null ? formatDurationCompact(standing.byMs) : `${standing.byPercent}%`;
  return standing.pace === "under" ? `${gap} under pace` : `${gap} ahead of pace`;
}

function bankedByWindow(
  driver: string,
  accounts: ReadonlyArray<AccountEntry>,
  pooled: ReadonlyArray<PooledWindow>,
): Map<string, UsageBankedSummary> {
  interface Placed {
    readonly windowId: string;
    readonly count: number;
    readonly expiryMs: number | null;
  }
  const placed: Placed[] = [];
  for (const acc of accounts) {
    const credits = acc.limits.resetCredits;
    if (!credits || credits.availableCount <= 0) continue;
    const windows = acc.limits.windows;
    if (windows.length === 0) continue;
    const pooledFor = (w: ServerProviderUsageWindow): string | null =>
      (
        pooled.find((p) => p.id === w.id) ??
        pooled.find((p) => driver === "codex" && p.kind === w.kind)
      )?.id ?? null;

    if (!credits.options || credits.options.length === 0) {
      const id = pooledFor(bankedResetWindow(windows, undefined)!);
      if (id) {
        placed.push({
          windowId: id,
          count: credits.availableCount,
          expiryMs: parseIso(credits.nextExpiresAt),
        });
      }
    } else {
      for (const o of credits.options) {
        if (o.availableCount <= 0) continue;
        const id = pooledFor(bankedResetWindow(windows, o.refills)!);
        if (id) {
          placed.push({
            windowId: id,
            count: o.availableCount,
            expiryMs: parseIso(o.expiresAt),
          });
        }
      }
    }
  }

  const out = new Map<string, UsageBankedSummary>();
  for (const p of placed) {
    const cur = out.get(p.windowId);
    if (!cur) {
      out.set(p.windowId, { count: p.count, soonestExpiryMs: p.expiryMs });
    } else {
      const soonest =
        cur.soonestExpiryMs === null
          ? p.expiryMs
          : p.expiryMs === null
            ? cur.soonestExpiryMs
            : Math.min(cur.soonestExpiryMs, p.expiryMs);
      out.set(p.windowId, { count: cur.count + p.count, soonestExpiryMs: soonest });
    }
  }
  return out;
}

function buildProviderRows(input: BuildUsagePageInput, nowMs: number): UsagePageRow[] {
  const reports: Array<{
    readonly driver: string;
    readonly email?: string;
    readonly fingerprint?: string;
    readonly workspaceId?: string;
  }> = [];
  for (const env of input.environments) {
    for (const p of env.providers) {
      if (!p.enabled) continue;
      reports.push({
        driver: p.driver,
        ...(p.email !== undefined ? { email: p.email } : {}),
        ...(p.usageLimits?.credentialFingerprint !== undefined
          ? { fingerprint: p.usageLimits.credentialFingerprint }
          : {}),
        ...(p.workspaceId !== undefined ? { workspaceId: p.workspaceId } : {}),
      });
    }
    for (const src of env.usageLimitSources) {
      for (const acc of src.accounts) {
        reports.push({
          driver: acc.driver,
          ...(acc.email !== undefined ? { email: acc.email } : {}),
          ...(acc.usageLimits.credentialFingerprint !== undefined
            ? { fingerprint: acc.usageLimits.credentialFingerprint }
            : {}),
          ...(acc.workspaceId !== undefined ? { workspaceId: acc.workspaceId } : {}),
        });
      }
    }
  }
  const keyOf = makeAccountKeyResolver(reports);
  const entriesByKey = new Map<string, AccountEntry>();

  // Local providers
  for (const env of input.environments) {
    for (const p of env.providers) {
      const ul = p.usageLimits;
      if (
        !ul ||
        !p.enabled ||
        !p.installed ||
        ul.unavailable !== undefined ||
        ul.windows.length === 0
      ) {
        continue;
      }
      if (input.hiddenDrivers?.has(p.driver)) continue;
      const key =
        keyOf(p.driver, p.email, ul.credentialFingerprint, p.workspaceId) ??
        `${env.envKey}:inst:${p.instanceId}`;
      const other = entriesByKey.get(key);
      if (other && (parseIso(other.limits.checkedAt) ?? 0) > (parseIso(ul.checkedAt) ?? 0))
        continue;
      entriesByKey.set(key, {
        key,
        driver: p.driver,
        label: p.email ?? p.authLabel ?? p.displayName,
        ...(p.email !== undefined ? { email: p.email } : {}),
        disabled: false,
        envKey: env.envKey,
        sourceId: null,
        accountId: null,
        instanceId: p.instanceId,
        limits: ul,
        stale: false,
      });
    }
  }

  // Hub accounts take over a server's own login of the same identity (keeping its instance),
  // and a hub every paired server lists shows once, from its freshest reading.
  for (const env of input.environments) {
    for (const src of env.usageLimitSources) {
      const srcCheckedMs = parseIso(src.checkedAt) ?? 0;
      for (const acc of src.accounts) {
        const ul = acc.usageLimits;
        if (ul.unavailable !== undefined || ul.windows.length === 0) continue;
        if (input.hiddenDrivers?.has(acc.driver)) continue;
        const key =
          keyOf(acc.driver, acc.email, ul.credentialFingerprint, acc.workspaceId) ??
          `${env.envKey}:hub:${src.id}:${acc.id}:${acc.workspaceId ?? ""}`;
        const existing = entriesByKey.get(key);
        const accCheckedMs = parseIso(ul.checkedAt) ?? 0;
        if (existing?.sourceId !== null && existing !== undefined) {
          if ((parseIso(existing.limits.checkedAt) ?? 0) >= accCheckedMs) continue;
        }
        entriesByKey.set(key, {
          key,
          driver: acc.driver,
          label: acc.email ?? acc.name ?? acc.id,
          ...(acc.email !== undefined ? { email: acc.email } : {}),
          ...(acc.image !== undefined ? { image: acc.image } : {}),
          ...(acc.plan !== undefined ? { plan: acc.plan } : {}),
          ...(acc.capacity !== undefined ? { capacity: acc.capacity } : {}),
          disabled: acc.disabled === true,
          envKey: env.envKey || existing?.envKey || "",
          sourceId: src.id,
          accountId: acc.id,
          instanceId: existing?.instanceId ?? null,
          limits: ul,
          stale: accCheckedMs < srcCheckedMs,
          resetPlans: acc.resetPlans ?? {},
        });
      }
    }
  }

  const grouped = new Map<string, AccountEntry[]>();
  for (const entry of entriesByKey.values()) {
    let list = grouped.get(entry.driver);
    if (!list) {
      list = [];
      grouped.set(entry.driver, list);
    }
    list.push(entry);
  }

  const order = input.providerOrder
    ? [...new Set([...input.providerOrder, ...USAGE_PROVIDER_ORDER])]
    : USAGE_PROVIDER_ORDER;
  const rank = (driver: string) => {
    const idx = order.indexOf(driver);
    return idx < 0 ? Number.MAX_SAFE_INTEGER : idx;
  };
  const sortedDrivers = [...grouped.keys()].sort((a, b) => {
    const d = rank(a) - rank(b);
    return d !== 0 ? d : a.localeCompare(b);
  });

  const rows: UsagePageRow[] = [];
  for (const driver of sortedDrivers) {
    const allAccounts = grouped.get(driver)!;
    const activeAccounts = allAccounts.filter((a) => !a.disabled);
    const poolInput = activeAccounts.length > 0 ? activeAccounts : allAccounts;
    const allPooled = poolWindows(driver, poolInput, nowMs);
    if (allPooled.length === 0) continue;

    const waiting =
      driver === "antigravity" && !input.showOtherModels
        ? waitingOtherModelIds(poolInput.flatMap((a) => a.limits.windows))
        : new Set<string>();
    const isListed = (id: string) =>
      !waiting.has(id) && !input.hiddenLimits?.has(`${driver}:${id}`);
    const visiblePooled = allPooled.filter((w) => isListed(w.id));
    const colors = usageProviderColors(driver);
    const displayName = usageProviderLabel(driver);
    const allOff = activeAccounts.length === 0;
    const bankedMap = bankedByWindow(driver, allAccounts, allPooled);

    const detailWindows: UsageDetailWindow[] = visiblePooled.map((w) => ({
      id: w.id,
      label: w.label,
      remainingPercent: w.remainingPercent,
      resetsAtMs: w.resetsAtMs,
      paceRemainingPercent: w.paceRemainingPercent,
    }));
    const detailAccounts: UsageDetailAccount[] = allAccounts.map((acc) => {
      const credits = acc.limits.resetCredits;
      const bankedOptions: UsageDetailBankedOption[] =
        credits && credits.availableCount > 0
          ? (credits.options && credits.options.length > 0
              ? credits.options
              : [
                  {
                    creditId: credits.nextCreditId ?? "",
                    label: "Banked reset",
                    description: "",
                    availableCount: credits.availableCount,
                    ...(credits.nextExpiresAt !== undefined
                      ? { expiresAt: credits.nextExpiresAt }
                      : {}),
                  },
                ]
            )
              .filter((o) => o.availableCount > 0)
              .map((o) => ({
                creditId: o.creditId.length > 0 ? o.creditId : null,
                label: o.label,
                availableCount: o.availableCount,
                expiresAtMs: parseIso(o.expiresAt),
              }))
          : [];
      return {
        key: acc.key,
        label: acc.label,
        ...(acc.email !== undefined ? { email: acc.email } : {}),
        ...(acc.image !== undefined ? { image: acc.image } : {}),
        disabled: acc.disabled,
        envKey: acc.envKey,
        sourceId: acc.sourceId,
        accountId: acc.accountId,
        instanceId: acc.instanceId,
        windows: acc.limits.windows
          .filter((w) => isListed(w.id))
          .map((w) => ({
            label: w.label,
            remainingPercent: Math.max(0, Math.min(100, Math.round(100 - w.usedPercent))),
          })),
        bankedOptions,
        resets:
          acc.sourceId === null
            ? []
            : acc.limits.windows.flatMap(
                (window) => resetPlanOffer(acc.limits, acc.resetPlans, window, nowMs) ?? [],
              ),
      };
    });

    if (allOff || visiblePooled.length === 0) {
      const message = allOff ? "Every hub account is off." : "Every limit is hidden.";
      rows.push({
        id: `p-${driver}`,
        icon: driver,
        displayName,
        colorLight: colors.light,
        colorDark: colors.dark,
        lighter: colors.lighter,
        message,
        lead: null,
        leadBanked: null,
        inlineSessions: [],
        staleNotes: [],
        accessibilityLabel: `${displayName}: ${message} Show details`,
        detail: {
          kind: "provider",
          driver,
          windows: detailWindows,
          accounts: detailAccounts,
          runway: null,
        },
      });
      continue;
    }

    const lead = visiblePooled.find((w) => w.kind !== "session") ?? visiblePooled[0]!;
    const leadStanding = paceStandingOf(lead);
    const leadResetText = formatResetCountdown(lead.resetsAtMs, nowMs);
    const leadA11y = [
      `${displayName}: ${lead.remainingPercent}% left`,
      leadStanding ? paceStandingText(leadStanding) : null,
      lead.plannedUseMs === undefined
        ? null
        : lead.plannedUseMs > nowMs
          ? `banked reset planned in ${formatResetCountdown(lead.plannedUseMs, nowMs)}`
          : "banked reset planned for when it runs out",
      leadResetText ? `resets in ${leadResetText}` : null,
    ]
      .filter(Boolean)
      .join(", ");

    const leadNote = leadStanding ? paceStretchNote(leadStanding) : null;
    const leadBar: UsagePaceBar = {
      remaining: lead.remainingPercent / 100,
      pace: lead.paceRemainingPercent !== null ? lead.paceRemainingPercent / 100 : null,
      standing: leadStanding && !leadStanding.out ? leadStanding.pace : null,
      note: leadNote,
      noteTone: leadStanding?.pace === "ahead" ? "spent" : "base",
      resetsAtMs: lead.plannedUseMs ?? lead.resetsAtMs,
      ...(lead.plannedUseMs !== undefined ? { countsToPlannedUse: true } : {}),
      accessibilityLabel: leadA11y,
    };

    // Tight sessions: under half and strictly tighter than the lead.
    const inlineSessions: UsageInlineSession[] = visiblePooled
      .filter(
        (w) =>
          w.kind === "session" &&
          w !== lead &&
          w.remainingPercent < Math.min(50, lead.remainingPercent),
      )
      .map((s) => {
        const sStanding = paceStandingOf(s);
        const sReset = formatResetCountdown(s.resetsAtMs, nowMs);
        const sA11y = [
          `${s.label}: ${s.remainingPercent}% left`,
          sStanding ? paceStandingText(sStanding) : null,
          sReset ? `resets in ${sReset}` : null,
        ]
          .filter(Boolean)
          .join(", ");
        return {
          key: `${s.kind}:${s.id}`,
          label: s.label,
          bar: {
            remaining: s.remainingPercent / 100,
            pace: s.paceRemainingPercent !== null ? s.paceRemainingPercent / 100 : null,
            standing: sStanding && !sStanding.out ? sStanding.pace : null,
            note: null,
            noteTone: "base",
            resetsAtMs: s.resetsAtMs,
            accessibilityLabel: sA11y,
          },
          banked: bankedMap.get(s.id) ?? null,
        };
      });

    const staleNotes: UsageStaleNote[] = activeAccounts
      .filter((a) => {
        if (!a.stale) return false;
        const checkedMs = parseIso(a.limits.checkedAt);
        return checkedMs !== null && nowMs - checkedMs >= STALE_READING_NOTICE_AFTER_MS;
      })
      .map((a) => ({
        accountLabel: a.label,
        checkedAtMs: parseIso(a.limits.checkedAt)!,
      }));

    rows.push({
      id: `p-${driver}`,
      icon: driver,
      displayName,
      colorLight: colors.light,
      colorDark: colors.dark,
      lighter: colors.lighter,
      message: null,
      lead: leadBar,
      leadBanked: bankedMap.get(lead.id) ?? null,
      inlineSessions,
      staleNotes,
      accessibilityLabel: `${leadA11y}. Show details`,
      detail: {
        kind: "provider",
        driver,
        windows: detailWindows,
        accounts: detailAccounts,
        runway: runwayOf(lead, nowMs),
      },
    });
  }
  return rows;
}

interface ColabBatch {
  granted: number;
  remaining: number;
  grantedAtMs: number;
  expiresAtMs: number;
  exact: boolean;
}

function median(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function utcParts(ms: number): { year: number; monthIndex: number; day: number } {
  const parts = DateTime.toPartsUtc(DateTime.makeUnsafe(ms));
  return { year: parts.year, monthIndex: parts.month - 1, day: parts.day };
}

function utcDayOfMonth(ms: number): number {
  return utcParts(ms).day;
}

function utcNoon(year: number, monthIndex: number, day: number): number {
  const dt = DateTime.makeUnsafe(Date.UTC(year, monthIndex + 1, 0));
  const daysInMonth = DateTime.toPartsUtc(dt).day;
  const clamped = Math.max(1, Math.min(daysInMonth, day));
  return Date.UTC(year, monthIndex, clamped, 12, 0, 0, 0);
}

function nextBillingDate(day: number, nowMs: number): number {
  const d = utcParts(nowMs);
  const thisMonth = utcNoon(d.year, d.monthIndex, day);
  if (thisMonth > nowMs) return thisMonth;
  return utcNoon(d.year, d.monthIndex + 1, day);
}

function pastBillingDates(day: number, atMs: number, count: number): number[] {
  const d = utcParts(atMs);
  const thisMonth = utcNoon(d.year, d.monthIndex, day);
  const baseYear = d.year;
  const baseMonth = thisMonth <= atMs ? d.monthIndex : d.monthIndex - 1;
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    out.push(utcNoon(baseYear, baseMonth - i, day));
  }
  return out;
}

/** Local calendar date parts in `timeZone` (falls back to UTC if invalid). */
function makeZoneHelper(timeZone: string | undefined) {
  const tz = (() => {
    if (!timeZone) return "UTC";
    try {
      Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions();
      return timeZone;
    } catch {
      return "UTC";
    }
  })();
  const partsFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const monthFmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short" });

  function localParts(ms: number): {
    y: number;
    m: number;
    d: number;
    h: number;
    min: number;
    s: number;
  } {
    const map: Record<string, number> = {};
    for (const p of partsFmt.formatToParts(ms)) {
      if (p.type !== "literal") map[p.type] = Number(p.value);
    }
    return {
      y: map.year!,
      m: map.month! - 1,
      d: map.day!,
      h: map.hour === 24 ? 0 : map.hour!,
      min: map.minute!,
      s: map.second!,
    };
  }

  /** Epoch ms for local midnight of (y, m, d) in `tz` (handles DST cleanly via two-pass offset). */
  function startOfLocalDay(y: number, m: number, d: number): number {
    const approx = Date.UTC(y, m, d, 0, 0, 0, 0);
    const p1 = localParts(approx);
    const asUtc1 = Date.UTC(p1.y, p1.m, p1.d, p1.h, p1.min, p1.s, 0);
    const pass1 = approx - (asUtc1 - approx);
    const p2 = localParts(pass1);
    const asUtc2 = Date.UTC(p2.y, p2.m, p2.d, p2.h, p2.min, p2.s, 0);
    return pass1 - (asUtc2 - approx);
  }

  function dayKeyOf(ms: number): { key: string; y: number; m: number; d: number } {
    const p = localParts(ms);
    const key = `${p.y}-${String(p.m + 1).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
    return { key, y: p.y, m: p.m, d: p.d };
  }

  function addDays(
    y: number,
    m: number,
    d: number,
    delta: number,
  ): { key: string; y: number; m: number; d: number } {
    const next = utcParts(Date.UTC(y, m, d + delta));
    const ny = next.year;
    const nm = next.monthIndex;
    const nd = next.day;
    return {
      key: `${ny}-${String(nm + 1).padStart(2, "0")}-${String(nd).padStart(2, "0")}`,
      y: ny,
      m: nm,
      d: nd,
    };
  }

  function monthLabel(ms: number): string {
    return monthFmt.format(ms);
  }

  return { localParts, startOfLocalDay, dayKeyOf, addDays, monthLabel };
}

function niceMaxY(v: number): number {
  if (v <= 0) return 10;
  const mag = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (m * mag >= v * 1.02) return m * mag;
  }
  return 10 * mag;
}

function colabStrength(label: string): number {
  const lower = label.toLowerCase();
  const idx = COLAB_STRENGTH.findIndex((name) => lower.startsWith(name.toLowerCase()));
  if (idx >= 0) return idx;
  return COLAB_STRENGTH.length + (label.startsWith("CPU") ? 1 : 0);
}

function buildColabRow(
  usage: ColabUsageSnapshot | undefined,
  nowMs: number,
  timeZone: string | undefined,
): UsagePageRow | null {
  if (!usage || !usage.available || usage.balance === undefined) return null;
  const balance = usage.balance;
  const z = makeZoneHelper(timeZone);

  const { readings, refills, spends } = detectColabEvents(usage.readings);

  const billingDay =
    usage.config.billingDay ?? (refills.length > 0 ? utcDayOfMonth(refills.at(-1)!.at) : undefined);
  const monthlyRefills =
    billingDay !== undefined
      ? refills.filter((r) => (utcDayOfMonth(r.at) - billingDay + 31) % 31 <= 2)
      : [];
  const typicalGrant = usage.config.monthlyGrant ?? median(refills.map((r) => r.amount));
  // Grants from before the first reading are sized by the first one seen arriving, as it was first
  // credited: later ones may be another plan's.
  const heldGrantSize = monthlyRefills[0]?.credited ?? typicalGrant;
  const nextGrantSize = usage.config.monthlyGrant ?? monthlyRefills.at(-1)?.amount ?? typicalGrant;
  const nextGrant =
    nextGrantSize !== null && billingDay !== undefined
      ? { amount: nextGrantSize, atMs: nextBillingDate(billingDay, nowMs) }
      : null;

  // FIFO held batches
  const batches: ColabBatch[] = [];
  const first = readings[0];
  const startMs = first?.at ?? nowMs;
  const held = first?.balance ?? balance;
  const before = billingDay !== undefined ? pastBillingDates(billingDay, startMs, 3) : null;
  if (held > 0.01) {
    if (before && heldGrantSize !== null && held <= heldGrantSize * 3 + 0.5) {
      let left = held;
      for (const at of before) {
        if (left <= 0.01) break;
        const takeAmt = Math.min(left, heldGrantSize);
        batches.push({
          granted: heldGrantSize,
          remaining: takeAmt,
          grantedAtMs: at,
          expiresAtMs: at + KEEP_MS,
          exact: true,
        });
        left -= takeAmt;
      }
    } else {
      batches.push({
        granted: held,
        remaining: held,
        grantedAtMs: before?.[0] ?? startMs,
        expiresAtMs: (before?.[0] ?? startMs) + KEEP_MS,
        exact: false,
      });
    }
  }
  batches.sort((a, b) => a.expiresAtMs - b.expiresAtMs);

  const takeFromBatches = (amount: number) => {
    let left = amount;
    for (let i = 0; i < batches.length && left > 0.0001; i++) {
      const b = batches[i]!;
      const t = Math.min(b.remaining, left);
      b.remaining -= t;
      left -= t;
    }
    for (let i = batches.length - 1; i >= 0; i--) {
      if (batches[i]!.remaining <= 0.01) batches.splice(i, 1);
    }
  };

  const events: Array<{ at: number; kind: 0 | 1; amount: number }> = [
    ...refills.map((r) => ({ at: r.at, kind: 0 as const, amount: r.amount })),
    ...spends.map((s) => ({ at: s.to, kind: 1 as const, amount: s.amount })),
  ].sort((a, b) => (a.at !== b.at ? a.at - b.at : a.kind - b.kind));

  for (const ev of events) {
    for (let i = batches.length - 1; i >= 0; i--) {
      if (batches[i]!.expiresAtMs <= ev.at) batches.splice(i, 1);
    }
    if (ev.kind === 0) {
      batches.push({
        granted: ev.amount,
        remaining: ev.amount,
        grantedAtMs: ev.at,
        expiresAtMs: ev.at + KEEP_MS,
        exact: true,
      });
    } else {
      takeFromBatches(ev.amount);
    }
  }
  for (let i = batches.length - 1; i >= 0; i--) {
    if (batches[i]!.expiresAtMs <= nowMs) batches.splice(i, 1);
  }
  const tracked = batches.reduce((s, b) => s + b.remaining, 0);
  if (balance > tracked + 0.05) {
    batches.push({
      granted: balance - tracked,
      remaining: balance - tracked,
      grantedAtMs: nowMs,
      expiresAtMs: nowMs + KEEP_MS,
      exact: false,
    });
  } else if (tracked > balance + 0.05) {
    takeFromBatches(tracked - balance);
  }
  batches.sort((a, b) => a.expiresAtMs - b.expiresAtMs);

  // Reference even pace (CU/day): high enough to clear every held grant on its
  // original schedule and keep up with ongoing monthly grants without a cliff.
  const CYCLE_DAYS = 365.25 / 12;
  const earliestStartMs =
    batches.length > 0 ? Math.min(...batches.map((b) => b.grantedAtMs)) : nowMs;
  let cumulativeGranted = 0;
  let backlogPerDay = 0;
  for (const b of batches) {
    cumulativeGranted += b.granted;
    const spanDays = Math.max(1, (b.expiresAtMs - earliestStartMs) / DAY_MS);
    backlogPerDay = Math.max(backlogPerDay, cumulativeGranted / spanDays);
  }
  const ongoingPerDay = nextGrant ? nextGrant.amount / CYCLE_DAYS : 0;
  const evenPacePerDay = Math.max(backlogPerDay, ongoingPerDay);
  const paceText =
    evenPacePerDay >= 0.05 ? `${formatComputeUnits(evenPacePerDay)} CU/d even pace` : undefined;

  const oldestBatch = batches.find((b) => b.remaining > 0);
  const leaving = oldestBatch
    ? {
        batch: oldestBatch,
        atMs: oldestBatch.expiresAtMs,
        pace: Math.max(
          0,
          Math.min(
            1,
            (evenPacePerDay * Math.max(0, (oldestBatch.expiresAtMs - nowMs) / DAY_MS)) /
              Math.max(0.0001, oldestBatch.granted),
          ),
        ),
      }
    : null;

  // 4-month chart span in local time zone
  const nowLocal = z.localParts(nowMs);
  const fromMs = z.startOfLocalDay(nowLocal.y, nowLocal.m, 1);
  const toMs = z.startOfLocalDay(nowLocal.y, nowLocal.m + 4, 1);
  const months: UsageBankMonth[] = [];
  for (let i = 0; i < 4; i++) {
    const start = z.startOfLocalDay(nowLocal.y, nowLocal.m + i, 1);
    const end = z.startOfLocalDay(nowLocal.y, nowLocal.m + i + 1, 1);
    months.push({ startMs: start, endMs: end, label: z.monthLabel(start), current: i === 0 });
  }

  const ahead: Array<{ atMs: number; amount: number }> = [];
  for (const b of batches) {
    if (b.expiresAtMs > nowMs && b.expiresAtMs <= toMs) {
      ahead.push({ atMs: b.expiresAtMs, amount: -b.remaining });
    }
  }
  if (nextGrant && billingDay !== undefined) {
    let at = nextGrant.atMs;
    while (at <= toMs) {
      ahead.push({ atMs: at, amount: nextGrant.amount });
      if (at + KEEP_MS <= toMs) {
        ahead.push({ atMs: at + KEEP_MS, amount: -nextGrant.amount });
      }
      at = nextBillingDate(billingDay, at + DAY_MS);
    }
  }
  ahead.sort((a, b) => (a.atMs !== b.atMs ? a.atMs - b.atMs : a.amount - b.amount));

  const rawHistory: UsageBankPoint[] = [
    ...readings
      .filter((r) => r.at >= nowMs - KEEP_MS)
      .map((r) => ({ atMs: r.at, balance: r.balance })),
    { atMs: nowMs, balance },
  ];
  const history: UsageBankPoint[] = [];
  const beforeFrom = rawHistory.findLast((p) => p.atMs < fromMs);
  if (beforeFrom) history.push({ atMs: fromMs, balance: beforeFrom.balance });
  for (const p of rawHistory) {
    if (p.atMs >= fromMs) history.push(p);
  }

  const future: UsageBankPoint[] = [{ atMs: nowMs, balance }];
  const steps: UsageBankStep[] = [];
  let level = balance;
  for (let i = 0; i < ahead.length; i++) {
    const c = ahead[i]!;
    const grantAfter =
      c.amount < 0
        ? ahead.slice(i + 1).find((o) => o.amount > 0 && o.atMs - c.atMs <= COLAB_JOIN_MS)
        : undefined;
    const at = grantAfter?.atMs ?? c.atMs;
    const nextLevel = Math.max(0, level + c.amount);
    const lastStep = steps[steps.length - 1];
    const joined =
      c.amount > 0 && lastStep !== undefined && lastStep.atMs === at && lastStep.to < lastStep.from;
    const diff = nextLevel - level;
    steps.push({
      atMs: at,
      from: level,
      to: nextLevel,
      joined,
      label: `${diff < 0 ? "\u2212" : "+"}${formatComputeUnits(Math.abs(diff))}`,
    });
    future.push({ atMs: at, balance: level });
    future.push({ atMs: at, balance: nextLevel });
    level = nextLevel;
  }
  future.push({ atMs: toMs, balance: level });
  const maxY = niceMaxY(
    [...history, ...future].reduce((max, p) => (p.balance > max ? p.balance : max), 0),
  );

  // Learned rates per GPU
  const seenRates = new Map<string, number[]>();
  for (const r of readings) {
    const kinds = Object.entries(r.hardware).filter(([, count]) => count > 0);
    if (kinds.length !== 1 || r.burnPerHour <= 0) continue;
    const [label, count] = kinds[0]!;
    if (label.includes("High-RAM")) continue;
    let list = seenRates.get(label);
    if (!list) {
      list = [];
      seenRates.set(label, list);
    }
    list.push(r.burnPerHour / count);
  }
  const learnedRates = new Map<string, number>();
  for (const [label, vals] of seenRates) {
    const m = median(vals);
    if (m !== null) learnedRates.set(label, m);
  }
  const rateOf = (label: string): number =>
    learnedRates.get(label) ?? COLAB_GPUS.find(([name]) => name === label)?.[2] ?? 0.2;

  const gpuItems = COLAB_GPUS.map(([name, memoryGb, guess]) => {
    const perHour = learnedRates.get(name) ?? guess;
    const hours = balance / perHour;
    return { name, memoryGb, perHour, hours };
  });
  const mostHours = Math.max(0.001, ...gpuItems.map((g) => g.hours));
  const gpus: UsageBankGpu[] = gpuItems.map((g) => ({
    name: g.name,
    memoryLabel: `${g.memoryGb} GB`,
    rateText: `${formatRate(g.perHour)} CU/h`,
    hours: g.hours,
    hoursText: formatHours(g.hours),
    share: Math.max(0, Math.min(1, g.hours / mostHours)),
  }));

  // Running now
  const activeVms = usage.activeVms ?? 0;
  const burnPerHour = usage.burnPerHour ?? 0;
  const running =
    activeVms > 0 && burnPerHour > 0
      ? {
          label: Object.entries(usage.hardware)
            .filter(([, count]) => count > 0)
            .sort(([a], [b]) => colabStrength(a) - colabStrength(b))
            .map(([hw, count]) => (count > 1 ? `${count} × ${hw}` : hw))
            .join(", "),
          rateText: `${formatRate(burnPerHour)} CU/h`,
          leftText: `${formatHours(balance / burnPerHour)} left`,
        }
      : null;

  // Daily spending breakdown
  const todayKey = z.dayKeyOf(nowMs);
  const firstKey = z.dayKeyOf(readings[0]?.at ?? nowMs);
  const todayEpochDay = Math.floor(Date.UTC(todayKey.y, todayKey.m, todayKey.d) / DAY_MS);
  const firstEpochDay = Math.floor(Date.UTC(firstKey.y, firstKey.m, firstKey.d) / DAY_MS);
  const daysCount = Math.max(30, Math.min(90, todayEpochDay - firstEpochDay + 1));

  const daySpendMap = new Map<string, Map<string, number>>();
  for (const s of spends) {
    const weights = new Map<string, number>();
    for (const [label, count] of Object.entries(s.hardware)) {
      if (count <= 0) continue;
      const name = label.replace(/ High-RAM$/, "").trim();
      const rateKey = name === "CPU" ? label : name;
      weights.set(name, (weights.get(name) ?? 0) + count * rateOf(rateKey));
    }
    if (weights.size === 0) weights.set("Other", 1);
    const whole = [...weights.values()].reduce((acc, w) => acc + w, 0);

    let d = z.dayKeyOf(s.from);
    const last = z.dayKeyOf(s.to);
    let guard = 0;
    while (d.key <= last.key && guard < 120) {
      const dStart = z.startOfLocalDay(d.y, d.m, d.d);
      const nextD = z.addDays(d.y, d.m, d.d, 1);
      const dEnd = z.startOfLocalDay(nextD.y, nextD.m, nextD.d);
      const overlap = Math.min(s.to, dEnd) - Math.max(s.from, dStart);
      const share = s.to > s.from ? overlap / (s.to - s.from) : 1;
      if (share > 0) {
        let map = daySpendMap.get(d.key);
        if (!map) {
          map = new Map();
          daySpendMap.set(d.key, map);
        }
        for (const [name, w] of weights) {
          map.set(name, (map.get(name) ?? 0) + (s.amount * share * w) / whole);
        }
      }
      d = nextD;
      guard++;
    }
  }

  const toMachineList = (
    entries: ReadonlyArray<readonly [string, number]>,
  ): UsageBankMachineSpend[] => {
    const filtered = entries.filter(([, amt]) => amt >= 0.05).sort((a, b) => b[1] - a[1]);
    const top = filtered[0]?.[1] ?? 1;
    return filtered.map(([name, amount]) => ({
      name,
      amount,
      amountText: `${formatComputeUnits(amount)} CU`,
      share: Math.max(0, Math.min(1, amount / top)),
    }));
  };

  const days: UsageBankDaySpend[] = [];
  const totalByMachine = new Map<string, number>();
  let totalSpent = 0;
  for (let back = daysCount - 1; back >= 0; back--) {
    const dk = z.addDays(todayKey.y, todayKey.m, todayKey.d, -back);
    const dStart = z.startOfLocalDay(dk.y, dk.m, dk.d);
    const raw = [...(daySpendMap.get(dk.key)?.entries() ?? [])];
    const spent = raw.reduce((acc, [, v]) => acc + v, 0);
    totalSpent += spent;
    for (const [name, v] of raw) {
      totalByMachine.set(name, (totalByMachine.get(name) ?? 0) + v);
    }
    days.push({
      startMs: dStart,
      spent,
      spentText: `${formatComputeUnits(spent)} CU`,
      machines: toMachineList(raw),
    });
  }

  // Overview bar cells: held grants only, oldest first, proportional widths.
  const cells: UsagePaceBarCell[] =
    batches.length > 0
      ? batches.map((b) => ({
          weight: b.granted,
          left: Math.max(0, Math.min(1, b.remaining / b.granted)),
          ...(leaving && leaving.batch === b ? { pace: leaving.pace } : {}),
        }))
      : [{ weight: nextGrant?.amount ?? 1, left: 0 }];

  const burning = running && burnPerHour >= 0.5 ? burnPerHour : null;
  const colabColors = usageProviderColors("colab");
  const a11y =
    [
      `Google Colab: ${formatComputeUnits(balance)} CU`,
      burning !== null ? `spending ${formatComputeUnits(burning)} an hour` : null,
      leaving
        ? `${formatComputeUnits(leaving.batch.remaining)} expire in ${formatResetCountdown(leaving.atMs, nowMs)}`
        : null,
      nextGrant
        ? `${formatComputeUnits(nextGrant.amount)} more in ${formatResetCountdown(nextGrant.atMs, nowMs)}`
        : null,
    ]
      .filter(Boolean)
      .join(", ") + ". Show details";

  const bar: UsagePaceBar = {
    remaining: 0,
    pace: null,
    standing: null,
    note: burning !== null ? `\u2212${formatComputeUnits(burning)}/h` : null,
    noteTone: "muted",
    resetsAtMs: leaving?.atMs ?? nextGrant?.atMs ?? null,
    cells,
    accessibilityLabel: a11y,
  };

  const detail: UsageBankDetail = {
    kind: "bank",
    balance,
    balanceText: formatComputeUnits(balance),
    unit: "CU",
    ...(paceText ? { paceText } : {}),
    chart: {
      fromMs,
      toMs,
      nowMs,
      maxY,
      maxYText: formatComputeUnits(maxY),
      halfYText: formatComputeUnits(maxY / 2),
      history,
      future,
      steps,
      months,
    },
    running,
    gpus,
    spend: {
      daysCount,
      totalText: `${formatComputeUnits(totalSpent)} CU`,
      days,
      totals: toMachineList([...totalByMachine.entries()]),
    },
  };

  return {
    id: "colab",
    icon: "colab",
    displayName: "Colab",
    colorLight: colabColors.light,
    colorDark: colabColors.dark,
    lighter: colabColors.lighter,
    message: null,
    lead: bar,
    leadBanked: null,
    inlineSessions: [],
    staleNotes: [],
    accessibilityLabel: a11y,
    detail,
  };
}

const GOOGLE_CLOUD_RED = "#EA4335";
const GOOGLE_CLOUD_STALE_MS = 12 * HOUR_MS;
const ELEVEN_LABS_STALE_MS = HOUR_MS;

/** The newest reading of an account several servers may read. */
export function latestReading<
  T extends { readonly available: boolean; readonly checkedAt?: string | undefined },
>(snapshots: ReadonlyArray<T | null | undefined>): T | null {
  let best: T | null = null;
  let bestAt = Number.NEGATIVE_INFINITY;
  for (const snapshot of snapshots) {
    if (!snapshot?.available) continue;
    const at = parseIso(snapshot.checkedAt) ?? 0;
    if (!best || at > bestAt) {
      best = snapshot;
      bestAt = at;
    }
  }
  return best;
}

/** The newest reading of the billing account, with the calls of the host that gathers them. */
export function latestGoogleCloudReading(
  snapshots: ReadonlyArray<GoogleCloudCreditsSnapshot | null | undefined>,
): GoogleCloudCreditsSnapshot | null {
  const reading = latestReading(snapshots);
  const calls = reading?.calls ?? snapshots.find((snapshot) => snapshot?.calls)?.calls;
  return reading && calls ? { ...reading, calls } : reading;
}

/** The bar of an amount to spend over a stretch of time, paced evenly to its end. */
function stretchBar(stretch: {
  /** What the bar says to a screen reader, before its pace. */
  readonly label: string;
  readonly left: number;
  readonly total: number;
  /** Unknown, it leaves the bar without a pace. */
  readonly startsAtMs: number | null;
  readonly endsAtMs: number | null;
  readonly nowMs: number;
}): { readonly bar: UsagePaceBar; readonly standing: PaceStanding | null } {
  const { left, total, startsAtMs, endsAtMs, nowMs } = stretch;
  const share = (part: number, whole: number) =>
    whole > 0 ? Math.max(0, Math.min(1, part / whole)) : 0;
  const remaining = share(left, total);
  const windowMs =
    startsAtMs !== null && endsAtMs !== null ? Math.max(1, endsAtMs - startsAtMs) : null;
  const pace = windowMs !== null && endsAtMs !== null ? share(endsAtMs - nowMs, windowMs) : null;
  const standing = paceStandingOf({
    id: "stretch",
    kind: "monthly",
    label: stretch.label,
    usedPercent: 100 - remaining * 100,
    remainingPercent: Math.round(remaining * 100),
    resetsAtMs: endsAtMs,
    paceRemainingPercent: pace !== null ? Math.round(pace * 100) : null,
    windowMs,
  });
  return {
    standing,
    bar: {
      remaining,
      pace,
      standing: standing && !standing.out ? standing.pace : null,
      note: standing ? paceStretchNote(standing) : null,
      noteTone: standing?.pace === "ahead" ? "spent" : "base",
      resetsAtMs: endsAtMs,
      accessibilityLabel: [stretch.label, standing ? paceStandingText(standing) : null]
        .filter(Boolean)
        .join(", "),
    },
  };
}

const CALL_PURPOSES: Record<string, string> = {
  transcribe: "Dictation",
  dictation: "Dictation",
  speech: "Reading aloud",
  read_aloud: "Reading aloud",
  speech_resume: "Reading aloud, resumed",
  speech_reader: "Script to read aloud",
  speech_script: "Script to read aloud",
  turn: "Chat",
  t3_watch: "Watching T3",
  nightly: "Nightly run",
};

/** `gemini-3.8-flash-tts` as "Gemini 3.8 Flash TTS"; `some_purpose` as "Some purpose". */
function googleModelName(model: string): string {
  if (!model.startsWith("gemini-")) return model;
  return model
    .split("-")
    .map((word) => (word === "tts" ? "TTS" : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}
function callPurpose(purpose: string): string {
  const words = purpose.replaceAll("_", " ").trim();
  return (
    CALL_PURPOSES[purpose] ?? (words ? words.charAt(0).toUpperCase() + words.slice(1) : "Call")
  );
}

const TOKEN_KINDS = ["input", "output", "cached"] as const;
type TokenPrices = Partial<Record<(typeof TOKEN_KINDS)[number], number>>;

/** What a token of each kind was billed across `charges`. */
function billedPrices(charges: ReadonlyArray<GoogleCloudCharge>): TokenPrices {
  const prices: TokenPrices = {};
  for (const kind of TOKEN_KINDS) {
    let count = 0;
    let cost = 0;
    for (const { tokens } of charges) {
      count += tokens[kind]?.count ?? 0;
      cost += tokens[kind]?.cost ?? 0;
    }
    if (count > 0) prices[kind] = cost / count;
  }
  return prices;
}

/** A day's bill can come this long after the day began. */
const BILL_LAG_MS = 3 * DAY_MS;

/**
 * Each day's charges with the calls behind them. Google bills a day, app and model, never a call,
 * so a call's cost is its tokens at the prices that charge itself shows, and the part of a charge
 * past its calls is said to be unrecorded. Recent calls with no charge yet stand on their own.
 */
function buildChargeDays(
  snapshot: GoogleCloudCreditsSnapshot,
  nowMs: number,
  moneyFmt: Intl.NumberFormat,
  locale: string | undefined,
): UsageChargeDay[] {
  const charges = snapshot.charges ?? [];
  if (charges.length === 0) return [];
  // Google's days are Pacific ones.
  const billingDay = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const dayFmt = new Intl.DateTimeFormat(locale || undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  const money = (value: number) =>
    value > 0 && value < 0.005 ? `< ${moneyFmt.format(0.01)}` : moneyFmt.format(value);
  const about = (value: number) =>
    value > 0 && value < 0.005 ? money(value) : `~ ${money(value)}`;
  const keyOf = (day: string, app: string, model: string) => `${day}/${app}/${model}`;

  const chargeOf = new Map(charges.map((c) => [keyOf(c.day, c.app, c.model), c]));
  const callsOf = new Map<string, { day: string; calls: GoogleCloudCall[] }>();
  for (const call of snapshot.calls ?? []) {
    const day = billingDay.format(Date.parse(call.at));
    const key = keyOf(day, call.app, call.model);
    if (!chargeOf.has(key) && nowMs - Date.parse(day) > BILL_LAG_MS) continue;
    const group = callsOf.get(key) ?? { day, calls: [] };
    group.calls.push(call);
    callsOf.set(key, group);
  }

  const monthPrices = new Map<string, TokenPrices>();
  const pricesOf = (model: string) => {
    const known = monthPrices.get(model);
    if (known) return known;
    const prices = billedPrices(charges.filter((c) => c.model === model));
    monthPrices.set(model, prices);
    return prices;
  };

  const days = new Map<string, Array<{ cost: number; net: number; charge: UsageCharge }>>();
  for (const key of new Set([...chargeOf.keys(), ...callsOf.keys()])) {
    const billed = chargeOf.get(key);
    const calls = callsOf.get(key)?.calls ?? [];
    const { app, model } = billed ?? calls[0]!;
    const day = billed?.day ?? callsOf.get(key)!.day;
    const prices = { ...pricesOf(model), ...(billed ? billedPrices([billed]) : {}) };
    const costs = calls.map(({ tokens }) => {
      let cost = 0;
      for (const kind of TOKEN_KINDS) {
        if (tokens[kind] === 0) continue;
        const price = prices[kind];
        if (price === undefined) return null;
        cost += tokens[kind] * price;
      }
      return cost;
    });
    const reckoned = costs.reduce<number>((sum, cost) => sum + (cost ?? 0), 0);
    const cost = billed?.cost ?? reckoned;
    const net = cost - (billed?.covered ?? 0);
    // Cents nobody paid (a service's free tier) say nothing.
    if (calls.length === 0 && net < 0.005 && cost < 0.05) continue;
    const unrecorded = billed && !costs.includes(null) ? cost - reckoned : 0;
    const entries = days.get(day) ?? [];
    entries.push({
      cost,
      net,
      charge: {
        key,
        app,
        model: googleModelName(model),
        costText: billed ? money(cost) : costs.includes(null) ? "" : about(cost),
        pending: !billed,
        chargedText: cost - net >= 0.005 ? money(Math.max(0, net)) : null,
        callsText:
          calls.length === 0
            ? "calls not recorded"
            : calls.length === 1
              ? "1 call"
              : `${calls.length} calls`,
        calls: calls
          .map((call, i) => ({
            atMs: Date.parse(call.at),
            purpose: callPurpose(call.purpose),
            costText: costs[i] == null ? null : about(costs[i]),
          }))
          .sort((a, b) => b.atMs - a.atMs),
        unrecordedText: unrecorded >= 0.01 ? money(unrecorded) : null,
      },
    });
    days.set(day, entries);
  }
  return [...days]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([day, entries]) => {
      const cost = entries.reduce((sum, e) => sum + e.cost, 0);
      const net = Math.max(
        0,
        entries.reduce((sum, e) => sum + e.net, 0),
      );
      const total = entries.some((e) => e.charge.pending) ? about(cost) : money(cost);
      return {
        day,
        label: dayFmt.format(Date.parse(day)),
        totalText: cost - net >= 0.005 ? `${money(net)} charged of ${total}` : total,
        charges: entries.sort((a, b) => b.cost - a.cost).map((e) => e.charge),
      };
    });
}

/** Google Cloud's card: the credit in force or what was charged past it, and each day's charges. */
export function buildGoogleCloudRow(
  snapshot: GoogleCloudCreditsSnapshot | null,
  nowMs: number,
  timeZone: string | undefined,
  locale: string | undefined,
): UsagePageRow | null {
  if (!snapshot || !snapshot.available) return null;
  const z = makeZoneHelper(timeZone);
  const dayStart = (day: string): number => {
    const [year, month, date] = day.split("-").map(Number);
    return z.startOfLocalDay(year!, month! - 1, date!);
  };
  // Reais read as in Brazil (R$ 1,50) whatever the page's language: the user's call.
  const moneyFmt = new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: snapshot.currency ?? "BRL",
  });
  const money = (v: number) => moneyFmt.format(v);
  const dayFmt = new Intl.DateTimeFormat(locale || undefined, {
    month: "short",
    day: "numeric",
    timeZone: timeZone || undefined,
  });

  const credits = snapshot.credits
    .map((credit: GoogleCloudCredit) => ({
      credit,
      startsAt: dayStart(credit.start),
      endsAt: dayStart(credit.end) + DAY_MS,
    }))
    .sort((a, b) => b.startsAt - a.startsAt);

  const current = credits.find(
    (entry) =>
      entry.credit.status !== "expired" &&
      entry.credit.remaining > 0 &&
      entry.startsAt <= nowMs &&
      nowMs < entry.endsAt,
  );
  const latest = credits[0];
  let nextExpectedAt: number | null = null;
  if (!current && latest) {
    const p = z.localParts(latest.startsAt);
    const next = z.startOfLocalDay(p.y, p.m + 1, p.d);
    nextExpectedAt = next > nowMs ? next : null;
  }

  const colors = usageProviderColors("googleCloud");
  const month = snapshot.month;
  const cap = snapshot.cap;
  const checkedAtMs = parseIso(snapshot.checkedAt);
  const stale = checkedAtMs !== null && nowMs - checkedAtMs > GOOGLE_CLOUD_STALE_MS;

  let bar: UsagePaceBar;
  let headline: string;
  let headlineTone: UsageFactsDetail["headlineTone"] = "normal";
  const creditItems: UsageFactItem[] = [];

  if (current) {
    const { bar: creditBar, standing } = stretchBar({
      label: `Google Cloud: ${money(current.credit.remaining)} credit left, ends in ${formatResetCountdown(current.endsAt, nowMs)}`,
      left: current.credit.remaining,
      total: current.credit.original,
      startsAtMs: current.startsAt,
      endsAtMs: current.endsAt,
      nowMs,
    });
    bar = creditBar;
    headline = `${money(current.credit.remaining)} left`;
    creditItems.push(
      {
        label: "Left",
        value: `${money(current.credit.remaining)} of ${money(current.credit.original)}`,
      },
      { label: "Ends", value: dayFmt.format(current.endsAt - 1) },
    );
    if (standing) creditItems.push({ label: "Pace", value: paceStandingText(standing) });
  } else {
    const ended = credits.find((e) => e.endsAt <= nowMs || e.credit.status === "expired");
    const net = month?.net ?? 0;
    const amount = net >= 0.005 ? net : 0;
    const off = cap?.geminiOn === false;
    const hasCap = cap !== undefined && cap.amount > 0;
    const share = off ? 1 : hasCap ? Math.min(1, amount / cap.amount) : 0;
    let pace: number | null = null;
    let standing: PaceStanding | null = null;
    if (hasCap && ended && nextExpectedAt !== null && nextExpectedAt > ended.endsAt) {
      const gapSpan = nextExpectedAt - ended.endsAt;
      const elapsed = Math.max(0, Math.min(gapSpan, nowMs - ended.endsAt));
      pace = elapsed / gapSpan;
      standing = paceStandingOf({
        id: "charged",
        kind: "monthly",
        label: "Charged",
        usedPercent: share * 100,
        remainingPercent: Math.round((1 - share) * 100),
        resetsAtMs: nextExpectedAt,
        paceRemainingPercent: Math.round((1 - pace) * 100),
        windowMs: gapSpan,
      });
    }
    const chargedNote = off ? "Gemini off" : amount > 0 ? money(amount) : null;
    const summary = [
      "No credit in force",
      amount > 0 ? `${money(amount)} charged this month` : "nothing charged this month",
      cap ? (off ? "Gemini is off at the cap" : `Gemini stops at ${money(cap.amount)}`) : null,
      standing ? paceStandingText(standing) : null,
      nextExpectedAt !== null
        ? `next credit in about ${formatResetCountdown(nextExpectedAt, nowMs)}`
        : null,
    ]
      .filter(Boolean)
      .join(", ");
    bar = {
      remaining: share,
      pace,
      standing: null,
      note: chargedNote,
      noteTone: "danger",
      ...(cap && !off && share <= 0.6 ? { capNote: `${money(cap.amount)} cap` } : {}),
      resetsAtMs: nextExpectedAt,
      colorLight: GOOGLE_CLOUD_RED,
      colorDark: GOOGLE_CLOUD_RED,
      accessibilityLabel: `Google Cloud: ${summary}`,
    };
    if (amount > 0) {
      headline = `${money(amount)} charged`;
      headlineTone = "danger";
    } else {
      headline = "No credit";
      headlineTone = "muted";
    }
    if (ended) {
      creditItems.push({
        label: "Last ended",
        value: `${dayFmt.format(ended.endsAt - 1)}, ${money(ended.credit.remaining)} unused`,
        tone: "muted",
      });
    }
    if (nextExpectedAt !== null) {
      creditItems.push({
        label: "Next expected",
        value: `About ${dayFmt.format(nextExpectedAt)}`,
      });
    }
    if (standing) {
      creditItems.push({
        label: "Pace",
        value: paceStandingText(standing),
        ...(standing.pace === "ahead" || standing.out ? { tone: "danger" as const } : {}),
      });
    }
  }

  const groups: UsageFactGroup[] = [];
  if (creditItems.length > 0) groups.push({ title: "Credit", items: creditItems });
  if (month) {
    const monthItems: UsageFactItem[] = [
      { label: "Usage", value: money(month.usage) },
      { label: "Covered by credits", value: money(Math.max(0, month.usage - month.net)) },
      {
        label: "Charged",
        value: money(month.net),
        ...(month.net > 0.005 ? { tone: "danger" as const } : {}),
      },
    ];
    if (cap) {
      monthItems.push({
        label: "Gemini API",
        value: cap.geminiOn ? `Stops at ${money(cap.amount)}` : "Off: cap reached",
        tone: cap.geminiOn ? "muted" : "danger",
      });
    }
    groups.push({ title: "This month", items: monthItems });
  }

  const chargeDays = buildChargeDays(snapshot, nowMs, moneyFmt, locale);
  const detail: UsageFactsDetail = {
    kind: "facts",
    headline,
    headlineTone,
    bar,
    groups,
    ...(chargeDays.length > 0 ? { chargeDays } : {}),
    footnote:
      checkedAtMs !== null
        ? {
            text: "Read from the billing console",
            checkedAtMs,
            tone: stale ? "warning" : "muted",
          }
        : null,
  };

  return {
    id: "googleCloud",
    icon: "googleCloud",
    displayName: "Google Cloud",
    colorLight: colors.light,
    colorDark: colors.dark,
    lighter: colors.lighter,
    message: null,
    lead: bar,
    leadBanked: null,
    inlineSessions: [],
    staleNotes: [],
    accessibilityLabel: `${bar.accessibilityLabel}. Show details`,
    detail,
  };
}

/** The card for ElevenLabs' credits this cycle, or null when no server can read them. */
export function buildElevenLabsRow(
  snapshot: ElevenLabsCreditsSnapshot | null,
  nowMs: number,
  timeZone: string | undefined,
  locale: string | undefined,
): UsagePageRow | null {
  if (!snapshot?.available || snapshot.used === undefined || snapshot.limit === undefined) {
    return null;
  }
  const count = (v: number) => new Intl.NumberFormat(locale || undefined).format(Math.round(v));
  const left = Math.max(0, snapshot.limit - snapshot.used);
  const resetsAtMs = parseIso(snapshot.resetsAt);
  const { bar, standing } = stretchBar({
    label: [
      `ElevenLabs: ${count(left)} credits left`,
      resetsAtMs !== null ? `resets in ${formatResetCountdown(resetsAtMs, nowMs)}` : null,
    ]
      .filter(Boolean)
      .join(", "),
    left,
    total: snapshot.limit,
    startsAtMs: parseIso(snapshot.startsAt),
    endsAtMs: resetsAtMs,
    nowMs,
  });

  const credits: UsageFactItem[] = [
    { label: "Left", value: `${count(left)} of ${count(snapshot.limit)}` },
  ];
  if (resetsAtMs !== null) {
    const resetFmt = new Intl.DateTimeFormat(locale || undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: timeZone || undefined,
    });
    credits.push({ label: "Resets", value: resetFmt.format(resetsAtMs) });
  }
  if (standing) credits.push({ label: "Pace", value: paceStandingText(standing) });
  const groups: UsageFactGroup[] = [{ title: "Credits", items: credits }];
  if (snapshot.voices) {
    const { used, limit } = snapshot.voices;
    groups.push({
      title: "Voices",
      items: [{ label: "Slots used", value: `${count(used)} of ${count(limit)}` }],
    });
  }

  const colors = usageProviderColors("elevenLabs");
  const checkedAtMs = parseIso(snapshot.checkedAt);
  const stale = checkedAtMs !== null && nowMs - checkedAtMs > ELEVEN_LABS_STALE_MS;
  return {
    id: "elevenLabs",
    icon: "elevenLabs",
    displayName: "ElevenLabs",
    colorLight: colors.light,
    colorDark: colors.dark,
    lighter: colors.lighter,
    message: null,
    lead: bar,
    leadBanked: null,
    inlineSessions: [],
    staleNotes: stale ? [{ accountLabel: "ElevenLabs", checkedAtMs }] : [],
    accessibilityLabel: `${bar.accessibilityLabel}. Show details`,
    detail: {
      kind: "facts",
      headline: `${count(left)} left`,
      headlineTone: standing?.out ? "danger" : "normal",
      bar,
      groups,
      footnote:
        checkedAtMs !== null
          ? { text: "Read from ElevenLabs", checkedAtMs, tone: stale ? "warning" : "muted" }
          : null,
    },
  };
}

/** Strips a full `ServerProvider` down to the fields needed by `buildUsagePage`. */
export function toUsagePageProviderInput(p: ServerProvider): UsagePageProviderInput {
  return {
    instanceId: p.instanceId,
    driver: p.driver,
    displayName: p.displayName ?? usageProviderLabel(p.driver),
    enabled: p.enabled,
    installed: p.installed,
    ...(p.auth.email !== undefined ? { email: p.auth.email } : {}),
    ...(p.auth.label !== undefined ? { authLabel: p.auth.label } : {}),
    ...(p.auth.workspaceId !== undefined ? { workspaceId: p.auth.workspaceId } : {}),
    ...(p.usageLimits !== undefined ? { usageLimits: p.usageLimits } : {}),
  };
}

export function buildUsagePage(input: BuildUsagePageInput): UsagePageSnapshot {
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const rows = buildProviderRows(input, nowMs);

  const colabEntries = input.environments.flatMap((env) =>
    env.colabUsage ? [{ environmentId: env.envKey, snapshot: env.colabUsage }] : [],
  );
  const mergedColab = mergeColabUsageSnapshots(colabEntries);
  const colabRow = buildColabRow(mergedColab?.snapshot, nowMs, input.timeZone);
  if (colabRow) rows.push(colabRow);

  const gcpSnapshot = latestGoogleCloudReading(
    input.environments.map((env) => env.googleCloudCredits),
  );
  const gcpRow = buildGoogleCloudRow(gcpSnapshot, nowMs, input.timeZone, input.locale);
  if (gcpRow) rows.push(gcpRow);

  const elevenLabsRow = buildElevenLabsRow(
    latestReading(input.environments.map((env) => env.elevenLabsCredits)),
    nowMs,
    input.timeZone,
    input.locale,
  );
  if (elevenLabsRow) rows.push(elevenLabsRow);

  const reserveTicketsColumn = rows.some(
    (r) =>
      r.message === null &&
      (r.leadBanked !== null || r.inlineSessions.some((s) => s.banked !== null)),
  );

  return {
    version: 1,
    generatedAtMs: nowMs,
    reserveTicketsColumn,
    rows,
  };
}
