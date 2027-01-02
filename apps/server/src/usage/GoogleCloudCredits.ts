import * as NodeOS from "node:os";

import { GoogleCloudCall, GoogleCloudCreditsSnapshot } from "@t3tools/contracts/googleCloudCredits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

// Google has no API for a credit's balance, so the host's `gcp-credits` timer reads the billing
// console and saves it here (`~/config/agent-skills/bin/gcp-credits`). The calls behind its
// charges come from the apps' own logs, gathered on the VPS (`~/config/vps/app-usage`).
const decodeSnapshot = Schema.decodeUnknownOption(GoogleCloudCreditsSnapshot);
const decodeCalls = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(GoogleCloudCall)),
);

function parseReading(text: string): Option.Option<GoogleCloudCreditsSnapshot> {
  try {
    const reading: unknown = JSON.parse(text);
    return typeof reading === "object" && reading !== null
      ? decodeSnapshot({ ...reading, available: true })
      : Option.none();
  } catch {
    return Option.none();
  }
}

const UNAVAILABLE: GoogleCloudCreditsSnapshot = { available: false, credits: [] };

export class GoogleCloudCredits extends Context.Service<
  GoogleCloudCredits,
  { readonly get: Effect.Effect<GoogleCloudCreditsSnapshot> }
>()("t3/usage/GoogleCloudCredits") {}

export const make = Effect.fn("GoogleCloudCredits.make")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const cache = env.XDG_CACHE_HOME || path.join(env.HOME ?? NodeOS.homedir(), ".cache");
  const creditsPath = env.T3CODE_GCP_CREDITS_FILE?.trim() || path.join(cache, "gcp-credits.json");
  const read = (file: string) => fileSystem.readFileString(file).pipe(Effect.option);

  const get = Effect.gen(function* () {
    const reading = Option.flatMap(yield* read(creditsPath), parseReading);
    if (Option.isNone(reading)) return UNAVAILABLE;
    const calls = Option.flatMap(yield* read(path.join(cache, "gcp-calls.json")), decodeCalls);
    return Option.isSome(calls) ? { ...reading.value, calls: calls.value } : reading.value;
  }).pipe(Effect.withSpan("GoogleCloudCredits.get"));

  return { get } satisfies GoogleCloudCredits["Service"];
});

export const layer = Layer.effect(GoogleCloudCredits, make());
