import { describe, expect, it } from "@effect/vitest";
import type { ColabUsageReading, ColabUsageSnapshot } from "@t3tools/contracts/colabUsage";
import * as DateTime from "effect/DateTime";

import {
  analyzeColabUsage,
  computeColabPace,
  computeFifoBatches,
  computeHardwareSpend,
  detectColabEvents,
  mergeColabUsageSnapshots,
  resolveColabPlan,
} from "./colabUsage.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-01T18:00:00Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

function reading(
  offsetMs: number,
  balance: number,
  opts: {
    burnPerHour?: number;
    activeVms?: number;
    hardware?: Record<string, number>;
  } = {},
): ColabUsageReading {
  return {
    at: iso(NOW + offsetMs),
    balance,
    burnPerHour: opts.burnPerHour ?? 0,
    activeVms: opts.activeVms ?? 0,
    ...(opts.hardware ? { hardware: opts.hardware } : {}),
  };
}

describe("colabUsage analytics", () => {
  it("detects refills, idle expirations, and active compute spend intervals", () => {
    const readings: ColabUsageReading[] = [
      reading(-5 * DAY, 1200),
      reading(-4 * DAY, 1100, { burnPerHour: 8, activeVms: 1, hardware: { A100: 1 } }),
      reading(-3 * DAY, 1100),
      // Sudden drop while 0 VMs active over a 1h interval -> expiration
      reading(-3 * DAY + HOUR, 950),
      // Monthly refill jump
      reading(-2 * DAY, 1950),
      reading(-1 * DAY, 1900, { burnPerHour: 2, activeVms: 1, hardware: { L4: 1 } }),
    ];

    const { refills, expiries, spends } = detectColabEvents(readings);
    expect(refills).toHaveLength(1);
    expect(refills[0]!.amount).toBeCloseTo(1000, 2);
    expect(expiries).toHaveLength(1);
    expect(expiries[0]!.amount).toBeCloseTo(150, 2);
    expect(spends).toHaveLength(2);
    expect(spends[0]!.amount).toBeCloseTo(100, 2);
    expect(spends[1]!.amount).toBeCloseTo(50, 2);
  });

  it("reconstructs exact FIFO 90-day buckets from configured monthlyGrant and billingDay", () => {
    const plan = resolveColabPlan([], { monthlyGrant: 1000, billingDay: 15 }, NOW);
    expect(plan.source).toBe("configured");
    expect(plan.maxBank).toBe(3000);

    // Balance 1450 with 1000/mo -> 1000 from Nov 15 (newest) and 450 from Oct 15 (oldest remaining)
    const batches = computeFifoBatches(1450, [], [], plan, NOW);
    expect(batches).toHaveLength(2);
    expect(batches[0]!.remaining).toBeCloseTo(450, 2);
    expect(batches[1]!.remaining).toBeCloseTo(1000, 2);
    expect(batches[0]!.expiresAt!).toBeLessThan(batches[1]!.expiresAt!);
    expect(batches.every((b) => b.estimated)).toBe(true);
  });

  it("replays observed refills and spends FIFO and tags pre-tracking balance as earlier", () => {
    const readings: ColabUsageReading[] = [
      reading(-40 * DAY, 500),
      reading(-35 * DAY, 1500), // +1000 refill
      reading(-20 * DAY, 1100, { burnPerHour: 2, activeVms: 1, hardware: { L4: 1 } }), // -400 spend
      reading(-5 * DAY, 2100), // +1000 refill
      reading(0, 1800, { burnPerHour: 2, activeVms: 1, hardware: { L4: 1 } }), // -300 spend
    ];
    const { refills, spends } = detectColabEvents(readings);
    const plan = resolveColabPlan(refills, {}, NOW);
    expect(plan.source).toBe("detected");
    expect(plan.monthlyGrant).toBe(1000);

    const batches = computeFifoBatches(1800, refills, spends, plan, NOW);
    const total = batches.reduce((sum, b) => sum + b.remaining, 0);
    expect(total).toBeCloseTo(1800, 1);
    // Oldest observed refill (1000) lost 700 (400 + 300) -> 300 left; newest has 1000; earlier has 500
    expect(batches.map((b) => Math.round(b.remaining))).toEqual([500, 300, 1000]);
  });

  it("attributes spend across hardware shapes proportionally", () => {
    const readings: ColabUsageReading[] = [
      reading(-3 * DAY, 1000, { burnPerHour: 8, activeVms: 1, hardware: { A100: 1 } }),
      reading(-2 * DAY, 900, { burnPerHour: 0, activeVms: 0 }),
      reading(-1 * DAY, 850, { burnPerHour: 2, activeVms: 1, hardware: { L4: 1 } }),
    ];
    const { spends } = detectColabEvents(readings);
    const hw = computeHardwareSpend(spends, NOW - 7 * DAY, NOW);
    expect(hw[0]).toMatchObject({ label: "A100", units: 100 });
    expect(hw[1]).toMatchObject({ label: "L4", units: 50 });
  });

  it("projects unspent FIFO units expiring when burning slowly over 90 days", () => {
    // 2500 CU left with 1000/mo on the 15th:
    // Sep 15 batch has 500 CU expiring Dec 14 (13 days from Dec 1).
    // Burning only 5 CU/day -> 5 * 13 = 65 CU burned, ~435 CU expire unspent!
    const readings: ColabUsageReading[] = [
      reading(-7 * DAY, 2535, { burnPerHour: 0.2, activeVms: 1, hardware: { "CPU High-RAM": 1 } }),
      reading(0, 2500, { burnPerHour: 0, activeVms: 0 }),
    ];
    const snapshot: ColabUsageSnapshot = {
      available: true,
      checkedAt: iso(NOW),
      balance: 2500,
      burnPerHour: 0,
      activeVms: 0,
      hardware: {},
      readings,
      config: { monthlyGrant: 1000, billingDay: 15 },
    };

    const analysis = analyzeColabUsage(snapshot, NOW, 30);
    expect(analysis.projectedExpiries.length).toBeGreaterThan(0);
    expect(analysis.projectedExpiries[0]!.amount).toBeGreaterThan(400);
    expect(analysis.verdict.kind).toBe("expiring");
  });

  it("paces this billing month's spend against an even spend of the grant", () => {
    // Billing dates are noon UTC, so Nov 15 to Dec 15 is 30 days and 16.25 of them have passed.
    const plan = resolveColabPlan([], { monthlyGrant: 300, billingDay: 15 }, NOW);
    const tracked = { balance: 500, plan, trackedSince: NOW - 60 * DAY, now: NOW };

    const ahead = computeColabPace({
      ...tracked,
      spends: [{ from: NOW - 10 * DAY, to: NOW - 9 * DAY, amount: 240, hardware: {} }],
    });
    expect(ahead).toEqual({ pace: "ahead", by: 26, byMs: 669_600_000, evenBalance: 577.5 });

    // Spend from before the billing date belongs to last month.
    const under = computeColabPace({
      ...tracked,
      spends: [{ from: NOW - 30 * DAY, to: NOW - 29 * DAY, amount: 240, hardware: {} }],
    });
    expect(under).toEqual({ pace: "under", by: 54, byMs: 1_404_000_000, evenBalance: 337.5 });

    expect(computeColabPace({ ...tracked, spends: [], trackedSince: NOW - 12 * HOUR })).toBeNull();
    expect(
      computeColabPace({ ...tracked, spends: [], plan: resolveColabPlan([], {}, NOW) }),
    ).toBeNull();
  });

  it("projects running out when burn exceeds balance and refills", () => {
    const readings: ColabUsageReading[] = [
      reading(-5 * DAY, 600, { burnPerHour: 8, activeVms: 1, hardware: { A100: 1 } }),
      reading(0, 100, { burnPerHour: 8, activeVms: 1, hardware: { A100: 1 } }),
    ];
    const snapshot: ColabUsageSnapshot = {
      available: true,
      checkedAt: iso(NOW),
      balance: 100,
      burnPerHour: 8,
      activeVms: 1,
      hardware: { A100: 1 },
      readings,
      config: {},
    };
    const analysis = analyzeColabUsage(snapshot, NOW, 30);
    expect(analysis.runsOutAt).not.toBeNull();
    expect(analysis.verdict.kind).toBe("tight");
  });

  it("merges snapshots across environments preferring freshest checkedAt and unioning readings", () => {
    const vps: ColabUsageSnapshot = {
      available: true,
      checkedAt: iso(NOW - HOUR),
      balance: 1015,
      burnPerHour: 0,
      activeVms: 0,
      hardware: {},
      readings: [reading(-2 * DAY, 1050), reading(-HOUR, 1015)],
      config: { monthlyGrant: 1000 },
    };
    const laptop: ColabUsageSnapshot = {
      available: true,
      checkedAt: iso(NOW),
      balance: 1011,
      burnPerHour: 0,
      activeVms: 0,
      hardware: {},
      readings: [reading(-DAY, 1030), reading(0, 1011)],
      config: { billingDay: 15 },
    };
    const merged = mergeColabUsageSnapshots([
      { environmentId: "vps", snapshot: vps },
      { environmentId: "laptop", snapshot: laptop },
    ]);
    expect(merged?.environmentId).toBe("laptop");
    expect(merged?.snapshot.readings).toHaveLength(4);
    expect(merged?.snapshot.config).toEqual({ monthlyGrant: 1000, billingDay: 15 });
  });
});
