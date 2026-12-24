import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import type { LimitAccount, LimitPresentations } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import {
  accountRowsShown,
  bankedSummary,
  hubLimitPools,
  limitLayout,
  listHubs,
  moveProvider,
  NO_PENDING_HUB_CHANGES,
  orderedProviders,
  paceStanding,
  paceStandingLabel,
  paceStretchLabel,
  pendingRoutingSettled,
  reorderedHubAccounts,
  sessionShownInline,
  runwayLimitLabel,
  shortLimitLabel,
  withHubLabel,
} from "./usageLimitControls.ts";

const DEFAULT_ORDER = ["codex", "claude", "grok", "cursor", "antigravity"] as const;

describe("account rows", () => {
  it("show unless their provider hides them", () => {
    expect(accountRowsShown("claude", new Set())).toBe(true);
    expect(accountRowsShown("claude", new Set(["codex"]))).toBe(true);
    expect(accountRowsShown("claude", new Set(["claude"]))).toBe(false);
    expect(accountRowsShown(null, new Set(["claude"]))).toBe(true);
  });
});

describe("limit layout", () => {
  const session = { id: "five_hour", kind: "session", remainingPercent: 98 };
  const weekly = { id: "seven_day", kind: "weekly", remainingPercent: 14 };
  const fable = { id: "seven_day_fable", kind: "weekly", remainingPercent: 3 };

  it("leads with the first limit that isn't a session, and sessions follow the others", () => {
    expect(limitLayout([session, weekly, fable])).toEqual({
      lead: weekly,
      others: [fable],
      sessions: [session],
    });
    expect(limitLayout([session])).toEqual({ lead: session, others: [], sessions: [] });
    expect(limitLayout([])).toBeNull();
  });

  it("lists a session inline only while it is under half and tighter than the lead", () => {
    expect(sessionShownInline(session, weekly)).toBe(false);
    expect(sessionShownInline({ remainingPercent: 10 }, weekly)).toBe(true);
    expect(sessionShownInline({ remainingPercent: 60 }, { remainingPercent: 90 })).toBe(false);
    expect(sessionShownInline(session, session)).toBe(false);
  });

  it("drops the kind from a limit's label unless nothing else is left", () => {
    expect(shortLimitLabel("Weekly · Fable")).toBe("Fable");
    expect(shortLimitLabel("Gemini · 5-hour")).toBe("Gemini");
    expect(shortLimitLabel("Claude & GPT (shared) · Weekly")).toBe("Claude & GPT (shared)");
    expect(shortLimitLabel("Weekly")).toBe("Weekly");
  });

  it("names Runway rows briefly, keeping a session apart from the weekly limit", () => {
    expect(runwayLimitLabel("Gemini Models (Weekly)", "weekly")).toBe("Gemini Models");
    expect(runwayLimitLabel("Weekly · Fable", "weekly")).toBe("Fable");
    expect(runwayLimitLabel("Claude and GPT models (5-hour)", "session")).toBe(
      "Claude and GPT models 5h",
    );
    expect(runwayLimitLabel("Gemini · 5-hour", "session")).toBe("Gemini 5h");
    expect(runwayLimitLabel("Session", "session")).toBe("Session");
  });

  it("counts banked resets and finds the soonest expiry", () => {
    const reset = (availableCount: number, expiries: number[]) => ({
      reset: {
        key: "full",
        label: "Full reset",
        availableCount,
        expiries,
        input: {} as never,
        windowId: "seven_day",
      },
    });
    expect(bankedSummary([])).toBeNull();
    expect(bankedSummary([reset(2, [500, 900]), reset(1, [300])])).toEqual({
      count: 3,
      soonest: 300,
    });
    expect(bankedSummary([reset(1, [])])).toEqual({ count: 1, soonest: undefined });
  });
});

