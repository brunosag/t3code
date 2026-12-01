import {
  ProviderDriverKind,
  UsageLimitSourceError,
  type ProviderConsumeResetCreditResult,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceConfig,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import { codexPlanLabel } from "../provider/CodexProvider.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import {
  claudeClaimOutcome,
  claudeResetClaim,
  claudeResetClaimUrl,
  claudeResetCreditFailure,
  claudeResetCreditsToContract,
  decodeClaudeClaimResponse,
  liveClaudeGrants,
} from "../provider/claudeResetCredits.ts";
import { claudeUsageResponseToLimits } from "../provider/claudeUsageLimits.ts";
import {
  antigravityAccountFingerprint,
  antigravitySummaryWindows,
  antigravityUserAgent,
} from "../provider/antigravityUsageLimits.ts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

/** A hub with its management key already read from wherever the setting keeps it. */
export interface CliproxyHub {
  readonly url: UsageLimitSourceConfig["url"];
  readonly managementKey: string;
  /** The newest Claude Code version a Claude instance here reported. */
  readonly claudeVersion?: string | undefined;
}

// Claude offers reset grants only to a recent Claude Code; this covers reads before any instance reports.
const FALLBACK_CLAUDE_VERSION = "2.1.321";

const AuthFile = Schema.Struct({
  id: Schema.String,
  auth_index: Schema.String,
  provider: Schema.String,
  email: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  status_message: Schema.optional(Schema.String),
  // Unknown so an odd hand-edited value cannot break the Limits view.
  priority: Schema.optional(Schema.Unknown),
  project_id: Schema.optional(Schema.String),
  model_quotas: Schema.optional(Schema.Unknown),
  cooldowns: Schema.optional(Schema.Unknown),
  id_token: Schema.optional(
    Schema.Struct({
      chatgpt_account_id: Schema.optional(Schema.String),
      chatgpt_plan_type: Schema.optional(Schema.String),
      plan_type: Schema.optional(Schema.String),
    }),
  ),
});
const AuthFiles = Schema.Struct({ files: Schema.Array(AuthFile) });
// Decoded apart from AuthFiles so a cooldown shape change cannot break the Limits view.
const AuthFileCooldowns = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      disabled: Schema.optional(Schema.Boolean),
      cooldowns: Schema.optional(
        Schema.NullOr(
          Schema.Array(
            Schema.Struct({
              scope: Schema.String,
              model_key: Schema.optional(Schema.String),
              retry_at: Schema.String,
            }),
          ),
        ),
      ),
    }),
  ),
});
const AuthFileModels = Schema.Struct({
  models: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const ApiResponse = Schema.Struct({ status_code: Schema.Number, body: Schema.String });
const CodexWindow = Schema.Struct({
  used_percent: Schema.Number,
  reset_at: Schema.optional(Schema.NullOr(Schema.Number)),
  limit_window_seconds: Schema.optional(Schema.Number),
});
const CodexUsage = Schema.Struct({
  plan_type: Schema.optional(Schema.String),
  rate_limit: Schema.NullOr(
    Schema.Struct({
      primary_window: Schema.optional(Schema.NullOr(CodexWindow)),
      secondary_window: Schema.optional(Schema.NullOr(CodexWindow)),
    }),
  ),
});
const OPTIONAL_HUB_CALL_TIMEOUT = "2 seconds";
// The usage endpoint can report a window without a utilization, as the CLI's own schema allows.
const ClaudeWindow = Schema.Struct({
  utilization: Schema.NullOr(Schema.Number),
  resets_at: Schema.NullOr(Schema.String),
});
const ClaudeUsage = Schema.Struct({
  cedar_ember: Schema.optional(Schema.NullOr(Schema.Unknown)),
  five_hour: Schema.optional(Schema.NullOr(ClaudeWindow)),
  seven_day: Schema.optional(Schema.NullOr(ClaudeWindow)),
  spend: Schema.optional(Schema.Unknown),
  extra_usage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        is_enabled: Schema.Boolean,
        monthly_limit: Schema.NullOr(Schema.Number),
        used_credits: Schema.NullOr(Schema.Number),
        utilization: Schema.NullOr(Schema.Number),
      }),
    ),
  ),
  limits: Schema.optional(
    Schema.Array(
      Schema.Struct({
        kind: Schema.String,
        percent: Schema.optional(Schema.NullOr(Schema.Number)),
        resets_at: Schema.optional(Schema.NullOr(Schema.String)),
        scope: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              model: Schema.optional(Schema.NullOr(Schema.Struct({ display_name: Schema.String }))),
            }),
          ),
        ),
      }),
    ),
  ),
});
const ClaudeProfile = Schema.Struct({
  organization: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        uuid: Schema.optional(Schema.String),
        rate_limit_tier: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});
type HubPlan = { readonly plan: string; readonly capacity?: number };
// Max quotas are multiples of Pro's; pooled meters weight accounts by them.
const CLAUDE_TIERS: Record<string, HubPlan> = {
  default_claude_ai: { plan: "Claude Pro", capacity: 1 },
  default_claude_max_5x: { plan: "Claude Max 5x", capacity: 5 },
  default_claude_max_20x: { plan: "Claude Max 20x", capacity: 20 },
};
// Google's two Ultra plans give 5 and 20 times Pro's Antigravity limits.
const ANTIGRAVITY_TIERS: Record<string, HubPlan> = {
  "g1-pro-tier": { plan: "Google AI Pro", capacity: 1 },
  "g1-ultra-lite-tier": { plan: "Google AI Ultra 5x", capacity: 5 },
  "g1-ultra-tier": { plan: "Google AI Ultra 20x", capacity: 20 },
};
const decodeCodeAssist = Schema.decodeUnknownEffect(
  Schema.Struct({
    paidTier: Schema.optional(
      Schema.Struct({ id: Schema.String, name: Schema.optional(Schema.String) }),
    ),
  }),
);
const CreditList = Schema.Struct({
  credits: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      reset_type: Schema.String,
      expires_at: Schema.String,
    }),
  ),
});

