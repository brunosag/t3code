// oxlint-disable effecttsgo/global-date -- usage items are bucketed by wall-clock dates.
// oxlint-disable effecttsgo/node-builtin-import -- reads session files from disk by path.
// A transcript's first lines name its folder and origin; reading 64 KB is far cheaper than parsing it.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  UsageItem,
  UsageProviderKind,
  UsageSubscription,
  UsageTokenTotals,
} from "@t3tools/contracts/usage";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { hubSubscription, parseHubSessionId } from "./hubUsage.ts";

/** One session's usage in the window, on one subscription. */
export interface SessionUsage {
  readonly provider: UsageProviderKind;
  readonly sessionId: string;
  readonly subscription: UsageSubscription;
  readonly filePath: string;
  readonly totals: { -readonly [K in keyof UsageTokenTotals]: number };
  costUsd: number;
  records: number;
  unpricedRecords: number;
  firstMs: number;
  lastMs: number;
  /** By model and effort. */
  readonly models: Map<
    string,
    { readonly model: string; readonly effort?: string; costUsd: number; totalTokens: number }
  >;
}

/** Which plan paid: the harness's own login, or for Pi and the hub, the provider each request named. */
export function usageSubscription(record: UsageRecord): UsageSubscription {
  switch (record.provider) {
    case "claude":
      return "claude";
    case "codex":
      return "chatgpt";
    case "antigravity":
      return "google";
    case "hub":
      return hubSubscription(parseHubSessionId(record.sessionId).upstream);
    case "pi": {
      const provider = record.model.slice(0, record.model.indexOf("/"));
      if (provider === "anthropic") return "claude";
      if (provider.startsWith("openai")) return "chatgpt";
      if (provider.startsWith("google")) return "google";
      return "other";
    }
    default:
      return "other";
  }
}

interface ThreadEntry {
  readonly threadId: string;
  readonly title: string;
  readonly rootThreadId: string | null;
  readonly rootThreadTitle: string | null;
  readonly project: string | null;
  readonly projectPath: string | null;
}

const THREAD_INDEX_TTL_MS = 60_000;

/** T3 threads by the provider-native session they ran (Claude session, Codex thread, conversation). */
export const makeThreadIndex = Effect.gen(function* () {
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  let cached: { readonly atMs: number; readonly index: ReadonlyMap<string, ThreadEntry> } | null =
    null;
  return Effect.fn("UsageItems.threadIndex")(function* (nowMs: number) {
    if (sql === undefined) return new Map<string, ThreadEntry>();
    if (cached !== null && nowMs - cached.atMs < THREAD_INDEX_TTL_MS) return cached.index;
    const rows = yield* sql<{
      readonly nativeId: string;
      readonly threadId: string;
      readonly title: string;
      readonly rootThreadId: string | null;
      readonly rootTitle: string | null;
      readonly projectTitle: string | null;
      readonly workspaceRoot: string | null;
    }>`
      SELECT
        json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') AS "nativeId",
        t.thread_id AS "threadId",
        t.title AS "title",
        json_extract(t.payload_json, '$.lineage.rootThreadId') AS "rootThreadId",
        r.title AS "rootTitle",
        p.title AS "projectTitle",
        p.workspace_root AS "workspaceRoot"
      FROM orchestration_v2_projection_provider_threads pt
      JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
      LEFT JOIN orchestration_v2_projection_threads r
        ON r.thread_id = json_extract(t.payload_json, '$.lineage.rootThreadId')
      LEFT JOIN projection_projects p ON p.project_id = t.project_id
      WHERE json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL
    `.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("usage breakdown could not read T3 threads", { cause }).pipe(
          Effect.as([]),
        ),
      ),
    );
    const index = new Map<string, ThreadEntry>();
    for (const row of rows) {
      const root = row.rootThreadId && row.rootThreadId !== row.threadId ? row.rootThreadId : null;
      index.set(row.nativeId, {
        threadId: row.threadId,
        title: row.title,
        rootThreadId: root,
        rootThreadTitle: root === null ? null : row.rootTitle,
        project: row.projectTitle,
        projectPath: row.workspaceRoot,
      });
    }
    cached = { atMs: nowMs, index };
    return index;
  });
});

interface Origin {
  readonly cwd: string | null;
  readonly app: string | null;
}

const HEAD_BYTES = 64 * 1024;
const origins = new Map<string, Promise<Origin>>();

const field = (head: string, name: string) => {
  const match = new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(head);
  if (match === null) return null;
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return null;
  }
};

const CODEX_ORIGINATORS: Readonly<Record<string, string>> = {
  codex_exec: "Codex exec",
  codex_cli_rs: "Codex CLI",
  codex_vscode: "Codex in VS Code",
};

