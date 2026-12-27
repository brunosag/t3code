import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { USAGE_CONTRACT_VERSION } from "@t3tools/contracts/usage";
import type { UsageChartProvider, UsageChartSnapshot } from "@t3tools/contracts/usagePage";

import { enumerateDays, enumerateHourStarts, formatTokens, formatUsd } from "./usageFormat.ts";
import { type EnvironmentUsage, mergeUsage } from "./usageMerge.ts";

/** Kinds with a provider page. Hub apps have none: they aren't a provider. */
const DRIVERS: Partial<Record<UsageProviderKind, string>> = {
  claude: "claudeAgent",
  codex: "codex",
  grok: "grok",
  cursor: "cursor",
  opencode: "opencode",
  antigravity: "antigravity",
  pi: "pi",
  muse: "muse",
  githubCopilot: "githubCopilot",
};

export function buildUsageChart(input: {
  readonly environments: readonly EnvironmentUsage[];
  readonly window: {
    readonly sinceDay: string;
    readonly untilDay: string;
    readonly resolution?: "day" | "hour" | undefined;
    readonly sinceTime?: string | undefined;
    readonly untilTime?: string | undefined;
  };
  readonly locale?: string;
}): UsageChartSnapshot {
  const { environments, window, locale = "en-US" } = input;
  const merged = mergeUsage(environments, USAGE_CONTRACT_VERSION);
  const hourly = window.resolution === "hour";
  const periods = hourly
    ? enumerateHourStarts(window.sinceTime ?? "", window.untilTime ?? "")
    : enumerateDays(window.sinceDay, window.untilDay);
  const byPeriod = new Map(
    hourly
      ? merged.hourly.map((entry) => [entry.hourStart, entry.byProvider])
      : merged.daily.map((entry) => [entry.day, entry.byProvider]),
  );

  const providers: UsageChartProvider[] = [];
  for (const totals of merged.providers) {
    const driver = DRIVERS[totals.provider];
    if (driver === undefined || (totals.totalTokens <= 0 && totals.costUsd <= 0)) continue;
    const series = (field: "costUsd" | "totalTokens", format: typeof formatUsd) => {
      const values = periods.map(
        (period) => byPeriod.get(period)?.get(totals.provider)?.[field] ?? 0,
      );
      return {
        totalText: format(totals[field], locale),
        values,
        texts: values.map((value) => format(value, locale)),
      };
    };
    providers.push({
      driver,
      sessions: totals.sessions,
      cost: series("costUsd", formatUsd),
      tokens: series("totalTokens", formatTokens),
    });
  }

  return {
    periods: periods.map((period) => Date.parse(hourly ? period : `${period}T12:00:00Z`)),
    providers,
    refreshing: environments.some((environment) =>
      environment.summary.sources.some((source) => source.refreshing === true),
    ),
  };
}
