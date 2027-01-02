import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as GoogleCloudCredits from "./GoogleCloudCredits.ts";

it.effect("serves the billing reading with the apps' calls, and without them when unreadable", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cache = yield* fs.makeTempDirectoryScoped();
    const { get } = yield* GoogleCloudCredits.make().pipe(
      Effect.provideService(HostProcess.Environment, { XDG_CACHE_HOME: cache }),
    );
    const calls = [
      {
        at: "2026-12-31T00:51:31.194Z",
        app: "Shin",
        purpose: "transcribe",
        model: "gemini-4-neon",
        tokens: { input: 3887, output: 908, cached: 0 },
      },
    ];
    yield* fs.writeFileString(`${cache}/gcp-calls.json`, JSON.stringify(calls));
    expect((yield* get).available).toBe(false);

    const charge = {
      day: "2026-12-30",
      app: "Shin",
      model: "gemini-4-neon",
      cost: 0.1649,
      covered: 0,
      tokens: { output: { count: 908, cost: 0.088845 } },
    };
    yield* fs.writeFileString(
      `${cache}/gcp-credits.json`,
      JSON.stringify({ version: 1, currency: "BRL", credits: [], charges: [charge] }),
    );
    expect(yield* get).toMatchObject({ available: true, charges: [charge], calls });

    yield* fs.writeFileString(`${cache}/gcp-calls.json`, "[{");
    const without = yield* get;
    expect(without.charges).toEqual([charge]);
    expect(without.calls).toBeUndefined();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
