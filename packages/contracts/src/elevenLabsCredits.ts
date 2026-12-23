import * as Schema from "effect/Schema";

import { IsoDateTime } from "./baseSchemas.ts";

/** An ElevenLabs account's credits this cycle, as last read from its API. */
export const ElevenLabsCreditsSnapshot = Schema.Struct({
  available: Schema.Boolean,
  checkedAt: Schema.optional(IsoDateTime),
  /** Credits spent this cycle, and all the cycle has (what rolled over from earlier ones included). */
  used: Schema.optional(Schema.Finite),
  limit: Schema.optional(Schema.Finite),
  /** The cycle the credits are paced over; `startsAt` only when its length is known. */
  startsAt: Schema.optional(IsoDateTime),
  resetsAt: Schema.optional(IsoDateTime),
  /** Cloned voices kept, and how many the plan holds. */
  voices: Schema.optional(Schema.Struct({ used: Schema.Finite, limit: Schema.Finite })),
});
export type ElevenLabsCreditsSnapshot = typeof ElevenLabsCreditsSnapshot.Type;