describe("pace standing", () => {
  const at = (remainingPercent: number, paceRemainingPercent: number | null) =>
    paceStanding({ remainingPercent, paceRemainingPercent });

  it("reads the gap between the bar and its even-pace tick", () => {
    expect(at(98, 95)).toEqual({ pace: "on", by: 3, byMs: null, out: false });
    expect(at(60, 40)).toEqual({ pace: "under", by: 20, byMs: null, out: false });
    expect(at(21, 50)).toEqual({ pace: "ahead", by: 29, byMs: null, out: false });
    expect(at(50, null)).toBeNull();
  });

  it("labels the standing, shorter for tight columns, and a spent limit as used up", () => {
    expect(paceStandingLabel(at(98, 95)!)).toBe("On pace");
    expect(paceStandingLabel(at(60, 40)!)).toBe("20% under pace");
    expect(paceStandingLabel(at(21, 50)!)).toBe("29% ahead of pace");
    expect(paceStandingLabel(at(21, 50)!, true)).toBe("29% ahead");
    expect(paceStandingLabel(at(0, 30)!)).toBe("Used up");
  });

  it("reads the gap as time on the window's clock when its length is known", () => {
    const week = 7 * 24 * 3_600_000;
    const timed = (remainingPercent: number, paceRemainingPercent: number, windowMs: number) =>
      paceStandingLabel(paceStanding({ remainingPercent, paceRemainingPercent, windowMs })!);
    expect(timed(80, 88, week)).toBe("13h ahead of pace");
    expect(timed(60, 40, week)).toBe("1d 10h under pace");
    expect(timed(40, 50, 5 * 3_600_000)).toBe("30m ahead of pace");
  });

  it("notes a stretch as time to hold off when ahead and the share to spare when under", () => {
    const week = 7 * 24 * 3_600_000;
    expect(
      paceStretchLabel(
        paceStanding({ remainingPercent: 63, paceRemainingPercent: 79, windowMs: week })!,
      ),
    ).toBe("−1d 3h");
    expect(paceStretchLabel(at(21, 50)!)).toBe("−29%");
    expect(paceStretchLabel(at(70, 55)!)).toBe("+15%");
    expect(paceStretchLabel(at(98, 95)!)).toBeNull();
  });
});

describe("usage provider order", () => {
  it("keeps providers missing from a saved order at the end", () => {
    expect(orderedProviders(["antigravity", "claude"], DEFAULT_ORDER)).toEqual([
      "antigravity",
      "claude",
      "codex",
      "grok",
      "cursor",
    ]);
    expect(orderedProviders(undefined, DEFAULT_ORDER)).toBe(DEFAULT_ORDER);
  });

  it("moves past providers that are not shown", () => {
    const order = ["codex", "claude", "grok", "antigravity"] as const;
    expect(moveProvider(order, ["codex", "antigravity"], "antigravity", -1)).toEqual([
      "antigravity",
      "claude",
      "grok",
      "codex",
    ]);
    expect(moveProvider(order, ["codex", "antigravity"], "codex", -1)).toBe(order);
    expect(moveProvider(order, ["codex", "antigravity"], "antigravity", 1)).toBe(order);
  });
});

describe("hub names", () => {
  it("renames a hub and clears the name back to its URL", () => {
    const id = UsageLimitSourceId.make("cliproxy-proxy.test");
    const saved = {
      kind: "cliproxy",
      url: "http://proxy.test:8318",
      label: "Claude Pool",
      managementKey: "key",
      enabled: true,
      accounts: { "codex-1": { name: "Personal" } },
    } as const;
    let settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      usageLimitSources: { [id]: saved },
    });
    const rename = (name: string) =>
      applyServerSettingsPatch(settings, {
        usageLimitSources: { [id]: withHubLabel(settings.usageLimitSources[id]!, name) },
      });
    settings = rename(" VPS hub ");
    expect(settings.usageLimitSources[id]).toEqual({ ...saved, label: "VPS hub" });
    settings = rename("  ");
    const { label: _label, ...unnamed } = saved;
    expect(settings.usageLimitSources[id]).toEqual(unnamed);
  });
});

const account = (key: string, priority: number | null, sourceId = "hub"): LimitAccount => ({
  key,
  driver: ProviderDriverKind.make("codex"),
  displayName: key,
  email: undefined,
  plan: undefined,
  capacity: undefined,
  accentColor: undefined,
  image: undefined,
  environments: [],
  sourceLabel: "Hub",
  redeem: null,
  routing:
    priority === null
      ? null
      : {
          environmentId: EnvironmentId.make("env"),
          sourceId: UsageLimitSourceId.make(sourceId),
          accountId: key,
          priority,
          byReset: false,
        },
  disabled: false,
  stale: false,
  limits: { checkedAt: "2026-11-08T00:00:00.000Z", windows: [] },
});

