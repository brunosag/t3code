import type { ColabUsageSnapshot } from "@t3tools/contracts/colabUsage";
import type { ElevenLabsCreditsSnapshot } from "@t3tools/contracts/elevenLabsCredits";
import type { GoogleCloudCreditsSnapshot } from "@t3tools/contracts/googleCloudCredits";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ResetPlans } from "@t3tools/contracts/providerUsageLimits";
import type {
  UsagePageExtraEnvironment,
  UsagePageProviderInput,
} from "@t3tools/contracts/usagePage";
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

  it("aims a limit's pace at a reset expected ahead of schedule, and offers the moments to pick", () => {
    const now = at("2026-12-22T12:00:00Z");
    const page = (used: number, plans: ResetPlans, resetsIn = 7 * DAY, expiresIn = 7 * DAY) =>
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
                    resetPlans: plans,
                    usageLimits: {
                      checkedAt: isoAt(now),
                      windows: [
                        {
                          id: "seven_day",
                          kind: "weekly",
                          label: "Weekly",
                          usedPercent: used,
                          windowDurationMins: 7 * 24 * 60,
                          resetsAt: isoAt(now + resetsIn),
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
                            expiresAt: isoAt(now + expiresIn),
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
    const offer = (row: ReturnType<typeof page>) =>
      row.detail.kind === "provider" ? row.detail.accounts[0]!.resets[0] : undefined;
    const plan = (
      at: number,
      plannedAt: number,
      remainingPercent: number,
      creditId?: string,
    ): ResetPlans => ({
      seven_day: {
        kind: "custom",
        at: isoAt(at),
        plannedAt: isoAt(plannedAt),
        remainingPercent,
        ...(creditId ? { creditId } : {}),
      },
    });

    // A week that just reset, with a reset banked for all of it: each half gets a week's worth.
    const fresh = offer(page(0, {}));
    expect(fresh?.selected).toBeNull();
    expect(fresh?.choices.map(({ kind, atMs }) => [kind, (atMs - now) / DAY])).toEqual([
      ["soon", 0],
      ["even", 3.5],
      ["expiry", 7],
    ]);
    expect(fresh?.choices[1]?.note).toBe("29% a day until then, 29% a day after");
    // Losing it sooner than an even split leaves no even split to offer.
    expect(offer(page(0, {}, 7 * DAY, 2 * DAY))?.choices.map(({ kind }) => kind)).toEqual([
      "soon",
      "expiry",
    ]);

    // Planned a day ago for a day from now, with 80% left then: half of that should be left.
    const halfway = page(40, plan(now + DAY, now - DAY, 80, "full"), 4 * DAY);
    expect(halfway.lead).toMatchObject({
      pace: 0.4,
      note: "+20%",
      resetsAtMs: now + DAY,
      countsToPlannedUse: true,
    });
    // Once due, everything left is there to spend.
    expect(page(40, plan(now - HOUR, now - DAY, 80, "full"), 4 * DAY).lead).toMatchObject({
      pace: 0,
      note: "+60%",
    });
    // As soon as possible is due at once, even if a clock runs a little apart from the server's.
    for (const plannedAt of [now + 2 * 60_000, now - 2 * 60_000]) {
      expect(page(40, plan(now, plannedAt, 60, "full"), 4 * DAY).lead?.pace).toBe(0);
    }
    // A plan from before the week started, or past its reset, leaves this week's pace alone.
    for (const other of [
      plan(now - 5 * DAY, now - 6 * DAY, 80),
      plan(now + 5 * DAY, now - DAY, 80),
    ]) {
      const { lead } = page(40, other, 4 * DAY);
      expect(lead).toMatchObject({ pace: 0.57, resetsAtMs: now + 4 * DAY });
      expect(lead?.countsToPlannedUse).toBeUndefined();
    }

    // A reset the provider is expected to give, seven hours away: the same pace, its own countdown.
    const soon = page(1, plan(now + 7 * HOUR, now, 99), 6 * DAY);
    expect(soon.lead).toMatchObject({ pace: 0.99, resetsAtMs: now + 7 * HOUR });
    expect(soon.lead?.countsToPlannedUse).toBeUndefined();
    expect(offer(soon)?.selected?.note).toBe("99% to spend by then");
    // It lapses hours late, with a banked reset since used, or once a week in use starts over early.
    for (const [lapsed, resetsIn] of [
      [plan(now - 7 * HOUR, now - DAY, 99), 6 * DAY],
      [plan(now + HOUR, now - DAY, 99, "used"), 6 * DAY],
      [plan(now + HOUR, now - DAY, 60), 7 * DAY - HOUR],
    ] as const) {
      expect(page(1, lapsed, resetsIn).lead?.resetsAtMs).toBe(now + resetsIn);
    }
    // An unused week only starts on first use, which isn't a reset.
    expect(page(1, plan(now + HOUR, now - DAY, 100), 7 * DAY - HOUR).lead?.resetsAtMs).toBe(
      now + HOUR,
    );
  });

  it("leaves hidden and untouched Claude and GPT limits out of the pop-up too", () => {
    const window = (id: string, usedPercent: number) => ({
      id,
      kind: id.endsWith("weekly") ? ("weekly" as const) : ("session" as const),
      label: id,
      usedPercent,
    });
    const environments: UsagePageExtraEnvironment[] = [
      {
        envKey: "vps",
        providers: [
          provider({
            instanceId: "antigravity",
            driver: "antigravity",
            email: "me@example.com",
            usageLimits: {
              checkedAt: "2026-12-01T11:55:00Z",
              windows: [
                window("gemini-5h", 30),
                window("gemini-weekly", 10),
                window("3p-5h", 0),
                window("3p-weekly", 0),
              ],
            },
          }),
        ],
        usageLimitSources: [],
      },
    ];
    const listed = (input: { showOtherModels?: boolean; hiddenLimits?: ReadonlySet<string> }) => {
      const page = buildUsagePage({ environments, nowMs: at("2026-12-01T12:00:00Z"), ...input });
      const detail = page.rows[0]!.detail;
      if (detail.kind !== "provider") throw new Error("expected a provider row");
      return [
        detail.windows.map((w) => w.id).toSorted(),
        detail.accounts[0]!.windows.map((w) => w.label).toSorted(),
      ];
    };

    const gemini = ["gemini-5h", "gemini-weekly"];
    const all = ["3p-5h", "3p-weekly", ...gemini];
    expect(listed({})).toEqual([gemini, gemini]);
    expect(listed({ showOtherModels: true })).toEqual([all, all]);
    expect(listed({ hiddenLimits: new Set(["antigravity:gemini-5h"]) })).toEqual([
      ["gemini-weekly"],
      ["gemini-weekly"],
    ]);
  });

  it("charts the lead limit: recorded readings, the burn ahead and where it runs out", () => {
    const now = at("2026-12-10T12:00:00Z");
    const page = buildUsagePage({
      nowMs: now,
      environments: [
        {
          envKey: "vps",
          usageLimitSources: [],
          providers: [
            provider({
              instanceId: "claude",
              driver: "claudeAgent",
              usageLimits: {
                checkedAt: isoAt(now),
                windows: [
                  {
                    id: "seven_day",
                    kind: "weekly",
                    label: "Weekly",
                    usedPercent: 60,
                    resetsAt: isoAt(now + 4 * DAY),
                    windowDurationMins: 7 * 24 * 60,
                    // A point an hour for the last two days, up 20 points a day.
                    history: {
                      startsAt: isoAt(now - 2 * DAY),
                      usedPercent: Array.from({ length: 48 }, (_, i) => 20 + (i + 1) * (40 / 48)),
                    },
                  },
                ],
              },
            }),
          ],
        },
      ],
    });
    const detail = page.rows[0]!.detail;
    if (detail.kind !== "provider") throw new Error("not a provider");
    const runway = detail.runway!;
    expect(runway).toMatchObject({
      fromMs: now - 2 * DAY,
      remaining: 40,
      burnText: "20%/day",
      safeText: "10%/day",
      ahead: true,
      out: { atMs: now + 2 * DAY, untilMs: now + 4 * DAY },
    });
    expect(runway.past).toHaveLength(1);
    expect(runway.refills).toMatchObject([{ atMs: now + 4 * DAY, percent: 100, top: 100 }]);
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

  it("sets Google Cloud's daily charges beside the calls behind them, by the Pacific day", () => {
    const tokens = (input: number, output: number, cached = 0) => ({ input, output, cached });
    const call = (at: string, used: ReturnType<typeof tokens>, app = "Shin") => ({
      at,
      app,
      purpose: "transcribe",
      model: "gemini-4-neon",
      tokens: used,
    });
    const laptop: GoogleCloudCreditsSnapshot = {
      available: true,
      checkedAt: "2027-01-02T12:00:00Z",
      currency: "BRL",
      credits: [],
      charges: [
        {
          day: "2026-12-30",
          app: "Shin",
          model: "gemini-4-neon",
          cost: 3,
          covered: 1,
          tokens: { input: { count: 1000, cost: 1 }, output: { count: 200, cost: 2 } },
        },
        {
          day: "2026-12-30",
          app: "Agents and scripts",
          model: "Cloud Run Functions",
          cost: 0.001,
          covered: 0,
          tokens: {},
        },
      ],
    };
    const vps: GoogleCloudCreditsSnapshot = {
      ...laptop,
      checkedAt: "2027-01-02T11:59:00Z",
      calls: [
        // Dec 30 in California, though already the 31st in UTC.
        call("2026-12-31T00:51:31Z", tokens(500, 100)),
        call("2026-12-30T20:00:00Z", tokens(100, 50)),
        // Not billed yet, and long past billing: never was.
        call("2027-01-02T10:00:00Z", tokens(1000, 0), "T3 Code"),
        call("2026-12-20T20:00:00Z", tokens(1000, 0)),
      ],
    };
    const page = buildUsagePage({
      nowMs: at("2027-01-02T12:00:00Z"),
      timeZone: "America/Sao_Paulo",
      locale: "en-US",
      environments: [
        { envKey: "laptop", providers: [], usageLimitSources: [], googleCloudCredits: laptop },
        { envKey: "vps", providers: [], usageLimitSources: [], googleCloudCredits: vps },
      ],
    });
    const detail = page.rows.find((row) => row.id === "googleCloud")!.detail;
    expect(detail.kind === "facts" ? detail.chargeDays : null).toEqual([
      {
        day: "2027-01-02",
        label: "Sat, Jan 2",
        totalText: "~ R$\u00a01,00",
        charges: [
          {
            key: "2027-01-02/T3 Code/gemini-4-neon",
            app: "T3 Code",
            model: "Gemini 4 Neon",
            costText: "~ R$\u00a01,00",
            pending: true,
            chargedText: null,
            callsText: "1 call",
            calls: [
              {
                atMs: at("2027-01-02T10:00:00Z"),
                purpose: "Dictation",
                costText: "~ R$\u00a01,00",
              },
            ],
            unrecordedText: null,
          },
        ],
      },
      {
        day: "2026-12-30",
        label: "Wed, Dec 30",
        totalText: "R$\u00a02,00 charged of R$\u00a03,00",
        charges: [
          {
            key: "2026-12-30/Shin/gemini-4-neon",
            app: "Shin",
            model: "Gemini 4 Neon",
            costText: "R$\u00a03,00",
            pending: false,
            chargedText: "R$\u00a02,00",
            callsText: "2 calls",
            calls: [
              {
                atMs: at("2026-12-31T00:51:31Z"),
                purpose: "Dictation",
                costText: "~ R$\u00a01,50",
              },
              {
                atMs: at("2026-12-30T20:00:00Z"),
                purpose: "Dictation",
                costText: "~ R$\u00a00,60",
              },
            ],
            unrecordedText: "R$\u00a00,90",
          },
        ],
      },
    ]);
  });

  it("shows ElevenLabs once, from the newest reading, paced over its month", () => {
    const older = {
      available: true,
      checkedAt: "2026-12-23T12:00:00Z",
      used: 5000,
      limit: 40_000,
      startsAt: "2026-11-25T15:00:00Z",
      resetsAt: "2026-12-25T15:00:00Z",
      voices: { used: 7, limit: 10 },
    };
    const page = (newest: ElevenLabsCreditsSnapshot, now = "2026-12-23T13:00:00Z") =>
      buildUsagePage({
        nowMs: at(now),
        timeZone: "America/Sao_Paulo",
        locale: "en-US",
        environments: [
          { envKey: "vps", providers: [], usageLimitSources: [], elevenLabsCredits: newest },
          { envKey: "laptop", providers: [], usageLimitSources: [], elevenLabsCredits: older },
          {
            envKey: "keyless",
            providers: [],
            usageLimitSources: [],
            elevenLabsCredits: { available: false },
          },
        ],
      }).rows;

    const newest = { ...older, checkedAt: "2026-12-23T13:00:00Z", used: 13_000 };
    const rows = page(newest);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.lead).toMatchObject({ remaining: 0.675, standing: "under", note: "+61%" });
    expect(row.staleNotes).toEqual([]);
    if (row.detail.kind !== "facts") throw new Error("ElevenLabs' detail is facts");
    expect(row.detail.headline).toBe("27,000 left");
    expect(row.detail.groups.map((g) => g.items[0]!.value)).toEqual([
      "27,000 of 40,000",
      "7 of 10",
    ]);
    expect(row.detail.groups[0]!.items[1]!.value).toMatch(/^Dec 25, 12:00/);

    // A reading ElevenLabs stopped refreshing says its age.
    expect(page(newest, "2026-12-23T15:00:00Z")[0]!.staleNotes).toHaveLength(1);
    // A cycle of unknown length has no pace.
    const { startsAt: _, ...unpaced } = newest;
    expect(page(unpaced)[0]!.lead).toMatchObject({ pace: null, note: null });
  });
});
