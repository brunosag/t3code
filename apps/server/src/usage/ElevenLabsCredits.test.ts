import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as ElevenLabsCredits from "./ElevenLabsCredits.ts";

it.effect("reads the account at most once a minute and keeps its last reading when it fails", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-23T13:00:00.000Z"));
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const keys: Array<string | undefined> = [];
    let status = 200;
    const http = HttpClient.make((request) => {
      keys.push(request.headers["xi-api-key"]);
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json(
            {
              character_count: 13_064,
              character_limit: 40_159,
              next_character_count_reset_unix: 1_798_211_250,
              character_refresh_period: "monthly_period",
              voice_slots_used: 7,
              voice_limit: 10,
            },
            { status },
          ),
        ),
      );
    });
    const { get } = yield* ElevenLabsCredits.make().pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provideService(HostProcess.Environment, { XDG_CONFIG_HOME: home }),
    );

    expect(yield* get).toEqual({ available: false });
    expect(keys).toEqual([]);

    yield* fs.makeDirectory(`${home}/elevenlabs`);
    yield* fs.writeFileString(`${home}/elevenlabs/api-key`, "key\n");
    yield* TestClock.adjust("1 minute");
    const reading = yield* get;
    expect(reading).toEqual({
      available: true,
      checkedAt: "2026-12-23T13:01:00.000Z",
      used: 13_064,
      limit: 40_159,
      startsAt: "2026-11-25T15:07:30.000Z",
      resetsAt: "2026-12-25T15:07:30.000Z",
      voices: { used: 7, limit: 10 },
    });
    yield* get;
    expect(keys).toEqual(["key"]);

    status = 500;
    yield* TestClock.adjust("1 minute");
    expect(yield* get).toEqual(reading);
    expect(keys).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
