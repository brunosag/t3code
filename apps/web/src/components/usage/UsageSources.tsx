import type { UsageSubscription } from "@t3tools/contracts/usage";
import { formatCount, formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { Link } from "@tanstack/react-router";
import { ChevronLeftIcon, FolderIcon, MessagesSquareIcon } from "lucide-react";
import { useLocale } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { AntigravityIcon, ClaudeAI, OpenAI } from "../Icons";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { UsageShareBar } from "./UsageShareBar";
import { tokenTypeSegments } from "./usageBreakdown";
import { groupSources, itemTotalTokens, SUBSCRIPTION_LABELS, type SourceRow } from "./usageSources";

const SUBSCRIPTION_COLORS: Record<UsageSubscription, string> = {
  claude: "#d97757",
  chatgpt: "var(--contrast-foreground)",
  google: "#3186f0",
  other: "#8b8b8b",
};

export function SubscriptionMark({
  subscription,
  className,
}: {
  readonly subscription: UsageSubscription;
  readonly className?: string;
}) {
  const label = SUBSCRIPTION_LABELS[subscription];
  const iconClass = cn("size-3.5 shrink-0", className);
  if (subscription === "claude") {
    return <ClaudeAI aria-label={label} className={cn(iconClass, "text-[#d97757]")} />;
  }
  if (subscription === "chatgpt") {
    return <OpenAI aria-label={label} className={cn(iconClass, "text-foreground")} />;
  }
  if (subscription === "google")
    return <AntigravityIcon aria-label={label} className={iconClass} />;
  return (
    <span
      role="img"
      aria-label={label}
      className={cn("inline-block size-2 shrink-0 rounded-full bg-muted-foreground", className)}
    />
  );
}

/** "Dec 3, 5:12 PM", and a range on one day as "Dec 3, 5:12 to 5:40 PM". */
function formatMoment(instant: string, timeZone: string, hour12: boolean, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12,
  }).format(new Date(instant));
}

function formatRange(
  first: string,
  last: string,
  timeZone: string,
  hour12: boolean,
  locale: string,
) {
  const start = formatMoment(first, timeZone, hour12, locale);
  const end = formatMoment(last, timeZone, hour12, locale);
  if (start === end) return start;
  const day = new Intl.DateTimeFormat(locale, { timeZone, month: "short", day: "numeric" });
  if (day.format(new Date(first)) !== day.format(new Date(last))) return `${start} to ${end}`;
  const time = new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    hour12,
  });
  return `${start} to ${time.format(new Date(last))}`;
}

/**
 * What a row holds, for its second line: a thread's folder and app (when its name isn't the app),
 * when a session outside T3 ran, a group's thread count.
 */
function RowFacts({
  row,
  timeZone,
  hour12,
}: {
  readonly row: SourceRow;
  readonly timeZone: string;
  readonly hour12: boolean;
}) {
  const locale = useLocale();
  const threads = row.view === "thread" ? 0 : groupSources(row.items, "thread", "cost").length;
  const session = row.view === "thread" && row.thread === null;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
      {row.project !== null ? (
        <span className="inline-flex min-w-0 items-center gap-1">
          <FolderIcon aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{row.project}</span>
        </span>
      ) : null}
      {row.app !== null && row.app !== row.label ? (
        <span className="truncate">{row.app}</span>
      ) : null}
      {session ? (
        <span className="tabular-nums">
          {formatRange(row.firstAt, row.lastAt, timeZone, hour12, locale)}
        </span>
      ) : null}
      {threads > 0 ? (
        <span className="inline-flex items-center gap-1">
          <MessagesSquareIcon aria-hidden className="size-3 shrink-0" />
          {threads === 1
            ? "1 thread or session"
            : `${formatCount(threads, locale)} threads and sessions`}
        </span>
      ) : null}
    </span>
  );
}

const PAGE = 50;

