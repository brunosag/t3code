import { describe, expect, it } from "@effect/vitest";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

import { hubUsageFormat, parseHubSessionId } from "./hubUsage.ts";
import { UsageAggregator } from "./usageAggregation.ts";
import {
  hubClientLabel,
  hubSessionLabel,
  projectFromCwd,
  usageSubscription,
} from "./usageItems.ts";
import type { RateTable } from "./usagePricing.ts";

const rate = {
  inputCostPerToken: 1e-5,
  outputCostPerToken: 5e-5,
  cacheReadCostPerToken: 1e-6,
  cacheCreationCostPerToken: 1.25e-5,
  cacheCreation1hCostPerToken: 2e-5,
  fast: null,
  ultrafast: null,
  contextTiers: [],
};
const rates: RateTable = new Map([["claude-opus-5-5", rate]]);

const hubLine = (fields: Record<string, unknown>) =>
  JSON.stringify({
    timestamp: "2026-12-03T19:55:36.059Z",
    client: "shin",
    user_agent: "Anthropic/JS 0.80.0",
    provider: "claude",
    model: "claude-opus-5-5",
    session_id: "5b441efa-11a7-4136-9b56-a0e148efc160",
    execution_id: "b65cac62",
    tokens: { input_tokens: 2, output_tokens: 236, cache_read_tokens: 100474 },
    token_breakdown: {
      input: { uncached_tokens: 2, cache_read_tokens: 100474, cache_write_tokens: 507 },
      output: { total_tokens: 236, reasoning_tokens: 32 },
    },
    ...fields,
  });

const record = (overrides: Partial<UsageRecord>): UsageRecord => ({
  provider: "claude",
  timestampMs: Date.parse("2026-12-03T12:00:00.000Z"),
  model: "claude-opus-5-5",
  sessionId: "session-a",
  totals: {
    uncachedInputTokens: 100,
    cachedInputTokens: 1000,
    cacheCreationTokens: 0,
    outputTokens: 50,
    reasoningTokens: 0,
  },
  reportedCostUsd: null,
  speed: "standard",
  dedupeKey: null,
  ...overrides,
});

describe("hub usage", () => {
  it("reads a request with its app, upstream provider and token split", () => {
    const [parsed] = hubUsageFormat.parseLine(hubLine({}), undefined);
    expect(parsed).toMatchObject({
      provider: "hub",
      model: "claude-opus-5-5",
      sessionId: "shin/claude/5b441efa-11a7-4136-9b56-a0e148efc160",
      dedupeKey: "hub:b65cac62",
      totals: {
        uncachedInputTokens: 2,
        cachedInputTokens: 100474,
        cacheCreationTokens: 507,
        outputTokens: 236,
        reasoningTokens: 32,
      },
    });
    expect(parseHubSessionId(parsed!.sessionId).client).toBe("shin");
    expect(usageSubscription(parsed!)).toBe("claude");
  });

  it("skips Claude Code on the shared key, whose transcripts already count it", () => {
    const claudeCode = hubLine({ client: "client", user_agent: "claude-cli/2.1.335 (external)" });
    const otherApp = hubLine({ client: "client", user_agent: "Anthropic/JS 0.80.0" });
    expect(hubUsageFormat.parseLine(claudeCode, undefined)).toEqual([]);
    expect(hubUsageFormat.parseLine(otherApp, undefined)).toHaveLength(1);
  });

  it("names the app the hub log gives", () => {
    const [parsed] = hubUsageFormat.parseLine(
      hubLine({ client: "tutor-codex", app: "Tutor" }),
      undefined,
    );
    expect(parseHubSessionId(parsed!.sessionId).client).toBe("Tutor");
  });

  it("names a session after its stage, not its id or day", () => {
    expect(hubSessionLabel("Tutor research/codex/grade")).toBe("grade");
    expect(hubSessionLabel("shin/claude/5b441efa-11a7-4136-9b56-a0e148efc160")).toBe("Shin");
    expect(hubSessionLabel("tutor-dev/codex/2026-12-03")).toBe("Tutor dev");
  });

  it("keeps the cost an app's own log reported", () => {
    const [reported] = hubUsageFormat.parseLine(hubLine({ cost_usd: 0.31 }), undefined);
    const [none] = hubUsageFormat.parseLine(hubLine({ cost_usd: 0 }), undefined);
    expect(reported?.reportedCostUsd).toBe(0.31);
    expect(none?.reportedCostUsd).toBeNull();
  });

  it("lists a session's models by the effort each request ran at", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-12-01",
      untilDay: "2026-12-05",
      rates,
      sessions: true,
    });
    for (const [request, effort] of [
      ["a", "low"],
      ["b", "high"],
      ["c", "high"],
      ["d", ""],
    ]) {
      const line = hubLine({
        request_id: request,
        execution_id: request,
        reasoning_effort: effort,
      });
      for (const parsed of hubUsageFormat.parseLine(line, undefined))
        aggregator.add(parsed, "/dir", "/dir/a.jsonl");
    }
    const [session] = aggregator.finish().sessions;
    const byEffort = new Map(
      [...session!.models.values()].map(({ effort, totalTokens }) => [effort, totalTokens]),
    );
    expect(byEffort.get("high")).toBe(2 * byEffort.get("low")!);
    expect(byEffort.get(undefined)).toBe(byEffort.get("low"));
  });

  it("groups requests without a session per app and day", () => {
    const [parsed] = hubUsageFormat.parseLine(
      hubLine({ session_id: "", provider: "codex", model: "gpt-5.6-sol" }),
      undefined,
    );
    expect(parsed?.sessionId).toBe("shin/codex/2026-12-03");
    expect(usageSubscription(parsed!)).toBe("chatgpt");
  });
});

