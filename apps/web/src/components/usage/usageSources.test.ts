import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageItem } from "@t3tools/contracts/usage";
import { describe, expect, it } from "vite-plus/test";

import { groupSources, type SourceItem } from "./usageSources";

const environmentId = EnvironmentId.make("laptop");

const item = (overrides: Partial<UsageItem>): SourceItem => ({
  environmentId,
  provider: "claude",
  subscription: "claude",
  app: "T3",
  key: "claude:s:claude",
  label: "Thread",
  project: "t3",
  projectPath: "/home/bsag/src/t3",
  totals: {
    uncachedInputTokens: 10,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 10,
    reasoningTokens: 0,
  },
  costUsd: 1,
  records: 1,
  unpricedRecords: 0,
  firstAt: "2026-12-03T10:00:00.000Z",
  lastAt: "2026-12-03T11:00:00.000Z",
  models: [{ model: "claude-opus-5-5", costUsd: 1, totalTokens: 20 }],
  ...overrides,
});

const root = item({ key: "claude:root:claude", threadId: "root", label: "Fix the build" });
const child = item({
  key: "codex:child:chatgpt",
  provider: "codex",
  subscription: "chatgpt",
  threadId: "child",
  rootThreadId: "root",
  rootThreadTitle: "Fix the build",
  label: "Review the fix",
  costUsd: 3,
  models: [{ model: "gpt-5.6-sol", costUsd: 3, totalTokens: 20 }],
});
const shin = item({
  key: "hub:shin/claude/day:claude",
  provider: "hub",
  app: "Shin",
  label: "Shin",
  project: null,
  projectPath: null,
  costUsd: 2,
});

describe("groupSources", () => {
  it("folds delegated threads into the thread that started them", () => {
    const rows = groupSources([root, child, shin], "thread", "cost");
    expect(rows.map((row) => row.label)).toEqual(["Fix the build", "Shin"]);
    expect(rows[0]).toMatchObject({
      costUsd: 4,
      subscriptions: ["chatgpt", "claude"],
      thread: { environmentId, threadId: "root" },
      project: "t3",
    });
    expect(rows[1]).toMatchObject({ app: "Shin", thread: null });
  });

  it("ranks apps and projects by the chosen metric", () => {
    expect(groupSources([root, child, shin], "app", "cost").map((row) => row.label)).toEqual([
      "T3",
      "Shin",
    ]);
    expect(groupSources([root, child, shin], "project", "tokens").map((row) => row.label)).toEqual([
      "t3",
      "Shin",
    ]);
  });
});
