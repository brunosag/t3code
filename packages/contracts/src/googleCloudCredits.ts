import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

const Amount = Schema.Finite;
/** A calendar day as the billing console prints it, `YYYY-MM-DD`. */
const Day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));

export const GoogleCloudCredit = Schema.Struct({
  name: TrimmedNonEmptyString,
  /** The console's own word, lowercased ("active", "expired"). */
  status: Schema.String,
  original: Amount,
  remaining: Amount,
  /** First and last day the credit applies, inclusive. */
  start: Day,
  end: Day,
});
export type GoogleCloudCredit = typeof GoogleCloudCredit.Type;

const Tokens = Schema.Struct({ count: Amount, cost: Amount });

/** What one app was billed on one day for one model. Google bills by the Pacific day, never by call. */
export const GoogleCloudCharge = Schema.Struct({
  day: Day,
  app: TrimmedNonEmptyString,
  /** A Gemini model's id, or the service's name when it isn't Gemini's. */
  model: TrimmedNonEmptyString,
  /** At full price. */
  cost: Amount,
  /** The part of `cost` credits and discounts took off. */
  covered: Amount,
  /** Input leaves out cached tokens. */
  tokens: Schema.Struct({
    input: Schema.optional(Tokens),
    output: Schema.optional(Tokens),
    cached: Schema.optional(Tokens),
  }),
});
export type GoogleCloudCharge = typeof GoogleCloudCharge.Type;

/** A paid call an app recorded. */
export const GoogleCloudCall = Schema.Struct({
  at: IsoDateTime,
  app: TrimmedNonEmptyString,
  /** The app's own word for what it was for, such as `transcribe`. */
  purpose: Schema.String,
  model: TrimmedNonEmptyString,
  tokens: Schema.Struct({ input: Amount, output: Amount, cached: Amount }),
});
export type GoogleCloudCall = typeof GoogleCloudCall.Type;

/** The billing account's credits and this calendar month's spend, as last read from its console. */
export const GoogleCloudCreditsSnapshot = Schema.Struct({
  available: Schema.Boolean,
  checkedAt: Schema.optional(IsoDateTime),
  currency: Schema.optional(TrimmedNonEmptyString),
  credits: Schema.Array(GoogleCloudCredit),
  /** Usage at list price, and what remains after credits (charged to the card). */
  month: Schema.optional(Schema.Struct({ usage: Amount, net: Amount })),
  /** The net spend at which the user's guard turns the Gemini API off, and whether it is on. */
  cap: Schema.optional(Schema.Struct({ amount: Amount, geminiOn: Schema.Boolean })),
  /** The last month's charges, newest day first. */
  charges: Schema.optional(Schema.Array(GoogleCloudCharge)),
  /** The calls behind them, on the host that gathers every app's. */
  calls: Schema.optional(Schema.Array(GoogleCloudCall)),
});
export type GoogleCloudCreditsSnapshot = typeof GoogleCloudCreditsSnapshot.Type;