describe("hub routing order", () => {
  it.each([
    ["the reported order matches with an offset", [5, 4, 3], true],
    ["the report still ties two of them", [1, 1, 0], false],
    ["the report is the old order", [0, 1, 2], false],
  ] as const)("is settled only when %s", (_case, reported, settled) => {
    const accounts = ["a", "b", "c"].map((key, index) => account(key, reported[index]!));
    const pending = new Map([
      ["a", 2],
      ["b", 1],
      ["c", 0],
    ]);
    expect(pendingRoutingSettled(accounts, pending)).toBe(settled);
  });

  it("settles a balance only when priorities tie, compares within one hub, and drops a vanished login", () => {
    const balanced = new Map([
      ["a", 0],
      ["b", 0],
    ]);
    expect(pendingRoutingSettled([account("a", 1), account("b", 0)], balanced)).toBe(false);
    expect(pendingRoutingSettled([account("a", 3), account("b", 3)], balanced)).toBe(true);
    expect(pendingRoutingSettled([account("a", 1)], balanced)).toBe(true);
    const otherHub = new Map([
      ["a", 1],
      ["b", 0],
      ["x", 0],
    ]);
    expect(
      pendingRoutingSettled(
        [account("a", 4), account("b", 3), account("x", 9, "second")],
        otherHub,
      ),
    ).toBe(true);
  });

  it("moves a login within its own hub and never onto another hub or a native login", () => {
    const pool = [
      account("a", 2),
      account("b", 1),
      account("c", 0),
      account("other", 0, "second-hub"),
      account("native", null),
    ];
    expect(reorderedHubAccounts(pool, "c", "a")?.map((entry) => entry.key)).toEqual([
      "c",
      "a",
      "b",
    ]);
    expect(reorderedHubAccounts(pool, "a", "b")?.map((entry) => entry.key)).toEqual([
      "b",
      "a",
      "c",
    ]);
    expect(reorderedHubAccounts(pool, "a", "other")).toBeNull();
    expect(reorderedHubAccounts(pool, "a", "native")).toBeNull();
    expect(reorderedHubAccounts(pool, "native", "a")).toBeNull();
  });
});

describe("hub logins", () => {
  const checkedAt = "2026-11-08T00:00:00.000Z";
  const codex = ProviderDriverKind.make("codex");
  const login = (id: string, extra: { disabled?: boolean; name?: string } = {}) => ({
    id,
    driver: codex,
    email: `${id}@example.com`,
    priority: 0,
    ...extra,
    usageLimits: {
      checkedAt,
      windows: [{ id: "5h", kind: "session" as const, label: "5h", usedPercent: 10 }],
    },
  });
  const machine = (
    label: string,
    hubLabel: string,
    accounts: readonly ReturnType<typeof login>[],
  ) => ({
    entry: { target: { label } },
    serverConfig: {
      providers: [],
      usageLimitSources: [
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy" as const,
          label: hubLabel,
          checkedAt,
          accounts,
        },
      ],
    },
  });

  it("lists a hub several machines read once, under its own name when they agree", () => {
    const presentations: LimitPresentations = new Map([
      [EnvironmentId.make("laptop"), machine("Laptop", "Pool", [login("a"), login("b")])],
      [
        EnvironmentId.make("vps"),
        machine("VPS", "Pool", [login("b", { name: "Work" }), login("a")]),
      ],
      [EnvironmentId.make("other"), machine("Other", "Other pool", [login("c")])],
    ]);
    const { hubLogins } = hubLimitPools(
      presentations,
      NO_PENDING_HUB_CHANGES,
      Date.parse(checkedAt),
    );
    const hubs = listHubs(hubLogins);
    expect(
      hubs.map((hub) => ({
        label: hub.label,
        logins: hub.logins.map((entry) => entry.name ?? entry.accountId),
        sources: hub.sources.map((source) => source.environmentId),
      })),
    ).toEqual([
      { label: "Pool", logins: ["a", "Work"], sources: ["laptop", "vps"] },
      { label: "Other · Other pool", logins: ["c"], sources: ["other"] },
    ]);
  });

  it("shows a switched-off login as off until the hub reports it, then drops the pending change", () => {
    const now = Date.parse(checkedAt);
    const pending = {
      ...NO_PENDING_HUB_CHANGES,
      disabled: new Map([["laptop:hub:b", true]]),
    };
    const before = new Map([
      [EnvironmentId.make("laptop"), machine("Laptop", "Pool", [login("a"), login("b")])],
    ]);
    const shown = hubLimitPools(before, pending, now);
    expect(shown.pending).toBe(pending);
    expect(shown.hubLogins.map((entry) => entry.disabled)).toEqual([false, true]);
    expect(shown.pools[0]?.windows[0]?.members.map((member) => member.account.email)).toEqual([
      "a@example.com",
    ]);
    expect(shown.pools[0]?.windows[0]?.offMembers.map((member) => member.account.email)).toEqual([
      "b@example.com",
    ]);

    const after = new Map([
      [
        EnvironmentId.make("laptop"),
        machine("Laptop", "Pool", [login("a"), login("b", { disabled: true })]),
      ],
    ]);
    expect(hubLimitPools(after, pending, now).pending.disabled.size).toBe(0);
  });

  it("keeps a provider whose every hub login is off, so it can be switched back on", () => {
    const presentations = new Map([
      [EnvironmentId.make("laptop"), machine("Laptop", "Pool", [login("a", { disabled: true })])],
    ]);
    const { pools } = hubLimitPools(presentations, NO_PENDING_HUB_CHANGES, Date.parse(checkedAt));
    expect(pools.map((pool) => [pool.driver, pool.windows.length])).toEqual([["codex", 0]]);
  });
});