/** The folder and launcher a session outside T3 names in its first lines. */
function readOrigin(provider: UsageProviderKind, filePath: string): Promise<Origin> {
  const key = `${provider}\u0000${filePath}`;
  let origin = origins.get(key);
  if (origin === undefined) {
    origin = (async () => {
      if (filePath === "" || (provider !== "claude" && provider !== "codex" && provider !== "pi")) {
        return { cwd: null, app: null };
      }
      try {
        const handle = await NodeFSP.open(filePath, "r");
        try {
          const buffer = Buffer.alloc(HEAD_BYTES);
          const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
          const head = buffer.toString("utf8", 0, bytesRead);
          const cwd = field(head, "cwd");
          if (provider === "codex") {
            const originator = field(head, "originator");
            return {
              cwd,
              app: originator === null ? null : (CODEX_ORIGINATORS[originator] ?? null),
            };
          }
          if (provider === "claude") {
            const entrypoint = field(head, "entrypoint");
            return { cwd, app: entrypoint?.startsWith("sdk") ? "Claude Agent SDK" : null };
          }
          return { cwd, app: null };
        } finally {
          await handle.close();
        }
      } catch {
        return { cwd: null, app: null };
      }
    })();
    origins.set(key, origin);
  }
  return origin;
}

const PROVIDER_APPS: Partial<Record<UsageProviderKind, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  antigravity: "Antigravity",
  grok: "Grok",
  cursor: "Grok Build",
  opencode: "OpenCode",
  muse: "Muse Code",
};

/** The hub log names each app; a bare key name (`tutor-research`) reads as words. */
export function hubClientLabel(client: string): string {
  if (/[A-Z ]/.test(client)) return client;
  const words = client.replace(/[-_]+/g, " ").trim();
  return words === "" ? "Unknown app" : words[0]!.toUpperCase() + words.slice(1);
}

/** An app's own log names its sessions (a research stage, a kind of call); ids and days read as the app. */
export function hubSessionLabel(sessionId: string): string {
  const { client, session } = parseHubSessionId(sessionId);
  const named = session !== "" && !/^(?:[0-9a-f-]{20,}|\d{4}-\d{2}-\d{2})$/i.test(session);
  return named ? session : hubClientLabel(client);
}

const roundUsd = (value: number) => Math.round(value * 1e6) / 1e6;

/** A worktree counts as its project, and T3's scratch folders as one place. */
export function projectFromCwd(cwd: string): string {
  const worktree = /\/worktrees\/([^/]+)\/[^/]+/.exec(cwd);
  if (worktree !== null) return worktree[1]!;
  if (/\/\.t3\/scratch(?:\/|$)/.test(cwd)) return "Scratch";
  return NodePath.basename(cwd) || cwd;
}

async function usageItem(
  session: SessionUsage,
  threads: ReadonlyMap<string, ThreadEntry>,
): Promise<UsageItem> {
  const common = {
    provider: session.provider,
    subscription: session.subscription,
    key: `${session.provider}:${session.sessionId}:${session.subscription}`,
    totals: { ...session.totals },
    costUsd: roundUsd(session.costUsd),
    records: session.records,
    unpricedRecords: session.unpricedRecords,
    firstAt: new Date(session.firstMs).toISOString(),
    lastAt: new Date(session.lastMs).toISOString(),
    models: [...session.models.values()]
      .map(({ model, effort, ...totals }) => ({
        model,
        ...(effort === undefined ? {} : { effort }),
        costUsd: roundUsd(totals.costUsd),
        totalTokens: totals.totalTokens,
      }))
      .toSorted((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens),
  };
  if (session.provider === "hub") {
    const app = hubClientLabel(parseHubSessionId(session.sessionId).client);
    return {
      ...common,
      app,
      label: hubSessionLabel(session.sessionId),
      project: null,
      projectPath: null,
    };
  }
  const thread = threads.get(session.sessionId);
  if (thread !== undefined) {
    return {
      ...common,
      app: "T3",
      label: thread.title || "Untitled thread",
      project: thread.project || null,
      projectPath: thread.projectPath || null,
      threadId: thread.threadId,
      ...(thread.rootThreadId === null ? {} : { rootThreadId: thread.rootThreadId }),
      ...(thread.rootThreadTitle ? { rootThreadTitle: thread.rootThreadTitle } : {}),
    };
  }
  const origin = await readOrigin(session.provider, session.filePath);
  const app = origin.app ?? PROVIDER_APPS[session.provider] ?? session.provider;
  const project = origin.cwd === null ? null : projectFromCwd(origin.cwd);
  return {
    ...common,
    app,
    label: project === null ? app : `${app} in ${project}`,
    project,
    projectPath: origin.cwd,
  };
}

/** Rows for the breakdown: T3 threads by title and project, everything else by app and folder. */
export const buildUsageItems = Effect.fn("UsageItems.build")(function* (
  sessions: readonly SessionUsage[],
  threads: ReadonlyMap<string, ThreadEntry>,
) {
  return yield* Effect.forEach(
    sessions,
    (session) => Effect.promise(() => usageItem(session, threads)),
    { concurrency: 16 },
  );
});