const decodeAuthFiles = Schema.decodeUnknownEffect(AuthFiles);
const authPriority = (account: AuthFile) =>
  typeof account.priority === "number" && Number.isSafeInteger(account.priority)
    ? account.priority
    : 0;
const decodeAuthFileCooldowns = Schema.decodeUnknownEffect(AuthFileCooldowns);
const decodeAuthFileModels = Schema.decodeUnknownEffect(AuthFileModels);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeApiResponse = Schema.decodeUnknownEffect(ApiResponse);
const decodeCreditList = Schema.decodeUnknownEffect(Schema.fromJsonString(CreditList));
const decodeClaudeUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeUsage));
const decodeClaudeProfile = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeProfile));
const decodeCodexUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(CodexUsage));
const GROK_USAGE_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const GrokUsageResponse = Schema.Struct({
  config: Schema.optional(
    Schema.Struct({
      creditUsagePercent: Schema.optional(Schema.Number),
      currentPeriod: Schema.optional(
        Schema.Struct({
          type: Schema.optional(Schema.String),
          start: Schema.optional(Schema.Unknown),
          end: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});

function parsePeriodBoundary(value: string | undefined) {
  if (
    !value ||
    value !== value.trim() ||
    !/^(?:\d{4}|[+-]\d{6})-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?|24:00(?::00(?:\.0+)?)?)(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value,
    )
  ) {
    return Number.NaN;
  }
  // Date parsing can normalize impossible calendar dates instead of rejecting them.
  const datePart = value.slice(0, value.indexOf("T"));
  const date = DateTime.make(`${datePart}T00:00:00.000Z`);
  if (Option.isNone(date)) return Number.NaN;
  const parts = DateTime.toPartsUtc(date.value);
  if (parts.month !== Number(datePart.slice(-5, -3)) || parts.day !== Number(datePart.slice(-2))) {
    return Number.NaN;
  }
  return Date.parse(value);
}

function grokUsageResponseToLimits(response: typeof GrokUsageResponse.Type, checkedAt: string) {
  const period = response.config?.currentPeriod;
  const periodType = period?.type?.replace(/^USAGE_PERIOD_TYPE_/, "");
  const kind = periodType === "WEEKLY" ? "weekly" : periodType === "MONTHLY" ? "monthly" : "other";
  const start = typeof period?.start === "string" ? parsePeriodBoundary(period.start) : NaN;
  const end = parsePeriodBoundary(period?.end);
  const windowDurationMins = Math.round((end - start) / 60_000);
  let usedPercent = response.config?.creditUsagePercent;
  if (usedPercent === undefined && (kind === "weekly" || kind === "monthly") && start < end) {
    // Grok omits a zero percentage while retaining the complete subscription period.
    usedPercent = 0;
  }
  if (usedPercent === undefined || !Number.isFinite(usedPercent)) {
    return makeUsageLimits({ checkedAt, windows: [] });
  }
  const reset = period?.end ? DateTime.make(period.end) : Option.none();
  const window: ServerProviderUsageWindow = {
    id: "subscription",
    kind,
    label: kind === "weekly" ? "Weekly" : kind === "monthly" ? "Monthly" : "Subscription",
    usedPercent: clampPercent(usedPercent),
    ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
    ...(windowDurationMins > 0 ? { windowDurationMins } : {}),
  };
  return makeUsageLimits({ checkedAt, windows: [window] });
}

const decodeGrokUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(GrokUsageResponse));
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isUsageLimitSourceError = Schema.is(UsageLimitSourceError);

// Extra CAs can fix untrusted chains; expiry/hostname failures report codes only.
const UNTRUSTED_CERTIFICATE_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

// fetch wraps Node error codes in generic TypeErrors.
const nodeErrorCode = (cause: unknown) => {
  for (let error = cause, depth = 0; error instanceof Error && depth < 3; depth += 1) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)) return code;
    error = error.cause;
  }
  return undefined;
};

// Hub responses can contain credentials; expose only failure kind, HTTP status or Node code.
const describeManagementFailure = (error: unknown) => {
  if (Cause.isTimeoutError(error)) return "The hub did not answer within 15 seconds.";
  if (HttpClientError.isHttpClientError(error)) {
    const reason = error.reason;
    if (reason._tag === "StatusCodeError") {
      return `The hub answered with HTTP ${reason.response.status}.`;
    }
    const code = reason._tag === "TransportError" ? nodeErrorCode(reason.cause) : undefined;
    if (code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)) {
      return `The hub's TLS certificate is not trusted (${code}). If it comes from a private CA, add that CA to NODE_EXTRA_CA_CERTS.`;
    }
    if (code !== undefined) return `The hub request failed (${code}).`;
  }
  return "The hub management request failed.";
};
const decodeConsumeResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Literals(["reset", "nothing_to_reset", "no_credit", "already_redeemed"]),
    }),
  ),
);

