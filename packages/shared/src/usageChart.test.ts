import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { USAGE_CONTRACT_VERSION, type UsageSummary } from "@t3tools/contracts/usage";
import { describe, expect, it } from "vite-plus/test";

import { buildUsageChart } from "./usageChart.ts";

function environment(envKey: string, hostId: string, day: string, costUsd: number) {
  const summary = {
    contractVersion: USAGE_CONTRACT_VERSION,
    sources: [
      {
        fingerprint: { hostId, provider: "claude", resolvedHomePath: "/h", volumeId: "v" },
        status: "ok",
        distinctSessions: 2,
      },
    ],
    buckets: [
      {
        day,
        provider: "claude",
        model: "m",
        totals: {
          uncachedInputTokens: 1000,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 500,
          reasoningTokens: 0,
        },
        costUsd,
        cacheSavingsUsd: 0,
        costSource: "modelPriced",
        records: 1,
        unpricedRecords: 0,
        sessions: 2,
      },
    ],
  } as unknown as UsageSummary;
  return { environmentId: EnvironmentId.make(envKey), label: envKey, summary };
}

const window = { sinceDay: "2026-12-01", untilDay: "2026-12-03" };

describe("buildUsageChart", () => {
  it("adds up servers on each day, naming the provider by its driver", () => {
    const chart = buildUsageChart({
      environments: [
        environment("a", "one", "2026-12-01", 1),
        environment("b", "two", "2026-12-03", 2),
      ],
      window,
    });
    expect(chart.periods).toHaveLength(3);
    expect(chart.providers).toMatchObject([
      {
        driver: "claudeAgent",
        sessions: 4,
        cost: { totalText: "$3.00", values: [1, 0, 2] },
        tokens: { totalText: "3K", values: [1500, 0, 1500] },
      },
    ]);
  });

  it("counts a directory two servers both read once", () => {
    const chart = buildUsageChart({
      environments: [
        environment("a", "one", "2026-12-01", 1),
        environment("b", "one", "2026-12-01", 1),
      ],
      window,
    });
    expect(chart.providers[0]?.cost.values).toEqual([1, 0, 0]);
  });
});
