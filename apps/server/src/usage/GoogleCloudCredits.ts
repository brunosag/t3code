import * as NodeOS from "node:os";

import { GoogleCloudCreditsSnapshot } from "@t3tools/contracts/googleCloudCredits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

// Google has no API for a credit's balance, so the host's `gcp-credits` timer reads the billing
// console and saves it here (`~/config/agent-skills/bin/gcp-credits`).
const decodeSnapshot = Schema.decodeUnknownOption(GoogleCloudCreditsSnapshot);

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
  const filePath =
    env.T3CODE_GCP_CREDITS_FILE?.trim() ||
    path.join(
      env.XDG_CACHE_HOME || path.join(env.HOME ?? NodeOS.homedir(), ".cache"),
      "gcp-credits.json",
    );

  const get = fileSystem.readFileString(filePath).pipe(
    Effect.option,
    Effect.map((text) => Option.getOrElse(Option.flatMap(text, parseReading), () => UNAVAILABLE)),
    Effect.withSpan("GoogleCloudCredits.get"),
  );

  return { get } satisfies GoogleCloudCredits["Service"];
});

export const layer = Layer.effect(GoogleCloudCredits, make());