const CODEX_BASE = "https://chatgpt.com/backend-api/wham";
const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1";
const CLAUDE_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const CREDIT_URL = `${CODEX_BASE}/rate-limit-reset-credits`;

const CREDIT_REDEEM_NAMESPACE = new Uint8Array([
  0x6f, 0x1c, 0x2a, 0x9e, 0x2d, 0x4b, 0x4c, 0x1e, 0x9a, 0x7f, 0x3b, 0x8d, 0x5e, 0x0c, 0x1a, 0x42,
]);

// UUIDv5 per account and credit also deduplicates retries across T3 environments.
const creditRedeemRequestId = Effect.fn("CliproxyApi.creditRedeemRequestId")(function* (
  accountId: string,
  creditId: string,
) {
  const digest = yield* Digest.Digest;
  const name = new TextEncoder().encode(`${accountId}:${creditId}`);
  const input = new Uint8Array(CREDIT_REDEEM_NAMESPACE.length + name.length);
  input.set(CREDIT_REDEEM_NAMESPACE);
  input.set(name, CREDIT_REDEEM_NAMESPACE.length);
  const bytes = (yield* digest.digest(Digest.sha1, input).pipe(Effect.orDie)).slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Hex.encode(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
});

type AuthFile = typeof AuthFile.Type;
/** Sends one upstream request with the account's token, as GET or as a JSON POST of `data`. */
type HubCall = (
  url: string,
  data?: unknown,
) => Effect.Effect<string, UsageLimitSourceError | Schema.SchemaError>;
type HubReading = Omit<UsageLimitSourceAccount, "id" | "driver">;
interface HubProvider {
  readonly driver: ProviderDriverKind;
  readonly header: (
    account: AuthFile,
    platform: NodeJS.Platform,
    architecture: NodeJS.Architecture,
    hub: CliproxyHub,
  ) => Record<string, string>;
  readonly read: (input: {
    readonly account: AuthFile;
    readonly call: HubCall;
    readonly checkedAt: string;
    readonly plans: Map<string, HubPlan>;
    readonly cache: AccountCache;
  }) => Effect.Effect<HubReading, UsageLimitSourceError | Schema.SchemaError, Digest.Digest>;
}

const listedIdentity = (account: AuthFile) => ({
  ...(account.email ? { email: account.email } : {}),
  ...(account.id_token?.chatgpt_account_id?.trim()
    ? { workspaceId: account.id_token.chatgpt_account_id.trim() }
    : {}),
});

const credits = Effect.fn("CliproxyApi.credits")(function* (call: HubCall) {
  const response = yield* decodeCreditList(yield* call(CREDIT_URL));
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  return response.credits
    .filter(
      (credit) =>
        credit.reset_type === "codex_rate_limits" &&
        credit.status === "available" &&
        Date.parse(credit.expires_at) > now,
    )
    .toSorted((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at));
});

const CODEX_HUB: HubProvider = {
  driver: ProviderDriverKind.make("codex"),
  header: (account) => ({
    Authorization: "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "OpenAI-Beta": "codex-1",
    Originator: "Codex Desktop",
    ...(account.id_token?.chatgpt_account_id
      ? { "Chatgpt-Account-Id": account.id_token.chatgpt_account_id }
      : {}),
  }),
  read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
    const [usage, available] = yield* Effect.all(
      [
        call(`${CODEX_BASE}/usage`).pipe(Effect.flatMap(decodeCodexUsage)),
        credits(call).pipe(
          Effect.timeoutOption(OPTIONAL_HUB_CALL_TIMEOUT),
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        ),
      ],
      { concurrency: 2 },
    );
    const toWindow = (window: typeof CodexWindow.Type | null | undefined) =>
      window
        ? {
            usedPercent: window.used_percent,
            resetsAt: window.reset_at ?? null,
            ...(window.limit_window_seconds === undefined
              ? {}
              : { windowDurationMins: window.limit_window_seconds / 60 }),
          }
        : null;
    const next = available?.[0];
    const planType =
      usage.plan_type ?? account.id_token?.plan_type ?? account.id_token?.chatgpt_plan_type;
    return {
      ...listedIdentity(account),
      plan: codexPlanLabel(planType),
      usageLimits: {
        ...codexRateLimitsToLimits({
          checkedAt,
          snapshot: {
            planType: planType ?? null,
            primary: toWindow(usage.rate_limit?.primary_window),
            secondary: toWindow(usage.rate_limit?.secondary_window),
          },
        }),
        ...(available
          ? {
              resetCredits: {
                availableCount: available.length,
                ...(next
                  ? {
                      nextCreditId: next.id,
                      nextExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(next.expires_at)),
                      expiries: available.map((credit) =>
                        DateTime.formatIso(DateTime.makeUnsafe(credit.expires_at)),
                      ),
                    }
                  : {}),
              },
            }
          : {}),
      },
    };
  }),
};

// Read with the hourly usage refresh, so an upgrade shows; a failed read keeps the last plan.
const claudeTier = Effect.fnUntraced(function* (
  cache: Map<string, HubPlan>,
  account: AuthFile,
  call: HubCall,
) {
  const profile = yield* decodeClaudeProfile(yield* call(CLAUDE_PROFILE_URL));
  const tier = CLAUDE_TIERS[profile.organization?.rate_limit_tier ?? ""];
  if (tier) cache.set(account.id, tier);
  return tier;
});

