import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";

/** Stable per-provider ids let sparse updates merge with full probes. */
export const ServerProviderUsageWindow = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: Schema.Literals(["session", "weekly", "monthly", "other"]),
  label: TrimmedNonEmptyString,
  /** When present, this limit applies only to these provider model IDs. */
  modelIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  providerIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  usedPercent: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  resetsAt: Schema.optional(IsoDateTime),
  /** The account keeps working past this limit, at extra cost. */
  overageAllowed: Schema.optional(Schema.Boolean),
  windowDurationMins: Schema.optional(NonNegativeInt),
  /** Readings from `startsAt`, oldest first: the last usedPercent seen in each step (60 minutes when absent), null when none. */
  history: Schema.optional(
    Schema.Struct({
      startsAt: IsoDateTime,
      stepMins: Schema.optional(NonNegativeInt),
      usedPercent: Schema.Array(Schema.NullOr(Schema.Number)),
    }),
  ),
});
export type ServerProviderUsageWindow = typeof ServerProviderUsageWindow.Type;

/** One kind of banked reset, such as Claude's weekly reset or its Fable-only reset. */
export const ServerProviderResetCreditOption = Schema.Struct({
  creditId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  description: TrimmedNonEmptyString,
  availableCount: NonNegativeInt,
  expiresAt: Schema.optional(IsoDateTime),
  /** Each reset's expiry, soonest first; resets that never expire are left out. */
  expiries: Schema.optional(Schema.Array(IsoDateTime)),
  /** Ids of the windows it refills, the one it is mainly for first. */
  refills: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type ServerProviderResetCreditOption = typeof ServerProviderResetCreditOption.Type;

export const ServerProviderResetCredits = Schema.Struct({
  availableCount: NonNegativeInt,
  nextExpiresAt: Schema.optional(IsoDateTime),
  /** Each reset's expiry, soonest first; resets that never expire are left out. */
  expiries: Schema.optional(Schema.Array(IsoDateTime)),
  /** Pins hub redemption to the displayed credit, including retries from another client. */
  nextCreditId: Schema.optional(TrimmedNonEmptyString),
  /** Present when resets differ in what they refill; redeem one by its `creditId`. */
  options: Schema.optional(ForwardCompatibleArray(ServerProviderResetCreditOption)),
});
export type ServerProviderResetCredits = typeof ServerProviderResetCredits.Type;

/** Clear bars for unavailable accounts; retain last good bars after a failed probe. */
export const ServerProviderUsageLimits = Schema.Struct({
  checkedAt: IsoDateTime,
  windows: ForwardCompatibleArray(ServerProviderUsageWindow),
  /** A $0 monthly spend cap has no percentage, so it cannot be a window. */
  zeroSpendCap: Schema.optional(Schema.Boolean),
  credentialFingerprint: Schema.optional(TrimmedNonEmptyString),
  resetCredits: Schema.optional(ServerProviderResetCredits),
  externalUsage: Schema.optional(
    Schema.Struct({
      label: TrimmedNonEmptyString,
      url: TrimmedNonEmptyString,
    }),
  ),
  /** Limits need T3 to read the provider's sign-in, and the user has not allowed usage access. */
  needsUsageAccess: Schema.optional(Schema.Literal(true)),
  /** Set with `needsUsageAccess` when the user turned usage access off instead of not answering. */
  usageAccessDenied: Schema.optional(Schema.Literal(true)),
  unavailable: Schema.optional(
    Schema.Struct({
      reason: Schema.Literals(["unsupported", "probeFailed"]),
      message: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
});
export type ServerProviderUsageLimits = typeof ServerProviderUsageLimits.Type;

/** Partial updates merge windows by id; omitted windows remain unchanged. */
export const ProviderUsageLimitsUpdate = Schema.Struct({
  windows: Schema.Array(ServerProviderUsageWindow),
});
export type ProviderUsageLimitsUpdate = typeof ProviderUsageLimitsUpdate.Type;

// A small square avatar the client downscales before upload; the cap keeps usage updates light.
export const USAGE_ACCOUNT_IMAGE_MAX_LENGTH = 32_000;
const UsageAccountImage = Schema.String.check(
  Schema.isPattern(/^data:image\/(?:png|jpeg|webp);base64,/),
  Schema.isMaxLength(USAGE_ACCOUNT_IMAGE_MAX_LENGTH),
);

export const UsageLimitSourceAccountProfile = Schema.Struct({
  name: Schema.optional(TrimmedNonEmptyString),
  image: Schema.optional(UsageAccountImage),
});
export type UsageLimitSourceAccountProfile = typeof UsageLimitSourceAccountProfile.Type;

/** How the moment was chosen, all but `custom` for a banked reset; the moment itself is fixed when chosen. */
export const ResetPlanKind = Schema.Literals(["soon", "even", "expiry", "custom"]);
export type ResetPlanKind = typeof ResetPlanKind.Type;

/** When a limit is expected to reset ahead of its schedule, which its pace then aims to be spent by. */
export const ResetPlan = Schema.Struct({
  kind: ResetPlanKind,
  at: IsoDateTime,
  /** The banked reset meant to be used then; absent for a reset the provider is expected to give. */
  creditId: Schema.optional(TrimmedNonEmptyString),
  /** Pace runs from what was left when the plan was made. */
  plannedAt: IsoDateTime,
  remainingPercent: Schema.Finite,
});
export type ResetPlan = typeof ResetPlan.Type;

/** By window id. */
export const ResetPlans = Schema.Record(TrimmedNonEmptyString, ResetPlan);
export type ResetPlans = typeof ResetPlans.Type;

export const UsageLimitSourceAccount = Schema.Struct({
  id: TrimmedNonEmptyString,
  driver: ProviderDriverKind,
  email: Schema.optional(TrimmedNonEmptyString),
  name: Schema.optional(TrimmedNonEmptyString),
  image: Schema.optional(UsageAccountImage),
  plan: Schema.optional(TrimmedNonEmptyString),
  /** Quota size relative to the driver's other accounts, such as 5 for Claude Max 5x against Pro's 1. */
  capacity: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
  workspaceId: Schema.optional(TrimmedNonEmptyString),
  /** Hub routing priority: the hub only routes to the highest priority with an available account. */
  priority: Schema.optional(Schema.Int),
  /** The hub routes nothing to this login. */
  disabled: Schema.optional(Schema.Boolean),
  /** The models the hub routes to this account. */
  models: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  usageLimits: ServerProviderUsageLimits,
  resetPlans: Schema.optional(ResetPlans),
});
export type UsageLimitSourceAccount = typeof UsageLimitSourceAccount.Type;

export const HttpQuotaAccount = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  providerInstanceId: Schema.optional(ProviderInstanceId),
  windows: Schema.Array(
    Schema.Struct({
      id: ServerProviderUsageWindow.fields.id,
      kind: ServerProviderUsageWindow.fields.kind,
      label: ServerProviderUsageWindow.fields.label,
      usedPercent: ServerProviderUsageWindow.fields.usedPercent,
      resetsAt: ServerProviderUsageWindow.fields.resetsAt,
    }),
  ),
});

export const HttpQuotaResponse = Schema.Struct({
  version: Schema.Literal(1),
  accounts: Schema.Array(HttpQuotaAccount),
});

export const UsageLimitSourceSnapshot = Schema.Struct({
  id: UsageLimitSourceId,
  kind: Schema.Literals(["cliproxy", "http"]),
  label: TrimmedNonEmptyString,
  /** Origin of the hub, which also serves the agents sent through it. */
  origin: Schema.optional(TrimmedNonEmptyString),
  /** Origin and base path of the hub, which tell apart hubs served from one origin. */
  endpoint: Schema.optional(TrimmedNonEmptyString),
  checkedAt: IsoDateTime,
  accounts: ForwardCompatibleArray(UsageLimitSourceAccount),
  quotaAccounts: Schema.optional(ForwardCompatibleArray(HttpQuotaAccount)),
  /** Hub provider names of enabled accounts that T3 Code cannot read. */
  unreadProviders: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  error: Schema.optional(TrimmedNonEmptyString),
  /** Providers the server routes by earliest reset, so their order is not set by hand. */
  routeByReset: Schema.optional(Schema.Array(ProviderDriverKind)),
});
export type UsageLimitSourceSnapshot = typeof UsageLimitSourceSnapshot.Type;

export const UsageLimitSourceSnapshots = ForwardCompatibleArray(UsageLimitSourceSnapshot);
export type UsageLimitSourceSnapshots = typeof UsageLimitSourceSnapshots.Type;

export const UsageLimitSourceConsumeResetCreditInput = Schema.Struct({
  sourceId: UsageLimitSourceId,
  accountId: TrimmedNonEmptyString,
  creditId: TrimmedNonEmptyString,
});
export type UsageLimitSourceConsumeResetCreditInput =
  typeof UsageLimitSourceConsumeResetCreditInput.Type;

export const UsageLimitSourceSetAccountOrderInput = Schema.Struct({
  sourceId: UsageLimitSourceId,
  driver: ProviderDriverKind,
  /** Highest routing priority first. */
  accountIds: Schema.Array(TrimmedNonEmptyString),
});
export type UsageLimitSourceSetAccountOrderInput = typeof UsageLimitSourceSetAccountOrderInput.Type;

export const UsageLimitSourceSetRouteByResetInput = Schema.Struct({
  sourceId: UsageLimitSourceId,
  driver: ProviderDriverKind,
  enabled: Schema.Boolean,
});
export type UsageLimitSourceSetRouteByResetInput = typeof UsageLimitSourceSetRouteByResetInput.Type;

export const UsageLimitSourceSetResetPlanInput = Schema.Struct({
  sourceId: UsageLimitSourceId,
  accountId: TrimmedNonEmptyString,
  windowId: TrimmedNonEmptyString,
  /** Null goes back to pacing by the limit's own reset. */
  plan: Schema.NullOr(
    Schema.Struct({
      kind: ResetPlanKind,
      at: IsoDateTime,
      creditId: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
});
export type UsageLimitSourceSetResetPlanInput = typeof UsageLimitSourceSetResetPlanInput.Type;

export const UsageLimitSourceSetAccountDisabledInput = Schema.Struct({
  sourceId: UsageLimitSourceId,
  accountId: TrimmedNonEmptyString,
  disabled: Schema.Boolean,
});
export type UsageLimitSourceSetAccountDisabledInput =
  typeof UsageLimitSourceSetAccountDisabledInput.Type;

export const ProviderConsumeResetCreditInput = Schema.Union([
  Schema.Struct({
    instanceId: ProviderInstanceId,
    creditId: Schema.optional(TrimmedNonEmptyString),
  }),
  UsageLimitSourceConsumeResetCreditInput,
]);
export type ProviderConsumeResetCreditInput = typeof ProviderConsumeResetCreditInput.Type;

export class UsageLimitSourceError extends Schema.TaggedError<UsageLimitSourceError>()(
  "UsageLimitSourceError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export const ProviderConsumeResetCreditOutcome = Schema.Literals([
  "reset",
  "nothingToReset",
  "noCredit",
  "alreadyRedeemed",
]);
export type ProviderConsumeResetCreditOutcome = typeof ProviderConsumeResetCreditOutcome.Type;

export const ProviderConsumeResetCreditResult = Schema.Struct({
  outcome: ProviderConsumeResetCreditOutcome,
  warning: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderConsumeResetCreditResult = typeof ProviderConsumeResetCreditResult.Type;

export const UsageLimitsReport = Schema.Struct({
  createdAt: IsoDateTime,
  accounts: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      driver: ProviderDriverKind,
      label: TrimmedNonEmptyString,
      plan: Schema.optional(TrimmedNonEmptyString),
      email: Schema.optional(TrimmedNonEmptyString),
      sourceLabel: Schema.optional(TrimmedNonEmptyString),
      instanceId: Schema.optional(ProviderInstanceId),
      resetCreditInput: Schema.optional(ProviderConsumeResetCreditInput),
      displayName: Schema.optional(Schema.String),
      accentColor: Schema.optional(Schema.String),
      limits: ServerProviderUsageLimits,
    }),
  ),
  notices: Schema.Array(Schema.String),
});
export type UsageLimitsReport = typeof UsageLimitsReport.Type;