describe("usage items", () => {
  it("credits Pi's requests to the plan each one used", () => {
    expect(usageSubscription(record({ provider: "pi", model: "openai-codex/gpt-5.6-sol" }))).toBe(
      "chatgpt",
    );
    expect(usageSubscription(record({ provider: "pi", model: "anthropic/claude-opus-5-5" }))).toBe(
      "claude",
    );
    expect(usageSubscription(record({ provider: "antigravity" }))).toBe("google");
  });

  it("totals each session once, after merging copies of a request", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-12-01",
      untilDay: "2026-12-05",
      rates,
      sessions: true,
    });
    aggregator.add(record({ dedupeKey: "msg-1" }), "/dir", "/dir/a.jsonl");
    aggregator.add(record({ dedupeKey: "msg-1" }), "/dir", "/dir/a.jsonl");
    aggregator.add(
      record({ timestampMs: Date.parse("2026-12-04T09:00:00.000Z") }),
      "/dir",
      "/dir/a.jsonl",
    );
    aggregator.add(record({ sessionId: "session-b" }), "/dir", "/dir/b.jsonl");
    const { sessions } = aggregator.finish();
    const a = sessions.find((session) => session.sessionId === "session-a")!;
    expect(sessions).toHaveLength(2);
    expect(a.records).toBe(2);
    expect(a.totals.outputTokens).toBe(100);
    expect(a.filePath).toBe("/dir/a.jsonl");
    expect(a.lastMs - a.firstMs).toBe(21 * 60 * 60 * 1000);
    expect(a.costUsd).toBeCloseTo(2 * (100 * 1e-5 + 1000 * 1e-6 + 50 * 5e-5));
    expect([...a.models.values()].map(({ model }) => model)).toEqual(["claude-opus-5-5"]);
  });

  it("names a session's project from its folder", () => {
    expect(projectFromCwd("/home/bsag/.t3/worktrees/t3/t3-09a75390-3e2d93")).toBe("t3");
    expect(projectFromCwd("/home/bsag/local/t3-pi/worktrees/tutor/tutor-1a2b/server")).toBe(
      "tutor",
    );
    expect(projectFromCwd("/home/bsag/.t3/scratch/2026-12-03-usage")).toBe("Scratch");
    expect(projectFromCwd("/home/bsag/src/shin")).toBe("shin");
    expect(hubClientLabel("tutor-research")).toBe("Tutor research");
    expect(hubClientLabel("UFRGS mail")).toBe("UFRGS mail");
  });
});