const HOUR_MS = 60 * 60 * 1000;
const CLAUDE_REFRESH_MS = HOUR_MS;
type AccountCache = {
  attemptedAt?: number | undefined;
  planAttemptedAt?: number | undefined;
  observedAfter?: number | undefined;
  usage?: typeof ClaudeUsage.Type | undefined;
  usageAt?: number | undefined;
  authError?: UsageLimitSourceError | undefined;
  authErrorStatus?: string | undefined;
};
const AUTH_FAILURE_DETAIL = /\(HTTP (?:401|403)\)\.$/;
const QuotaObservations = Schema.Record(
  Schema.String,
  Schema.Struct({
    observed_at: Schema.String,
    signals: Schema.Record(Schema.String, Schema.String),
  }),
);
const decodeObservations = Schema.decodeUnknownOption(QuotaObservations);
const decodeCooldowns = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      scope: Schema.String,
      reason: Schema.optional(Schema.String),
      model_key: Schema.optional(Schema.String),
      retry_at: Schema.String,
    }),
  ),
);

const latestHeaderAt = (account: AuthFile, now: number, after = -Infinity) => {
  const observations = Option.getOrUndefined(decodeObservations(account.model_quotas));
  let latest = -Infinity;
  for (const observation of Object.values(observations ?? {})) {
    const at = Date.parse(observation.observed_at);
    if (Number.isFinite(at) && at <= now && at > after && at > latest) latest = at;
  }
  return latest;
};

// The hub's cooldown for the window that ends at `reset` means the login cannot use it until then.
const claudeQuotaBlocked = (account: AuthFile, window: string, reset: number) =>
  (Option.getOrUndefined(decodeCooldowns(account.cooldowns)) ?? []).some(
    (cooldown) =>
      (cooldown.reason === "credential_quota" || cooldown.reason === "quota") &&
      (window === "7d_oi"
        ? cooldown.model_key?.includes("fable")
        : cooldown.scope === "credential") &&
      Math.abs(Date.parse(cooldown.retry_at) - reset) < 60_000,
  );

// Signals are sparse: a newer non-Fable response must not erase the last Fable observation.
const claudeHeaderWindow = (account: AuthFile, window: string, now: number, after = -Infinity) => {
  const observations = Option.getOrUndefined(decodeObservations(account.model_quotas));
  const prefix = `anthropic-ratelimit-unified-${window}-`;
  const signals = new Map<string, { at: number; value: string }>();
  for (const observation of Object.values(observations ?? {}).sort(
    (a, b) => Date.parse(b.observed_at) - Date.parse(a.observed_at),
  )) {
    const at = Date.parse(observation.observed_at);
    if (!Number.isFinite(at) || at > now || at <= after) continue;
    for (const [key, value] of Object.entries(observation.signals)) {
      const name = key.toLowerCase();
      if (!signals.has(name)) signals.set(name, { at, value });
    }
  }
  const used = signals.get(`${prefix}utilization`);
  const resetSignal = signals.get(`${prefix}reset`);
  const utilization = Number(used?.value);
  const reset = Number(resetSignal?.value) * 1000;
  if (
    !used ||
    !resetSignal ||
    !Number.isFinite(utilization) ||
    utilization < 0 ||
    !Number.isFinite(reset) ||
    reset <= used.at ||
    reset <= resetSignal.at
  )
    return undefined;
  if (reset <= now) return { expired: true as const };
  const blocked =
    signals.get(`${prefix}status`)?.value === "rejected" ||
    claudeQuotaBlocked(account, window, reset);
  return {
    expired: false as const,
    at: used.at,
    utilization: blocked ? 100 : Math.min(100, utilization * 100),
    resets_at: DateTime.formatIso(DateTime.makeUnsafe(reset)),
  };
};

