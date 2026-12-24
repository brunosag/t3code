import * as NodeOS from "node:os";

import type { ElevenLabsCreditsSnapshot } from "@t3tools/contracts/elevenLabsCredits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const SUBSCRIPTION_URL = "https://api.elevenlabs.io/v1/user/subscription";
/** Every open client asks; the account is read at most this often. */
const FRESH_MS = 60_000;

/** The API still counts credits as characters. */
const Subscription = Schema.Struct({
  character_count: Schema.Finite,
  character_limit: Schema.Finite,
  next_character_count_reset_unix: Schema.optional(Schema.NullOr(Schema.Finite)),
  character_refresh_period: Schema.optional(Schema.NullOr(Schema.String)),
  voice_slots_used: Schema.optional(Schema.NullOr(Schema.Finite)),
  voice_limit: Schema.optional(Schema.NullOr(Schema.Finite)),
});

const UNAVAILABLE: ElevenLabsCreditsSnapshot = { available: false };

export class ElevenLabsCredits extends Context.Service<
  ElevenLabsCredits,
  { readonly get: Effect.Effect<ElevenLabsCreditsSnapshot> }
>()("t3/usage/ElevenLabsCredits") {}

export const make = Effect.fn("ElevenLabsCredits.make")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const env = yield* HostProcess.Environment;
  const keyPath = path.join(
    env.XDG_CONFIG_HOME || path.join(env.HOME ?? NodeOS.homedir(), ".config"),
    "elevenlabs",
    "api-key",
  );

  const read = Effect.fn("ElevenLabsCredits.read")(
    function* (key: string) {
      const subscription = yield* http
        .execute(HttpClientRequest.get(SUBSCRIPTION_URL, { headers: { "xi-api-key": key } }))
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(Subscription)),
        );
      const checkedAt = yield* DateTime.now;
      const resetUnix = subscription.next_character_count_reset_unix;
      const resetsAt = resetUnix ? DateTime.makeUnsafe(resetUnix * 1000) : null;
      const slots = subscription.voice_limit;
      return {
        available: true,
        checkedAt: DateTime.formatIso(checkedAt),
        used: subscription.character_count,
        limit: subscription.character_limit,
        ...(resetsAt ? { resetsAt: DateTime.formatIso(resetsAt) } : {}),
        ...(resetsAt && subscription.character_refresh_period === "monthly_period"
          ? { startsAt: DateTime.formatIso(DateTime.subtract(resetsAt, { months: 1 })) }
          : {}),
        ...(slots ? { voices: { used: subscription.voice_slots_used ?? 0, limit: slots } } : {}),
      } satisfies ElevenLabsCreditsSnapshot;
    },
    Effect.timeout("5 seconds"),
    // The key goes in a header the tracer doesn't know to redact.
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  );

  const lock = yield* Semaphore.make(1);
  let last = UNAVAILABLE;
  let triedAt = Number.NEGATIVE_INFINITY;

  /** A failed read keeps the last one, whose `checkedAt` tells its age. */
  const get = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now - triedAt < FRESH_MS) return last;
    const key = yield* fileSystem.readFileString(keyPath).pipe(
      Effect.map((text) => text.trim()),
      Effect.orElseSucceed(() => ""),
    );
    last = key === "" ? UNAVAILABLE : yield* read(key).pipe(Effect.orElseSucceed(() => last));
    triedAt = now;
    return last;
  }).pipe(lock.withPermits(1), Effect.withSpan("ElevenLabsCredits.get"));

  return { get } satisfies ElevenLabsCredits["Service"];
});

export const layer = Layer.effect(ElevenLabsCredits, make());
