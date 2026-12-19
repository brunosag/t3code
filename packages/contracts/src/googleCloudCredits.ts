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
});
export type GoogleCloudCreditsSnapshot = typeof GoogleCloudCreditsSnapshot.Type;