const CLAUDE_HUB: HubProvider = {
  driver: ProviderDriverKind.make("claudeAgent"),
  header: (_account, _platform, _architecture, hub) => ({
    Authorization: "Bearer $TOKEN$",
    "anthropic-beta": "oauth-2025-04-20",
    // The OAuth usage endpoint can return 429 without a Claude Code user agent.
    "User-Agent": `claude-cli/${hub.claudeVersion ?? FALLBACK_CLAUDE_VERSION} (external, cli)`,
  }),
  read: Effect.fnUntraced(function* ({ account, call, checkedAt, plans, cache }) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const fiveSignal = claudeHeaderWindow(account, "5h", now, cache.observedAfter);
    const sevenSignal = claudeHeaderWindow(account, "7d", now, cache.observedAfter);
    const scopedSignal = claudeHeaderWindow(account, "7d_oi", now, cache.observedAfter);
    const five = fiveSignal && !fiveSignal.expired ? fiveSignal : undefined;
    const seven = sevenSignal && !sevenSignal.expired ? sevenSignal : undefined;
    const scoped = scopedSignal && !scopedSignal.expired ? scopedSignal : undefined;
    const authRecovered =
      cache.authError !== undefined &&
      (account.status_message !== cache.authErrorStatus ||
        latestHeaderAt(account, now, cache.observedAfter) > (cache.attemptedAt ?? -Infinity));
    if (
      cache.attemptedAt === undefined ||
      now - cache.attemptedAt >= CLAUDE_REFRESH_MS ||
      authRecovered
    ) {
      // Cache failures too: repeated refreshes must not hammer a rate-limited login.
      cache.attemptedAt = now;
      const fresh = yield* call(CLAUDE_USAGE_URL).pipe(
        Effect.flatMap(decodeClaudeUsage),
        Effect.result,
      );
      if (fresh._tag === "Success") {
        cache.authError = undefined;
        cache.authErrorStatus = undefined;
        cache.usage = fresh.success;
        cache.usageAt = now;
      } else if (
        isUsageLimitSourceError(fresh.failure) &&
        AUTH_FAILURE_DETAIL.test(fresh.failure.detail)
      ) {
        // An expired or revoked login cannot serve requests or redeem credits, even if old headers remain.
        cache.authError = fresh.failure;
        cache.authErrorStatus = account.status_message;
        cache.usage = undefined;
        cache.usageAt = undefined;
      }
      if (!cache.authError) {
        const tier = yield* claudeTier(plans, account, call).pipe(Effect.result);
        if (
          tier._tag === "Failure" &&
          isUsageLimitSourceError(tier.failure) &&
          AUTH_FAILURE_DETAIL.test(tier.failure.detail)
        ) {
          // Anthropic can rate-limit /oauth/usage (429) before checking auth, while /oauth/profile still answers 401.
          cache.authError = tier.failure;
          cache.authErrorStatus = account.status_message;
          cache.usage = undefined;
          cache.usageAt = undefined;
        }
      }
    }
    if (cache.authError) {
      return yield* cache.authError;
    }
    const usage = cache.usage ?? {};
    const endpointCurrent = cache.usageAt !== undefined && now - cache.usageAt < CLAUDE_REFRESH_MS;
    // A reset redeemed outside this server moves a window without new traffic, so the newer reading wins.
    const headerIsNewer = (header: typeof five) =>
      header !== undefined && header.at >= (cache.usageAt ?? -Infinity);
    const endpointWindow = <W extends { resets_at: string | null; utilization: number | null }>(
      window: string,
      endpoint: W,
    ) =>
      endpoint.resets_at && claudeQuotaBlocked(account, window, Date.parse(endpoint.resets_at))
        ? { ...endpoint, utilization: 100 }
        : endpoint;
    const currentWindow = (
      window: string,
      header: typeof five,
      endpoint: typeof ClaudeWindow.Type | null | undefined,
    ) => {
      const endpointLive =
        endpointCurrent &&
        endpoint &&
        (!endpoint.resets_at || Date.parse(endpoint.resets_at) > now);
      if (header && (!endpointLive || headerIsNewer(header))) return header;
      return endpointLive ? endpointWindow(window, endpoint) : null;
    };
    if (!five && !seven && !scoped && !endpointCurrent) {
      return yield* new UsageLimitSourceError({ detail: "No current Claude quota observation." });
    }
    const resetCredits = claudeResetCreditsToContract(
      usage.cedar_ember,
      DateTime.toEpochMillis(yield* DateTime.now),
    );
    let model_scoped = (endpointCurrent ? (usage.limits ?? []) : []).flatMap((limit) =>
      limit.kind === "weekly_scoped" &&
      limit.scope?.model &&
      typeof limit.percent === "number" &&
      (!limit.resets_at || Date.parse(limit.resets_at) > now)
        ? [
            endpointWindow(
              limit.scope.model.display_name.toLowerCase().includes("fable") ? "7d_oi" : "7d",
              {
                display_name: limit.scope.model.display_name,
                utilization: limit.percent,
                resets_at: limit.resets_at ?? null,
              },
            ),
          ]
        : [],
    );
    const endpointFable = model_scoped.some((limit) =>
      limit.display_name.toLowerCase().includes("fable"),
    );
    if (scoped && (!endpointFable || headerIsNewer(scoped))) {
      const name =
        (usage.limits ?? []).find(
          (limit) =>
            limit.kind === "weekly_scoped" &&
            limit.scope?.model?.display_name.toLowerCase().includes("fable"),
        )?.scope?.model?.display_name ?? "Fable";
      model_scoped = [
        ...model_scoped.filter((limit) => !limit.display_name.toLowerCase().includes("fable")),
        { display_name: name, utilization: scoped.utilization, resets_at: scoped.resets_at },
      ];
    }
    // A 5-hour header whose reset has passed while the week is still current means the session refilled.
    const fiveHour =
      currentWindow("5h", five, usage.five_hour) ??
      (fiveSignal?.expired && (seven || scoped) ? { utilization: 0, resets_at: null } : null);
    const rateLimits = {
      five_hour: fiveHour,
      seven_day: currentWindow("7d", seven, usage.seven_day),
      model_scoped,
      spend: usage.spend,
      extra_usage: usage.extra_usage ?? null,
    };
    const tier = plans.get(account.id);
    return {
      ...listedIdentity(account),
      plan: tier?.plan ?? "Claude Subscription",
      ...(tier?.capacity ? { capacity: tier.capacity } : {}),
      usageLimits: {
        ...claudeUsageResponseToLimits({
          checkedAt,
          response: { rate_limits_available: true, rate_limits: rateLimits },
        }).limits,
        ...(resetCredits ? { resetCredits } : {}),
      },
    };
  }),
};

const GROK_CLI_VERSION = "1.0.77";
const ANTIGRAVITY_SUMMARY_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";
const ANTIGRAVITY_CODE_ASSIST_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";