export function UsageSourceTable({
  rows,
  metric,
  loading,
  timeZone,
  hour12,
  onSelect,
}: {
  readonly rows: readonly SourceRow[];
  readonly metric: "cost" | "tokens";
  readonly loading: boolean;
  readonly timeZone: string;
  readonly hour12: boolean;
  readonly onSelect: (row: SourceRow) => void;
}) {
  const locale = useLocale();
  const [shown, setShown] = useState(PAGE);
  const value = (row: SourceRow) => (metric === "tokens" ? row.totalTokens : row.costUsd);
  const total = rows.reduce((sum, row) => sum + value(row), 0);
  const peak = rows.reduce((max, row) => Math.max(max, value(row)), 0);
  const visible = rows.slice(0, shown);
  return (
    <div className="flex flex-col gap-2">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-right text-xs text-muted-foreground">
            <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
            <th className="w-full py-2 text-left font-normal">
              {rows[0]?.view === "app" ? "App" : rows[0]?.view === "project" ? "Project" : "Thread"}
            </th>
            <th className="py-2 pl-6 font-normal">Cost</th>
            <th className="hidden py-2 pl-6 font-normal sm:table-cell">Share</th>
            <th className="py-2 pr-2 pl-6 font-normal">Tokens</th>
          </tr>
        </thead>
        <tbody>
          {visible.length === 0 ? (
            <tr>
              <td colSpan={5} className="py-6 text-center text-muted-foreground">
                No activity in this window.
              </td>
            </tr>
          ) : (
            visible.map((row, index) => (
              <tr
                key={row.key}
                className={cn(
                  "relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50",
                  loading && "opacity-40 transition-opacity delay-150",
                )}
              >
                <td className="py-2.5 pr-3 pl-2 align-top text-left text-xs">{index + 1}</td>
                <td className="max-w-0 py-2.5 text-left whitespace-normal">
                  <button
                    type="button"
                    onClick={() => onSelect(row)}
                    className="flex w-full min-w-0 items-center gap-2 text-left text-foreground outline-none after:absolute after:inset-0"
                  >
                    <span className="flex shrink-0 items-center gap-1">
                      {row.subscriptions.map((subscription) => (
                        <SubscriptionMark key={subscription} subscription={subscription} />
                      ))}
                    </span>
                    <span className="truncate">{row.label}</span>
                  </button>
                  <div className="mt-0.5">
                    <RowFacts row={row} timeZone={timeZone} hour12={hour12} />
                  </div>
                  {value(row) > 0 && peak > 0 ? (
                    <div aria-hidden className="mt-1.5 h-0.5 max-w-48">
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `max(0.5rem, ${(value(row) / peak) * 100}%)`,
                          backgroundColor: SUBSCRIPTION_COLORS[row.subscriptions[0] ?? "other"],
                        }}
                      />
                    </div>
                  ) : null}
                </td>
                <td className="py-2.5 pl-6 align-top text-foreground">
                  {row.unpricedRecords >= row.records ? (
                    <span className="text-muted-foreground">Unpriced</span>
                  ) : (
                    formatUsd(row.costUsd, locale)
                  )}
                </td>
                <td className="hidden py-2.5 pl-6 align-top sm:table-cell">
                  {total > 0 ? formatPercent(value(row) / total) : ""}
                </td>
                <td className="py-2.5 pr-2 pl-6 align-top">{formatTokens(row.totalTokens)}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
      {rows.length > shown ? (
        <Button
          variant="ghost"
          size="sm"
          className="self-start"
          onClick={() => setShown(rows.length)}
        >
          Show all {formatCount(rows.length, locale)}
        </Button>
      ) : null}
    </div>
  );
}

export function UsageSourceDialog({
  row,
  metric,
  timeZone,
  hour12,
  canGoBack,
  onBack,
  onSelect,
  onClose,
}: {
  readonly row: SourceRow;
  readonly metric: "cost" | "tokens";
  readonly timeZone: string;
  readonly hour12: boolean;
  readonly canGoBack: boolean;
  readonly onBack: () => void;
  readonly onSelect: (row: SourceRow) => void;
  readonly onClose: () => void;
}) {
  const locale = useLocale();
  const inputTokens =
    row.tokens.uncachedInputTokens + row.tokens.cachedInputTokens + row.tokens.cacheCreationTokens;
  const costUnknown = row.unpricedRecords >= row.records;
  const stats = [
    { label: "Cost", value: costUnknown ? "Unpriced" : formatUsd(row.costUsd, locale) },
    { label: "Tokens", value: formatTokens(row.totalTokens) },
    { label: "Requests", value: formatCount(row.records, locale) },
    ...(inputTokens > 0
      ? [{ label: "Cache hit", value: formatPercent(row.tokens.cachedInputTokens / inputTokens) }]
      : []),
  ];
  // A thread lists the threads it delegated to, each on its own row; a group lists its threads.
  const children =
    row.view !== "thread"
      ? groupSources(row.items, "thread", metric)
      : new Set(row.items.map((item) => item.threadId ?? item.key)).size > 1
        ? childThreads(row, metric)
        : [];
  const subscriptionSegments = row.subscriptions.map((subscription) => ({
    label: SUBSCRIPTION_LABELS[subscription],
    value: row.items
      .filter((item) => item.subscription === subscription)
      .reduce((sum, item) => sum + (metric === "tokens" ? itemTotalTokens(item) : item.costUsd), 0),
    color: SUBSCRIPTION_COLORS[subscription],
  }));
  const kind = row.view === "app" ? "App" : row.view === "project" ? "Project" : null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <div className="flex min-w-0 items-center gap-2">
            {canGoBack ? (
              <Button variant="ghost" size="icon-sm" aria-label="Back" onClick={onBack}>
                <ChevronLeftIcon />
              </Button>
            ) : null}
            <span className="flex shrink-0 items-center gap-1">
              {row.subscriptions.map((subscription) => (
                <SubscriptionMark
                  key={subscription}
                  subscription={subscription}
                  className="size-4"
                />
              ))}
            </span>
            <DialogTitle>{row.label}</DialogTitle>
          </div>
          <DialogDescription render={<div />} className="flex flex-col gap-1">
            {kind !== null ? (
              <span>{kind}</span>
            ) : (
              <RowFacts row={row} timeZone={timeZone} hour12={hour12} />
            )}
            {row.view === "thread" && row.thread === null ? null : (
              <span className="text-xs tabular-nums">
                {formatRange(row.firstAt, row.lastAt, timeZone, hour12, locale)}
              </span>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-8">
            <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4">
              {stats.map((stat) => (
                <div key={stat.label} className="flex min-w-0 flex-col gap-0.5">
                  <dt className="text-xs text-muted-foreground">{stat.label}</dt>
                  <dd className="text-2xl font-semibold text-foreground tabular-nums">
                    {stat.value}
                  </dd>
                </div>
              ))}
            </dl>

            <div className="grid gap-x-10 gap-y-8 sm:grid-cols-2">
              <UsageShareBar
                label="Tokens by type"
                segments={tokenTypeSegments(row.tokens)}
                format={formatTokens}
              />
              {subscriptionSegments.length > 1 ? (
                <UsageShareBar
                  label={metric === "tokens" ? "Tokens by subscription" : "Cost by subscription"}
                  segments={subscriptionSegments}
                  format={(value: number) =>
                    metric === "tokens" ? formatTokens(value) : formatUsd(value, locale)
                  }
                />
              ) : null}
            </div>

            <section className="flex flex-col gap-2">
              <h3 className="text-sm font-medium text-foreground">Models</h3>
              <table className="w-full text-sm">
                <tbody>
                  {row.models.map((model) => (
                    <tr
                      key={`${model.model}\u0000${model.effort ?? ""}`}
                      className="border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums"
                    >
                      <td className="w-full py-2 pl-1 text-left whitespace-normal text-foreground">
                        {model.model}
                        {model.effort === undefined ? null : (
                          <span className="ml-2 text-xs text-muted-foreground capitalize">
                            {model.effort}
                          </span>
                        )}
                      </td>
                      <td className="py-2 pl-6 text-foreground">
                        {formatUsd(model.costUsd, locale)}
                      </td>
                      <td className="py-2 pr-1 pl-6">{formatTokens(model.totalTokens)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            {children.length > 0 ? (
              <section className="flex flex-col gap-2">
                <h3 className="text-sm font-medium text-foreground">
                  {row.view === "thread"
                    ? "This thread and the threads it started"
                    : "Threads and sessions"}
                </h3>
                <UsageSourceTable
                  rows={children}
                  metric={metric}
                  loading={false}
                  timeZone={timeZone}
                  hour12={hour12}
                  onSelect={onSelect}
                />
              </section>
            ) : null}
          </div>
        </DialogPanel>
        {row.thread !== null ? (
          <DialogFooter variant="bare">
            <Button
              render={
                <Link
                  to="/$environmentId/$threadId"
                  params={{
                    environmentId: row.thread.environmentId,
                    threadId: row.thread.threadId,
                  }}
                />
              }
            >
              Open thread
            </Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

/** Each thread under a root on its own row, the root first among equals. */
function childThreads(row: SourceRow, metric: "cost" | "tokens"): readonly SourceRow[] {
  const byThread = new Map<string, SourceRow["items"][number][]>();
  for (const item of row.items) {
    const key = item.threadId ?? item.key;
    const group = byThread.get(key);
    if (group === undefined) byThread.set(key, [item]);
    else group.push(item);
  }
  return [...byThread.values()]
    .map((items) => {
      const own = items.map(({ rootThreadId: _root, rootThreadTitle: _title, ...item }) => item);
      return groupSources(own, "thread", metric)[0]!;
    })
    .toSorted((a, b) =>
      metric === "cost" ? b.costUsd - a.costUsd : b.totalTokens - a.totalTokens,
    );
}
