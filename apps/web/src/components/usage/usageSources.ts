import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  UsageItem,
  UsageProviderKind,
  UsageSubscription,
  UsageTokenTotals,
} from "@t3tools/contracts/usage";

import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";

export type SourceView = "app" | "project" | "thread";
export type SubscriptionFilter = "all" | Exclude<UsageSubscription, "other">;

export interface SourceItem extends UsageItem {
  readonly environmentId: EnvironmentId;
}

export interface SourceModel {
  readonly model: string;
  readonly effort?: string | undefined;
  readonly costUsd: number;
  readonly totalTokens: number;
}

/** One row of the breakdown: an app, a project, or a thread with the threads it delegated to. */
export interface SourceRow {
  readonly key: string;
  readonly view: SourceView;
  readonly label: string;
  /** The app, when the row isn't an app and its usage came from one app outside T3. */
  readonly app: string | null;
  readonly project: string | null;
  readonly subscriptions: readonly UsageSubscription[];
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly tokens: UsageTokenTotals;
  readonly records: number;
  readonly unpricedRecords: number;
  readonly firstAt: string;
  readonly lastAt: string;
  readonly items: readonly SourceItem[];
  readonly models: readonly SourceModel[];
  /** The T3 thread a thread row opens. */
  readonly thread: { readonly environmentId: EnvironmentId; readonly threadId: string } | null;
}

export const SUBSCRIPTION_LABELS: Record<UsageSubscription, string> = {
  claude: "Claude",
  chatgpt: "ChatGPT",
  google: "Google",
  other: "Other",
};

export function collectSourceItems(
  environments: readonly EnvironmentUsageStatus[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
  subscription: SubscriptionFilter,
): readonly SourceItem[] {
  return environments.flatMap(({ environmentId, summary }) =>
    (summary?.items ?? []).flatMap((item) =>
      hiddenProviders.has(item.provider) ||
      (subscription !== "all" && item.subscription !== subscription)
        ? []
        : [{ ...item, environmentId }],
    ),
  );
}

/** Threads before projects: a project row carries the project, an app row the app. */
function groupKey(item: SourceItem, view: SourceView): string {
  if (view === "app") return item.app;
  if (view === "project") return (item.project ?? item.app).toLowerCase();
  return `${item.environmentId}\u0000${item.rootThreadId ?? item.threadId ?? item.key}`;
}

const itemTokens = (totals: UsageTokenTotals) =>
  totals.uncachedInputTokens +
  totals.cachedInputTokens +
  totals.cacheCreationTokens +
  totals.outputTokens;

export function itemTotalTokens(item: UsageItem): number {
  return itemTokens(item.totals);
}

export function groupSources(
  items: readonly SourceItem[],
  view: SourceView,
  metric: "cost" | "tokens",
): readonly SourceRow[] {
  const groups = new Map<string, SourceItem[]>();
  for (const item of items) {
    const key = groupKey(item, view);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [item]);
    else group.push(item);
  }
  const rows = [...groups].map(([key, group]) => summarize(key, view, group));
  return rows.toSorted((a, b) =>
    metric === "cost"
      ? b.costUsd - a.costUsd || b.totalTokens - a.totalTokens
      : b.totalTokens - a.totalTokens || b.costUsd - a.costUsd,
  );
}

function summarize(key: string, view: SourceView, items: readonly SourceItem[]): SourceRow {
  const tokens = {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
  const models = new Map<
    string,
    { model: string; effort?: string | undefined; costUsd: number; totalTokens: number }
  >();
  const subscriptionCost = new Map<UsageSubscription, number>();
  let costUsd = 0;
  let records = 0;
  let unpricedRecords = 0;
  let firstAt = items[0]!.firstAt;
  let lastAt = items[0]!.lastAt;
  for (const item of items) {
    tokens.uncachedInputTokens += item.totals.uncachedInputTokens;
    tokens.cachedInputTokens += item.totals.cachedInputTokens;
    tokens.cacheCreationTokens += item.totals.cacheCreationTokens;
    tokens.outputTokens += item.totals.outputTokens;
    tokens.reasoningTokens += item.totals.reasoningTokens;
    costUsd += item.costUsd;
    records += item.records;
    unpricedRecords += item.unpricedRecords;
    if (item.firstAt < firstAt) firstAt = item.firstAt;
    if (item.lastAt > lastAt) lastAt = item.lastAt;
    subscriptionCost.set(
      item.subscription,
      (subscriptionCost.get(item.subscription) ?? 0) + item.costUsd + itemTotalTokens(item) * 1e-12,
    );
    for (const model of item.models) {
      const key = `${model.model}\u0000${model.effort ?? ""}`;
      const entry = models.get(key) ?? {
        model: model.model,
        ...(model.effort === undefined ? {} : { effort: model.effort }),
        costUsd: 0,
        totalTokens: 0,
      };
      entry.costUsd += model.costUsd;
      entry.totalTokens += model.totalTokens;
      models.set(key, entry);
    }
  }
  // A thread row is its root thread, which may have used nothing itself in the window.
  const root =
    view === "thread"
      ? (items.find((item) => item.threadId !== undefined && item.rootThreadId === undefined) ??
        items[0]!)
      : items[0]!;
  const apps = new Set(items.map((item) => item.app));
  const projects = new Set(items.map((item) => item.project ?? item.app));
  const label =
    view === "app"
      ? root.app
      : view === "project"
        ? (root.project ?? root.app)
        : (root.rootThreadTitle ?? root.label);
  const threadId = root.rootThreadId ?? root.threadId;
  return {
    key,
    view,
    label,
    app: view !== "app" && apps.size === 1 && root.app !== "T3" ? root.app : null,
    project: view === "thread" && projects.size === 1 ? root.project : null,
    subscriptions: [...subscriptionCost]
      .toSorted((a, b) => b[1] - a[1])
      .map(([subscription]) => subscription),
    costUsd,
    totalTokens: itemTokens(tokens),
    tokens,
    records,
    unpricedRecords,
    firstAt,
    lastAt,
    items,
    models: [...models.values()].toSorted(
      (a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens,
    ),
    thread:
      view === "thread" && threadId !== undefined
        ? { environmentId: root.environmentId, threadId }
        : null,
  };
}