// Keyed by the auth-files `provider`; accounts of any other provider are skipped.
const HUB_PROVIDERS = new Map<string, HubProvider>([
  ["codex", CODEX_HUB],
  ["claude", CLAUDE_HUB],
  [
    "xai",
    {
      driver: ProviderDriverKind.make("grok"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": GROK_CLI_VERSION,
        "User-Agent": `grok-cli/${GROK_CLI_VERSION}`,
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
        const usage = yield* decodeGrokUsage(yield* call(GROK_USAGE_URL));
        return {
          ...listedIdentity(account),
          usageLimits: grokUsageResponseToLimits(usage, checkedAt),
        };
      }),
    },
  ],
  [
    "antigravity",
    {
      driver: ProviderDriverKind.make("antigravity"),
      header: (_account, platform, architecture) => ({
        Authorization: "Bearer $TOKEN$",
        "Content-Type": "application/json",
        "User-Agent": antigravityUserAgent(platform, architecture),
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt, plans, cache }) {
        const project = account.project_id?.trim();
        if (!project) {
          return yield* new UsageLimitSourceError({ detail: "No Antigravity project reported." });
        }
        const requestedAt = DateTime.toEpochMillis(yield* DateTime.now);
        const summary = yield* call(ANTIGRAVITY_SUMMARY_URL, { project });
        const windows = yield* antigravitySummaryWindows(yield* decodeJson(summary), requestedAt);
        if (windows.length === 0) {
          return yield* new UsageLimitSourceError({ detail: "No Antigravity quota reported." });
        }
        // Local Antigravity reports no e-mail, so the Google account fingerprint is what pools the two.
        const fingerprint = yield* call("https://www.googleapis.com/oauth2/v2/userinfo").pipe(
          Effect.flatMap(decodeJson),
          Effect.flatMap(antigravityAccountFingerprint),
          Effect.option,
        );
        if (cache.planAttemptedAt === undefined || requestedAt - cache.planAttemptedAt >= HOUR_MS) {
          cache.planAttemptedAt = requestedAt;
          yield* call(ANTIGRAVITY_CODE_ASSIST_URL, {
            cloudaicompanionProject: project,
            metadata: {
              ideType: "ANTIGRAVITY",
              platform: "PLATFORM_UNSPECIFIED",
              pluginType: "GEMINI",
            },
          }).pipe(
            Effect.flatMap(decodeJson),
            Effect.flatMap(decodeCodeAssist),
            Effect.tap(({ paidTier }) =>
              Effect.sync(() => {
                if (!paidTier) plans.delete(account.id);
                else
                  plans.set(
                    account.id,
                    ANTIGRAVITY_TIERS[paidTier.id] ?? {
                      plan: paidTier.name?.trim() || paidTier.id,
                    },
                  );
              }),
            ),
            Effect.ignore,
          );
        }
        const plan = plans.get(account.id);
        const usageLimits = makeUsageLimits({ checkedAt, windows });
        return {
          ...(plan ? { plan: plan.plan } : {}),
          ...(plan?.capacity ? { capacity: plan.capacity } : {}),
          ...Option.match(fingerprint, {
            onNone: () => ({ ...listedIdentity(account), usageLimits }),
            onSome: (credentialFingerprint) => ({
              usageLimits: { ...usageLimits, credentialFingerprint },
            }),
          }),
        };
      }),
    },
  ],
]);

