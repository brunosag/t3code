// @effect-diagnostics globalDate:off
import type { UsageSubscription } from "@t3tools/contracts";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";

import { antigravityRateModel } from "../provider/Drivers/antigravityUsageReader.ts";

/**
 * A CLIProxyAPI hub's request log: one JSON line per request, as `hub-usage` (the user's config
 * repo, `vps/hub-usage`) drains the hub's usage queue into `<dir>/YYYY-MM.jsonl`. Each line names
 * the calling app (`app`, or `client`, its key's name) and the upstream provider. Claude Code's own calls
 * are skipped: its transcripts already count them, with more detail.
 */
export const HUB_USAGE_DIR_ENV = "T3CODE_HUB_USAGE_DIR";
export const DEFAULT_HUB_USAGE_DIR = "~/.local/share/cliproxy/usage";

const SEPARATOR = "/";

/** Hub records carry their app and upstream provider in the session id: `app/provider/session`. */
export function parseHubSessionId(sessionId: string): {
  readonly client: string;
  readonly upstream: string;
  readonly session: string;
} {
  const [client = "", upstream = "", ...rest] = sessionId.split(SEPARATOR);
  return { client, upstream, session: rest.join(SEPARATOR) };
}

export function hubSubscription(upstream: string): UsageSubscription {
  if (upstream === "claude") return "claude";
  if (upstream === "codex") return "chatgpt";
  if (upstream === "antigravity" || upstream === "gemini" || upstream === "gemini-cli") {
    return "google";
  }
  return "other";
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function parseHubRecord(parsed: unknown): readonly UsageRecord[] {
  if (typeof parsed !== "object" || parsed === null) return [];
  const line = parsed as Record<string, unknown>;
  const client = text(line["client"]);
  const userAgent = text(line["user_agent"]);
  if (client === "" || (client === "client" && userAgent.startsWith("claude-cli/"))) return [];
  const app = (text(line["app"]) || client).replaceAll(SEPARATOR, " ");
  const timestampMs = parseTimestampMs(line["timestamp"]);
  const model = text(line["model"]);
  if (timestampMs === null || model === "" || model === "unknown") return [];

  const breakdown = line["token_breakdown"] as
    | {
        readonly input?: Record<string, unknown>;
        readonly output?: Record<string, unknown>;
      }
    | undefined;
  const tokens = (line["tokens"] ?? {}) as Record<string, unknown>;
  const outputTokens = tokenCount(breakdown?.output?.["total_tokens"] ?? tokens["output_tokens"]);
  const totals =
    breakdown?.input !== undefined
      ? {
          uncachedInputTokens: tokenCount(breakdown.input["uncached_tokens"]),
          cachedInputTokens: tokenCount(breakdown.input["cache_read_tokens"]),
          cacheCreationTokens: tokenCount(breakdown.input["cache_write_tokens"]),
          outputTokens,
          reasoningTokens: Math.min(
            outputTokens,
            tokenCount(breakdown.output?.["reasoning_tokens"]),
          ),
        }
      : {
          uncachedInputTokens: Math.max(
            0,
            tokenCount(tokens["input_tokens"]) - tokenCount(tokens["cache_read_tokens"]),
          ),
          cachedInputTokens: tokenCount(tokens["cache_read_tokens"]),
          cacheCreationTokens: tokenCount(tokens["cache_creation_tokens"]),
          outputTokens,
          reasoningTokens: Math.min(outputTokens, tokenCount(tokens["reasoning_tokens"])),
        };
  if (totalTokens(totals) === 0) return [];

  const upstream = text(line["provider"]) || "unknown";
  // Requests without a client session group per app and day.
  const session = text(line["session_id"]) || new Date(timestampMs).toISOString().slice(0, 10);
  const requestId = text(line["execution_id"]) || text(line["request_id"]);
  // An app's own log may carry the cost its SDK reported, which covers tokens the log leaves out.
  const reportedCostUsd =
    typeof line["cost_usd"] === "number" && line["cost_usd"] > 0 ? line["cost_usd"] : null;
  // The hub names Gemini with its effort: `gemini-4-neon-xhigh`, `gemini-4-neon-xhigh(low)`.
  const rateModel =
    upstream === "antigravity"
      ? antigravityRateModel(model.replace(/\([^)]*\)$/, "").replace(/-x?(?:high|low)$/, ""))
      : model;
  return [
    {
      provider: "hub",
      timestampMs,
      model,
      ...(rateModel === model ? {} : { rateModel }),
      sessionId: [app, upstream, session].join(SEPARATOR),
      totals,
      reportedCostUsd,
      speed: "standard",
      dedupeKey: requestId === "" ? null : `hub:${requestId}`,
    },
  ];
}

export const hubUsageFormat: TranscriptUsageFormat<void> = {
  selectFields: {
    app: true,
    client: true,
    user_agent: true,
    timestamp: true,
    model: true,
    provider: true,
    session_id: true,
    execution_id: true,
    request_id: true,
    tokens: true,
    token_breakdown: true,
    cost_usd: true,
  },
  usageMarkers: ['"client"'],
  parseLine: (line) => {
    try {
      return parseHubRecord(JSON.parse(line));
    } catch {
      return [];
    }
  },
  parseProjected: parseHubRecord,
};
