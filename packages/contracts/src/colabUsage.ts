import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ColabUsageReading = Schema.Struct({
  at: IsoDateTime,
  balance: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  burnPerHour: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  activeVms: NonNegativeInt,
  /** Count of active VMs by hardware shape label (e.g. "L4", "CPU High-RAM"). */
  hardware: Schema.optional(Schema.Record(TrimmedNonEmptyString, NonNegativeInt)),
});
export type ColabUsageReading = typeof ColabUsageReading.Type;

export const ColabUsageConfig = Schema.Struct({
  /** Monthly compute-unit allotment; auto-detected from observed refills when omitted. */
  monthlyGrant: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
  /** Day of month (1-31) when monthly units arrive; auto-detected from observed refills when omitted. */
  billingDay: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 31 }))),
});
export type ColabUsageConfig = typeof ColabUsageConfig.Type;

export const ColabUsageSnapshot = Schema.Struct({
  available: Schema.Boolean,
  checkedAt: Schema.optional(IsoDateTime),
  balance: Schema.optional(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
  burnPerHour: Schema.optional(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
  activeVms: Schema.optional(NonNegativeInt),
  hardware: Schema.Record(TrimmedNonEmptyString, NonNegativeInt),
  readings: Schema.Array(ColabUsageReading),
  config: ColabUsageConfig,
  error: Schema.optional(TrimmedNonEmptyString),
});
export type ColabUsageSnapshot = typeof ColabUsageSnapshot.Type;

export const ColabUsageGetInput = Schema.Struct({
  refresh: Schema.optional(Schema.Boolean),
});
export type ColabUsageGetInput = typeof ColabUsageGetInput.Type;

export const ColabUsageUpdateConfigInput = Schema.Struct({
  monthlyGrant: Schema.optional(Schema.NullOr(Schema.Number.check(Schema.isGreaterThan(0)))),
  billingDay: Schema.optional(
    Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 31 }))),
  ),
});
export type ColabUsageUpdateConfigInput = typeof ColabUsageUpdateConfigInput.Type;