export const makeCliproxyApi = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;

  const management = Effect.fn("CliproxyApi.management")(function* (
    hub: CliproxyHub,
    path: string,
    body?: unknown,
    method: "POST" | "PATCH" = "POST",
  ) {
    const url = yield* Effect.try({
      try: () => {
        const base = new URL(hub.url);
        // Users often paste the hub's web panel URL, which ends in management.html.
        base.pathname = base.pathname.replace(/(\/management\.html)?\/?$/i, "/");
        return new URL(`v0/management/${path}`, base).toString();
      },
      catch: () => new UsageLimitSourceError({ detail: "The hub URL is not valid." }),
    });
    const request = (
      body === undefined
        ? HttpClientRequest.get(url)
        : method === "PATCH"
          ? HttpClientRequest.patch(url)
          : HttpClientRequest.post(url)
    ).pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${hub.managementKey}`));
    const response = yield* client
      .execute(body === undefined ? request : request.pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.timeout("15 seconds"),
        Effect.mapError(
          (error) => new UsageLimitSourceError({ detail: describeManagementFailure(error) }),
        ),
      );
    return response;
  });

  const authFiles = Effect.fn("CliproxyApi.authFiles")(function* (hub: CliproxyHub) {
    const response = yield* management(hub, "auth-files");
    return (yield* decodeAuthFiles(response)).files;
  });

  // A credential serves the model again once its credential-wide and model cooldowns both end.
  const claudeCooldownEnd = Effect.fn("CliproxyApi.claudeCooldownEnd")(function* (
    hub: CliproxyHub,
    model: string,
  ) {
    const { files } = yield* decodeAuthFileCooldowns(yield* management(hub, "auth-files"));
    const ends = files.flatMap((account) => {
      if (account.disabled || account.provider !== "claude") return [];
      const retries = (account.cooldowns ?? []).flatMap((cooldown) =>
        cooldown.scope === "credential" || cooldown.model_key === model
          ? [Date.parse(cooldown.retry_at)]
          : [],
      );
      return retries.length > 0 && retries.every(Number.isFinite) ? [Math.max(...retries)] : [];
    });
    return ends.length > 0 ? Math.min(...ends) : undefined;
  });

  // Older hubs lack this endpoint; the account then counts for every model of its driver.
  const routedModels = Effect.fn("CliproxyApi.routedModels")(function* (
    hub: CliproxyHub,
    account: AuthFile,
  ) {
    const response = yield* management(
      hub,
      `auth-files/models?name=${encodeURIComponent(account.id)}`,
    );
    return (yield* decodeAuthFileModels(response)).models.flatMap(({ id }) =>
      id.trim() ? [id.trim()] : [],
    );
  });

  const apiCall = Effect.fn("CliproxyApi.apiCall")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    header: Record<string, string>,
    url: string,
    data?: unknown,
  ) {
    const raw = yield* management(hub, "api-call", {
      auth_index: account.auth_index,
      method: data === undefined ? "GET" : "POST",
      url,
      header:
        data === undefined || "Content-Type" in header
          ? header
          : { ...header, "Content-Type": "application/json" },
      ...(data === undefined ? {} : { data: yield* encodeJson(data) }),
    });
    const response = yield* decodeApiResponse(raw);
    if (response.status_code < 200 || response.status_code >= 300) {
      return yield* new UsageLimitSourceError({
        detail: `The provider refused the hub request (HTTP ${response.status_code}).`,
      });
    }
    return response.body;
  });

  const hubCall =
    (hub: CliproxyHub, account: AuthFile, provider: HubProvider): HubCall =>
    (url, data) =>
      apiCall(hub, account, provider.header(account, platform, architecture, hub), url, data);
  const hubPlans = new Map<string, Map<string, HubPlan>>();
  const hubCaches = new Map<string, Map<string, AccountCache>>();
  const cacheFor = (hub: CliproxyHub) => {
    const key = `${hub.url}:${hub.managementKey}`;
    let plans = hubPlans.get(key);
    if (!plans) hubPlans.set(key, (plans = new Map()));
    let caches = hubCaches.get(key);
    if (!caches) hubCaches.set(key, (caches = new Map()));
    return { plans, caches };
  };

  const readAccount = Effect.fn("CliproxyApi.readAccount")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    provider: HubProvider,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const call = hubCall(hub, account, provider);
    const { plans, caches } = cacheFor(hub);
    let cache = caches.get(account.id);
    if (!cache) caches.set(account.id, (cache = {}));
    const read = provider.read({ account, call, checkedAt, plans, cache }).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.catch((error) =>
        Effect.succeed({
          ...listedIdentity(account),
          usageLimits: makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            // Source-error details are already credential-free (status codes only).
            message: isUsageLimitSourceError(error)
              ? error.detail
              : "The hub could not read this account's usage.",
          }),
        }),
      ),
    );
    // Model lists are optional, so their lookup stops at a short deadline that a slow hub
    // cannot push a refresh past; a switched-off login routes nothing, so it needs none.
    const listModels = account.disabled
      ? Effect.succeed(Option.none<ReadonlyArray<string>>())
      : routedModels(hub, account).pipe(
          Effect.timeoutOption("2 seconds"),
          Effect.orElseSucceed(() => Option.none<ReadonlyArray<string>>()),
        );
    const [reading, models] = yield* Effect.all([read, listModels], { concurrency: 2 });
    return {
      id: account.id,
      driver: provider.driver,
      priority: authPriority(account),
      ...(account.disabled ? { disabled: true } : {}),
      ...reading,
      ...(Option.isSome(models) ? { models: models.value } : {}),
    };
  });

  const hubAccounts = (hub: CliproxyHub) =>
    authFiles(hub).pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: "The hub could not list accounts." }),
      ),
    );

  // Disabled logins stay listed so the Limits view can show them dimmed and switch them back on.
  const readableAccounts = (accounts: ReadonlyArray<AuthFile>) =>
    accounts.flatMap((account) => {
      const provider = HUB_PROVIDERS.get(account.provider);
      return provider ? [{ account, provider }] : [];
    });

  const readAccounts = Effect.fn("CliproxyApi.readAccounts")(function* (
    hub: CliproxyHub,
  ): Effect.fn.Return<
    {
      readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
      readonly unreadProviders: ReadonlyArray<string>;
    },
    UsageLimitSourceError
  > {
    const all = yield* hubAccounts(hub);
    const accounts = yield* Effect.forEach(
      readableAccounts(all),
      ({ account, provider }) => readAccount(hub, account, provider),
      { concurrency: 16 },
    );
    const unreadProviders = [
      ...new Set(
        all.flatMap((account) =>
          account.disabled || HUB_PROVIDERS.has(account.provider) || !account.provider.trim()
            ? []
            : [account.provider.trim()],
        ),
      ),
    ].toSorted();
    return { accounts, unreadProviders };
  });

  /** Returns the login with its usage as the hub now reports it. */
  const setAccountDisabled = Effect.fn("CliproxyApi.setAccountDisabled")(function* (
    hub: CliproxyHub,
    accountId: string,
    disabled: boolean,
  ): Effect.fn.Return<UsageLimitSourceAccount, UsageLimitSourceError> {
    yield* management(hub, "auth-files/status", { name: accountId, disabled }, "PATCH");
    const listed = readableAccounts(yield* hubAccounts(hub)).find(
      ({ account }) => account.id === accountId,
    );
    if (!listed) {
      return yield* new UsageLimitSourceError({ detail: "The hub account is missing." });
    }
    return yield* readAccount(hub, listed.account, listed.provider);
  });

  const consumeCodex = Effect.fn("CliproxyApi.consumeCodex")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    creditId: string,
  ) {
    const body = yield* hubCall(
      hub,
      account,
      CODEX_HUB,
    )(`${CREDIT_URL}/consume`, {
      redeem_request_id: yield* creditRedeemRequestId(
        account.id_token?.chatgpt_account_id ?? account.id,
        creditId,
      ).pipe(Effect.provideService(Digest.Digest, digest)),
      credit_id: creditId,
    });
    const response = yield* decodeConsumeResponse(body);
    return (
      {
        reset: "reset",
        nothing_to_reset: "nothingToReset",
        no_credit: "noCredit",
        already_redeemed: "alreadyRedeemed",
      } as const
    )[response.code];
  });

  const consumeClaude = Effect.fn("CliproxyApi.consumeClaude")(function* (
    hub: CliproxyHub,
    account: AuthFile,
    grantId: string,
  ) {
    const call = hubCall(hub, account, CLAUDE_HUB);
    const usage = yield* decodeClaudeUsage(yield* call(CLAUDE_USAGE_URL));
    const grant = liveClaudeGrants(
      usage.cedar_ember,
      DateTime.toEpochMillis(yield* DateTime.now),
    )?.live.find((candidate) => candidate.id === grantId);
    if (!grant) return "noCredit" as const;
    const profile = yield* decodeClaudeProfile(yield* call(CLAUDE_PROFILE_URL));
    const organization = profile.organization?.uuid?.trim();
    if (!organization) {
      return yield* new UsageLimitSourceError({ detail: claudeResetCreditFailure("signedOut") });
    }
    // Retries reuse the claim until a reset lands; after one, Claude answers not_limited.
    const requestId = yield* creditRedeemRequestId(
      account.email ?? account.id,
      `${grantId}:${grant.resets_left}`,
    ).pipe(Effect.provideService(Digest.Digest, digest));
    const answer = yield* decodeClaudeClaimResponse(
      yield* call(
        claudeResetClaimUrl(organization).toString(),
        claudeResetClaim(grantId, requestId),
      ),
    );
    const outcome = claudeClaimOutcome(answer.result);
    if (outcome === "coolingDown" || outcome === "unconfirmed") {
      return yield* new UsageLimitSourceError({ detail: claudeResetCreditFailure(outcome) });
    }
    return outcome;
  });

  const consume = Effect.fn("CliproxyApi.consume")(function* (
    hub: CliproxyHub,
    accountId: string,
    creditId: string,
  ): Effect.fn.Return<ProviderConsumeResetCreditResult, UsageLimitSourceError> {
    const operation = Effect.gen(function* () {
      const account = (yield* authFiles(hub)).find((account) => account.id === accountId);
      if (
        !account ||
        account.disabled ||
        (account.provider !== "codex" && account.provider !== "claude")
      ) {
        return yield* new UsageLimitSourceError({
          detail: "The hub account is missing or disabled.",
        });
      }
      const outcome =
        account.provider === "claude"
          ? yield* consumeClaude(hub, account, creditId)
          : yield* consumeCodex(hub, account, creditId);
      if (outcome !== "reset" && outcome !== "alreadyRedeemed") return { outcome };
      if (account.provider === "claude") {
        cacheFor(hub).caches.set(account.id, {
          observedAfter: DateTime.toEpochMillis(yield* DateTime.now),
        });
      }
      const cleared = yield* management(hub, "reset-quota", {
        auth_index: account.auth_index,
      }).pipe(Effect.result);
      return {
        outcome,
        ...(cleared._tag === "Failure"
          ? {
              warning:
                "Credit redeemed, but the hub cooldown could not be cleared. Routing may resume after its cooldown expires.",
            }
          : {}),
      } as const;
    });
    return yield* operation.pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({
              detail: "The hub returned an unexpected reset-credit response.",
            }),
      ),
    );
  });
  /** Listed accounts first, then the driver's others by their current priority. */
  const setAccountOrder = Effect.fn("CliproxyApi.setAccountOrder")(function* (
    hub: CliproxyHub,
    driver: ProviderDriverKind,
    accountIds: ReadonlyArray<string>,
  ): Effect.fn.Return<ReadonlyMap<string, number>, UsageLimitSourceError> {
    if (![...HUB_PROVIDERS.values()].some((provider) => provider.driver === driver)) {
      return yield* new UsageLimitSourceError({ detail: "The hub does not route this provider." });
    }
    const files = readableAccounts(yield* hubAccounts(hub))
      .filter(({ provider }) => provider.driver === driver)
      .map(({ account }) => account);
    const listed = [...new Set(accountIds)].flatMap(
      (id) => files.find((account) => account.id === id) ?? [],
    );
    const ordered = [
      ...listed,
      ...files
        .filter((account) => !listed.includes(account))
        .toSorted((left, right) => authPriority(right) - authPriority(left)),
    ];
    // The bottom keeps the hub default, so an account added later shares the last place.
    const priorities = new Map(
      ordered.map((account, index) => [account.id, ordered.length - 1 - index]),
    );
    yield* Effect.forEach(
      ordered.filter((account) => authPriority(account) !== priorities.get(account.id)),
      (account) =>
        management(
          hub,
          "auth-files/fields",
          { name: account.id, priority: priorities.get(account.id) },
          "PATCH",
        ),
      { concurrency: 4, discard: true },
    );
    return priorities;
  });
  return { readAccounts, consume, claudeCooldownEnd, setAccountOrder, setAccountDisabled };
});
