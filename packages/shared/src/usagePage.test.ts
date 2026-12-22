import {
  type ColabUsageSnapshot,
  type GoogleCloudCreditsSnapshot,
  ProviderDriverKind,
  type UsagePageExtraEnvironment,
  type UsagePageProviderInput,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { buildUsagePage } from "./usagePage.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(iso);
const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

function provider(
  overrides: Partial<UsagePageProviderInput> &
    Pick<UsagePageProviderInput, "instanceId" | "driver">,
): UsagePageProviderInput {
  return {
    displayName: overrides.driver,
    enabled: true,
    installed: true,
    ...overrides,
  };
}

describe("buildUsagePage", () => {
  it("deduplicates a local login and hub reports across servers by email and workspace", () => {
    const now = at("2026-12-01T12:00:00Z");
    const env1: UsagePageExtraEnvironment = {
      envKey: "laptop",
      providers: [
        provider({
          instanceId: "claude-local",
          driver: "claudeAgent",
          email: "me@example.com",
          usageLimits: {
            checkedAt: "2026-12-01T11:55:00Z",
            windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 50 }],
          },
        }),
      ],
      usageLimitSources: [
        {
          id: "hub",
          checkedAt: "2026-12-01T11:56:00Z",
          accounts: [
            {
              id: "acc-1",
              driver: ProviderDriverKind.make("claudeAgent"),
              email: "Me@Example.com",
              workspaceId: "ws-1",
              usageLimits: {
                checkedAt: "2026-12-01T11:56:00Z",
                windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 30 }],
              },
            },
          ],
        },
      ],
    };
    const env2: UsagePageExtraEnvironment = {
      envKey: "vps",
      providers: [],
      usageLimitSources: [
        {
          id: "hub",
          checkedAt: "2026-12-01T11:59:00Z",
          accounts: [
            {
              id: "acc-1",
              driver: ProviderDriverKind.make("claudeAgent"),
              email: "me@example.com",
              workspaceId: "ws-1",
              usageLimits: {
                checkedAt: "2026-12-01T11:59:00Z",
                windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 20 }],
              },
            },
          ],
        },
      ],
    };

    const page = buildUsagePage({ environments: [env1, env2], nowMs: now });
    expect(page.rows).toHaveLength(1);
    const row = page.rows[0]!;
    expect(row.icon).toBe("claudeAgent");
    expect(row.lead?.remaining).toBeCloseTo(0.8);
    expect(row.detail.kind).toBe("provider");
    if (row.detail.kind === "provider") {
      expect(row.detail.accounts).toHaveLength(1);
      expect(row.detail.accounts[0]!.envKey).toBe("vps");
      expect(row.detail.accounts[0]!.instanceId).toBe("claude-local");
    }
  });

  it("shows tight sessions under the lead without notes and sets banked column only when present", () => {
    const now = at("2026-12-01T12:00:00Z");
    const page = buildUsagePage({
      nowMs: now,
      environments: [
        {
          envKey: "vps",
          providers: [
            provider({
              instanceId: "claude",
              driver: "claudeAgent",
              usageLimits: {
                checkedAt: "2026-12-01T12:00:00Z",
                windows: [
                  {
                    id: "seven_day",
                    kind: "weekly",
                    label: "Weekly",
                    usedPercent: 20,
                    windowDurationMins: 7 * 24 * 60,
                    resetsAt: isoAt(now + 3.5 * DAY),
                  },
                  {
                    id: "five_hour",
                    kind: "session",
                    label: "5-hour",
                    usedPercent: 75,
                    windowDurationMins: 5 * 60,
                    resetsAt: isoAt(now + 2 * HOUR),
                  },
                ],
                resetCredits: {
                  availableCount: 1,
                  nextExpiresAt: "2026-12-04T12:00:00Z",
                  options: [
                    {
                      creditId: "c1",
                      label: "Session reset",
                      description: "",
                      availableCount: 1,
                      expiresAt: "2026-12-04T12:00:00Z",
                      refills: ["five_hour"],
                    },
                  ],
                },
              },
            }),
          ],
          usageLimitSources: [],
        },
      ],
    });

    expect(page.reserveTicketsColumn).toBe(true);
    const row = page.rows[0]!;
    expect(row.lead?.standing).toBe("under");
    expect(row.lead?.note).toBe("+30%");
    expect(row.lead?.noteTone).toBe("base");
    expect(row.inlineSessions).toHaveLength(1);
    expect(row.inlineSessions[0]!.bar.note).toBeNull();
    expect(row.inlineSessions[0]!.banked?.count).toBe(1);
  });

  it("paces a limit to its banked reset's expiry for a login set to, while that comes first", () => {
    const now = at("2026-12-22T15:47:00Z");
    const page = (paceToReset: boolean, expiresAt: string) =>
      buildUsagePage({
        nowMs: now,
        environments: [
          {
            envKey: "vps",
            providers: [],
            usageLimitSources: [
              {
                id: "hub",
                checkedAt: isoAt(now),
                accounts: [
                  {
                    id: "team.json",
                    driver: ProviderDriverKind.make("claudeAgent"),
                    email: "me@example.com",
                    ...(paceToReset ? { paceToReset } : {}),
                    usageLimits: {
                      checkedAt: isoAt(now),
                      windows: [
                        {
                          id: "seven_day",
                          kind: "weekly",
                          label: "Weekly",
                          usedPercent: 40,
                          windowDurationMins: 7 * 24 * 60,
                          resetsAt: "2026-12-26T15:47:00Z",
                        },
                      ],
                      resetCredits: {
                        availableCount: 1,
                        options: [
                          {
                            creditId: "full",
                            label: "Full reset",
                            description: "Refills your 5-hour and weekly limits.",
                            availableCount: 1,
                            expiresAt,
                            refills: ["seven_day", "five_hour"],
                          },
                        ],
                      },
                    },
                  },
                ],
              },
            ],
          },
        ],
      }).rows[0]!;
    const setting = (row: ReturnType<typeof page>) =>
      row.detail.kind === "provider" ? row.detail.accounts[0]!.paceToReset : null;

    // Three days into the week; the reset is lost in one more, so a quarter should be left, not 57%.
    const soon = "2026-12-23T15:47:00Z";
    const paced = page(true, soon);
    expect(paced.lead).toMatchObject({
      pace: 0.25,
      standing: "under",
      resetsAtMs: at(soon),
      countsToExpiry: true,
    });
    expect(setting(paced)).toBe(true);

    const usual = page(false, soon);
    expect(usual.lead).toMatchObject({ pace: 0.57, resetsAtMs: at("2026-12-26T15:47:00Z") });
    expect(usual.lead?.countsToExpiry).toBeUndefined();
    expect(setting(usual)).toBe(false);

    // One that outlasts the week leaves the weekly pace alone and offers no switch.
    const later = page(true, "2026-12-30T15:47:00Z");
    expect(later.lead?.pace).toBe(0.57);
    expect(setting(later)).toBeUndefined();
  });

  it("models Colab as a bank of held grants with a booked downgrade affecting only future grants", () => {
    const t0 = at("2026-10-01T12:00:00Z");
    const colab: ColabUsageSnapshot = {
      available: true,
      balance: 2000,
      burnPerHour: 10,
      activeVms: 1,
      hardware: { A100: 1 },
      checkedAt: isoAt(t0 + 32 * DAY),
      readings: [
        {
          at: isoAt(t0),
          balance: 1000,
          burnPerHour: 0,
          activeVms: 0,
          hardware: {},
        },
        {
          at: isoAt(t0 + DAY),
          balance: 2000,
          burnPerHour: 0,
          activeVms: 0,
          hardware: {},
        },
        {
          at: isoAt(t0 + 2 * DAY),
          balance: 1990,
          burnPerHour: 10,
          activeVms: 1,
          hardware: { A100: 1 },
        },
        {
          at: isoAt(t0 + 32 * DAY),
          balance: 2000,
          burnPerHour: 10,
          activeVms: 1,
          hardware: { A100: 1 },
        },
      ],
      config: { monthlyGrant: 200, billingDay: 2 },
    };

    const page = buildUsagePage({
      nowMs: t0 + 32 * DAY,
      timeZone: "UTC",
      environments: [
        {
          envKey: "laptop",
          providers: [],
          usageLimitSources: [],
          colabUsage: colab,
        },
      ],
    });

    expect(page.rows).toHaveLength(1);
    const row = page.rows[0]!;
    expect(row.id).toBe("colab");
    expect(row.lead?.cells?.length).toBeGreaterThanOrEqual(2);
    expect(row.lead?.note).toBe("\u221210/h");
    expect(row.detail.kind).toBe("bank");
    if (row.detail.kind === "bank") {
      expect(row.detail.balanceText).toBe("2,000");
      expect(row.detail.running?.label).toBe("A100");
      expect(row.detail.chart.months).toHaveLength(4);
      // Future grant step should use configured downgrade (200), not held grant size (1000).
      expect(row.detail.chart.steps.some((s) => s.label === "+200")).toBe(true);
      expect(row.detail.paceText).toContain("CU/d even pace");
    }
  });

  it("uses the higher of backlog schedule and ongoing monthly grant rate for Colab pace", () => {
    const start = at("2026-11-23T15:00:00Z");
    const now = at("2026-12-21T11:00:00Z");
    const baseReadings = [
      { at: isoAt(start), balance: 1258, burnPerHour: 0, activeVms: 0, hardware: {} },
      { at: isoAt(now), balance: 878, burnPerHour: 0, activeVms: 0, hardware: {} },
    ];

    // Pro downgrade: backlog (1258 / 90d = 14.0) beats ongoing (200 / 30.4d = 6.6).
    const proPage = buildUsagePage({
      nowMs: now,
      timeZone: "UTC",
      environments: [
        {
          envKey: "laptop",
          providers: [],
          usageLimitSources: [],
          colabUsage: {
            available: true,
            balance: 878,
            burnPerHour: 0,
            activeVms: 0,
            hardware: {},
            checkedAt: isoAt(now),
            readings: baseReadings,
            config: { monthlyGrant: 200, billingDay: 22 },
          },
        },
      ],
    });
    const proRow = proPage.rows[0]!;
    expect(proRow.lead?.cells?.[0]?.pace).toBeGreaterThan(0.65);
    expect(proRow.lead?.cells?.[0]?.pace).toBeLessThan(0.7);
    expect(proRow.lead?.resetsAtMs).toBe(at("2027-02-20T12:00:00Z"));
    expect(proRow.detail.kind === "bank" ? proRow.detail.paceText : undefined).toBe(
      "14 CU/d even pace",
    );

    // Ultra: ongoing (1000 / 30.4d = 32.9) beats backlog (14.0), so there is cushion and no red.
    const ultraPage = buildUsagePage({
      nowMs: now,
      timeZone: "UTC",
      environments: [
        {
          envKey: "laptop",
          providers: [],
          usageLimitSources: [],
          colabUsage: {
            available: true,
            balance: 878,
            burnPerHour: 0,
            activeVms: 0,
            hardware: {},
            checkedAt: isoAt(now),
            readings: baseReadings,
            config: { monthlyGrant: 1000, billingDay: 22 },
          },
        },
      ],
    });
    const ultraRow = ultraPage.rows[0]!;
    expect(ultraRow.lead?.cells?.[0]?.pace).toBe(1);
    expect(ultraRow.detail.kind === "bank" ? ultraRow.detail.paceText : undefined).toBe(
      "33 CU/d even pace",
    );

    // Ultra steady-state full bank with 15d left sweeps smoothly across the last month.
    const steadyNow = at("2027-01-05T12:00:00Z");
    const steadyPage = buildUsagePage({
      nowMs: steadyNow,
      timeZone: "UTC",
      environments: [
        {
          envKey: "laptop",
          providers: [],
          usageLimitSources: [],
          colabUsage: {
            available: true,
            balance: 2800,
            burnPerHour: 0,
            activeVms: 0,
            hardware: {},
            checkedAt: isoAt(steadyNow),
            readings: [
              {
                at: "2026-10-22T12:00:00Z",
                balance: 1000,
                burnPerHour: 0,
                activeVms: 0,
                hardware: {},
              },
              {
                at: "2026-11-22T12:00:00Z",
                balance: 2000,
                burnPerHour: 0,
                activeVms: 0,
                hardware: {},
              },
              {
                at: "2026-12-22T12:00:00Z",
                balance: 3000,
                burnPerHour: 0,
                activeVms: 0,
                hardware: {},
              },
              { at: isoAt(steadyNow), balance: 2800, burnPerHour: 0, activeVms: 0, hardware: {} },
            ],
            config: { monthlyGrant: 1000, billingDay: 22 },
          },
        },
      ],
    });
    const steadyCell = steadyPage.rows[0]!.lead?.cells?.[0];
    expect(steadyCell?.left).toBeCloseTo(0.8, 2);
    expect(steadyCell?.pace).toBeGreaterThan(0.45);
    expect(steadyCell?.pace).toBeLessThan(0.55);
  });

  it("takes a drop right after a Colab grant off that grant, not off the units already held", () => {
    // The user's change from AI Ultra to AI Pro: 1,000 arrived, then all but 200 was taken back.
    const now = at("2026-12-22T12:55:00Z");
    const reading = (time: string, balance: number, activeVms: number) => ({
      at: time,
      balance,
      burnPerHour: 0,
      activeVms,
      hardware: {},
    });
    const page = buildUsagePage({
      nowMs: now,
      timeZone: "UTC",
      environments: [
        {
          envKey: "vps",
          providers: [],
          usageLimitSources: [],
          colabUsage: {
            available: true,
            balance: 1077.56,
            burnPerHour: 0,
            activeVms: 1,
            hardware: {},
            checkedAt: isoAt(now),
            readings: [
              reading("2026-11-23T15:17:34Z", 1258.13, 0),
              reading("2026-12-22T11:24:30Z", 876.88, 1),
              reading("2026-12-22T12:14:54Z", 1876.88, 1),
              reading("2026-12-22T12:38:01Z", 1077.56, 1),
            ],
            config: { monthlyGrant: 200, billingDay: 22 },
          },
        },
      ],
    });
    const row = page.rows[0]!;
    const cells = row.lead?.cells ?? [];
    expect(cells).toHaveLength(2);
    expect(cells[0]!.weight).toBeCloseTo(1000, 2);
    expect(cells[0]!.left).toBeCloseTo(0.877, 2);
    expect(cells[1]!.weight).toBeCloseTo(200.68, 2);
    expect(cells[1]!.left).toBe(1);
    expect(row.lead?.resetsAtMs).toBe(at("2027-02-20T12:00:00Z"));
    if (row.detail.kind !== "bank") throw new Error("Colab's detail is a bank");
    expect(Math.max(...row.detail.chart.history.map((p) => p.balance))).toBeLessThan(1259);
  });

  it("renders Google Cloud active credit and charged-against-cap states as facts cards", () => {
    const active: GoogleCloudCreditsSnapshot = {
      available: true,
      checkedAt: "2026-12-07T12:00:00Z",
      currency: "BRL",
      credits: [
        {
          name: "Benefit",
          status: "active",
          original: 200,
          remaining: 150,
          start: "2026-12-01",
          end: "2026-12-20",
        },
      ],
      month: { usage: 50, net: 0 },
      cap: { amount: 26, geminiOn: true },
    };
    const p1 = buildUsagePage({
      nowMs: at("2026-12-07T12:00:00Z"),
      timeZone: "UTC",
      locale: "en-US",
      environments: [
        { envKey: "vps", providers: [], usageLimitSources: [], googleCloudCredits: active },
      ],
    });
    const r1 = p1.rows.find((r) => r.id === "googleCloud")!;
    expect(r1.lead?.remaining).toBeCloseTo(0.75);
    expect(r1.lead?.colorLight).toBeUndefined();
    expect(r1.detail.kind).toBe("facts");
    if (r1.detail.kind === "facts") {
      expect(r1.detail.groups.map((g) => g.title)).toEqual(["Credit", "This month"]);
    }

    const between: GoogleCloudCreditsSnapshot = {
      available: true,
      checkedAt: "2026-12-20T12:00:00Z",
      currency: "BRL",
      credits: [
        {
          name: "Benefit",
          status: "expired",
          original: 244.08,
          remaining: 44.54,
          start: "2026-11-25",
          end: "2026-12-18",
        },
      ],
      month: { usage: 270.62, net: 14.82 },
      cap: { amount: 26, geminiOn: true },
    };
    const p2 = buildUsagePage({
      nowMs: at("2026-12-20T12:00:00Z"),
      timeZone: "UTC",
      locale: "en-US",
      environments: [
        { envKey: "vps", providers: [], usageLimitSources: [], googleCloudCredits: between },
      ],
    });
    const r2 = p2.rows.find((r) => r.id === "googleCloud")!;
    expect(r2.lead?.colorLight).toBe("#EA4335");
    expect(r2.lead?.noteTone).toBe("danger");
    expect(r2.lead?.capNote).toContain("cap");
    if (r2.detail.kind === "facts") {
      expect(r2.detail.headlineTone).toBe("danger");
    }
  });
});
