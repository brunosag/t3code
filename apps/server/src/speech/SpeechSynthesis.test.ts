import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { ReadAloudModel, ReadAloudVoice } from "@t3tools/contracts/settings";
import type { SpeechSynthesisEvent } from "@t3tools/contracts/speechSynthesis";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PhononEngine from "./PhononEngine.ts";
import * as SpeechCache from "./SpeechCache.ts";
import { SPEECH_SAMPLE_RATE } from "./speechText.ts";
import * as SpeechSynthesis from "./SpeechSynthesis.ts";
import * as VoiceService from "./VoiceService.ts";

interface FakeOptions {
  readonly onAcquire?: Effect.Effect<void>;
  readonly onSpeak?: (text: string) => Effect.Effect<void, PhononEngine.SpeechEngineError>;
  readonly downloadProgress?: ReadonlyArray<readonly [number, number]>;
  /** The voice service's script of a reply; null refuses it. */
  readonly script?: (markdown: string) => ReadonlyArray<string> | null;
  /** The voice service's reading: its NDJSON lines. Without it, the key's limit is reached. */
  readonly speak?: (
    parts: ReadonlyArray<string>,
    voice: string,
    model: string,
  ) => ReadonlyArray<object>;
  /** The shared voice. */
  readonly voice?: () => string;
}

const refused = (reason: string) =>
  Response.json({ error: "Down.", reason, usage: [] }, { status: 503 });

/** The voice service beside the server, answering as `options` say. */
const fakeVoiceService =
  (options: FakeOptions): typeof fetch =>
  async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body ? JSON.parse(await new Response(init.body).text()) : {};
    if (path === "/settings")
      return Response.json({ voice: options.voice?.() ?? "iapetus", dictionary: [] });
    if (path === "/script") {
      const parts = options.script?.(body.markdown);
      return parts ? Response.json({ parts, usage: [] }) : refused("unavailable");
    }
    if (path === "/speak") {
      if (body.model !== "lite" && body.model !== "flash") return refused("bad-request");
      const lines = options.speak?.(body.parts, body.voice, body.model) ?? [
        { audio: Buffer.from(new Uint8Array(2400)).toString("base64") },
        { done: "limit", error: "Limit reached.", usage: [] },
      ];
      return new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    }
    return refused("bad-request");
  };

/** Speaks 100 samples per letter or sentence mark, so digits and dashes yield no audio. */
function layerFakes(options: FakeOptions = {}) {
  const engine = Layer.succeed(
    PhononEngine.PhononEngine,
    PhononEngine.PhononEngine.of({
      acquire: ({ onDownloadProgress }) =>
        Effect.gen(function* () {
          for (const [completed, total] of options.downloadProgress ?? []) {
            yield* onDownloadProgress(completed, total);
          }
          yield* options.onAcquire ?? Effect.void;
          return {
            speak: (text) =>
              (options.onSpeak?.(text) ?? Effect.void).pipe(
                Effect.as(
                  new Float32Array((text.match(/[\p{L}.!?]/gu)?.length ?? 0) * 100).fill(0.5),
                ),
              ),
          };
        }),
    }),
  );
  const cache = Layer.effect(
    SpeechCache.SpeechCache,
    FileSystem.FileSystem.use((fs) => fs.makeTempDirectoryScoped()).pipe(
      Effect.flatMap((directory) => SpeechCache.makeAt(directory)),
    ),
  ).pipe(Layer.provide(NodeServices.layer));
  const voice = VoiceService.layer.pipe(
    Layer.provide(SecretResolverLayer.layer),
    Layer.provide(NodeCrypto.layerSecureRandom),
    Layer.provide(NodeServices.layer),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        cloudSpeechCredentials: { openai: "", xai: "", openrouter: "", gemini: "gemini-key" },
      }),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fakeVoiceService(options))),
  );
  return Layer.mergeAll(engine, cache, voice);
}

/** Says 16-bit samples, 200 per letter or sentence mark, so Gemini audio stands apart. */
const fakeSpeak =
  (spoken: string[] = []) =>
  (parts: ReadonlyArray<string>, voice: string, model: string) => {
    const text = parts.join(" ");
    spoken.push(`${voice}/${model}: ${text}`);
    const audio = new Uint8Array((text.match(/[\p{L}.!?]/gu)?.length ?? 0) * 400);
    return [{ audio: Buffer.from(audio).toString("base64") }, { done: "ok", usage: [] }];
  };

const synthesize = (
  text: string,
  markdown?: string,
  voice: ReadAloudVoice = "default",
  model?: ReadAloudModel,
) =>
  Effect.gen(function* () {
    const speech = yield* SpeechSynthesis.SpeechSynthesis;
    return yield* speech
      .synthesize({
        text,
        ...(markdown === undefined ? {} : { markdown }),
        voice,
        ...(model === undefined ? {} : { model }),
      })
      .pipe(Stream.runCollect);
  });

const summarize = (events: ReadonlyArray<SpeechSynthesisEvent>) =>
  events.map((event) =>
    event.type === "chunk"
      ? `chunk ${event.durationSeconds * SPEECH_SAMPLE_RATE}`
      : `${event.stage} ${event.completed}/${event.total}`,
  );

describe("SpeechSynthesis", () => {
  it.effect("streams one WAV chunk per sentence after its progress event", () =>
    Effect.gen(function* () {
      const events = yield* synthesize("Hi you. Bye!");
      expect(summarize(events)).toEqual([
        "starting 0/null",
        "generating 0/2",
        // Five letters and the period.
        "chunk 600",
        "generating 1/2",
        "chunk 400",
      ]);
      const chunk = events.find((event) => event.type === "chunk");
      expect(chunk?.type === "chunk" && new TextDecoder().decode(chunk.audio.subarray(0, 4))).toBe(
        "RIFF",
      );
    }).pipe(Effect.provide(SpeechSynthesis.layer.pipe(Layer.provide(layerFakes())))),
  );

  it.effect("speaks the reply as the voice service scripts it, once, and fails saying why", () => {
    const spoken: string[] = [];
    const scripted: string[] = [];
    const layer = SpeechSynthesis.layer.pipe(
      Layer.provide(
        layerFakes({
          onSpeak: (text) => Effect.sync(() => spoken.push(text)),
          script: (markdown) => {
            if (markdown.includes("fail")) return null;
            scripted.push(markdown);
            return ["Run V P install.", `From ${markdown.length} characters.`];
          },
        }),
      ),
    );
    return Effect.gen(function* () {
      const first = yield* synthesize("Run vp i.", "Run `vp i`.");
      expect(summarize(first).slice(0, 3)).toEqual([
        "wording 0/null",
        "starting 0/null",
        "generating 0/2",
      ]);
      const again = yield* synthesize("Run vp i.", "Run `vp i`.");
      expect(summarize(again)[0]).toBe("generating 0/2");
      expect(scripted).toEqual(["Run `vp i`."]);
      expect(spoken).toEqual(["Run V P install.", "From 11 characters."]);
      expect(yield* synthesize("", "fail").pipe(Effect.flip)).toMatchObject({
        _tag: "SpeechSynthesisError",
        reason: "wording",
        message: "Couldn't rewrite this reply for speech: Down.",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("estimates the whole response at the rate of the audio generated so far", () =>
    Effect.gen(function* () {
      const events = yield* synthesize("Hi you. Bye now. Ok.");
      const estimates = events.flatMap((event) =>
        event.type === "progress" && event.stage === "generating"
          ? [event.estimatedDurationSeconds]
          : [],
      );
      // Before any audio, at the default rate; then "Hi you." is 7 characters in 600 samples, and
      // "Bye now. Ok." follows at that rate.
      expect(estimates[0]).toBeCloseTo((7 + 12) / 15);
      expect(estimates[1]).toBeCloseTo((600 / SPEECH_SAMPLE_RATE) * (1 + 12 / 7));
    }).pipe(Effect.provide(SpeechSynthesis.layer.pipe(Layer.provide(layerFakes())))),
  );

  it.effect("reports model download progress before generating", () =>
    Effect.gen(function* () {
      const events = yield* synthesize("Hi.");
      expect(summarize(events).slice(0, 3)).toEqual([
        "starting 0/null",
        "downloading-model 10/100",
        "downloading-model 100/100",
      ]);
    }).pipe(
      Effect.provide(
        SpeechSynthesis.layer.pipe(
          Layer.provide(
            layerFakes({
              downloadProgress: [
                [10, 100],
                [100, 100],
              ],
            }),
          ),
        ),
      ),
    ),
  );

  it.effect("skips text with nothing to pronounce", () =>
    Effect.gen(function* () {
      const events = yield* synthesize("Hello. 123 ---");
      expect(summarize(events).filter((line) => line.startsWith("chunk"))).toEqual(["chunk 600"]);
    }).pipe(Effect.provide(SpeechSynthesis.layer.pipe(Layer.provide(layerFakes())))),
  );

  it.effect("fails the stream when the engine fails", () =>
    Effect.gen(function* () {
      const error = yield* synthesize("Hello.").pipe(Effect.flip);
      expect(error).toBeInstanceOf(PhononEngine.SpeechEngineError);
    }).pipe(
      Effect.provide(
        SpeechSynthesis.layer.pipe(
          Layer.provide(
            layerFakes({
              onSpeak: () =>
                Effect.fail(new PhononEngine.SpeechEngineError({ operation: "speak" })),
            }),
          ),
        ),
      ),
    ),
  );

  it.effect("runs one synthesis at a time on a host", () => {
    const firstInferring = Deferred.makeUnsafe<void>();
    const releaseFirst = Deferred.makeUnsafe<void>();
    const log: string[] = [];
    return Effect.gen(function* () {
      const first = yield* synthesize("First.").pipe(
        Effect.andThen(Effect.sync(() => log.push("first done"))),
        Effect.forkChild,
      );
      yield* Deferred.await(firstInferring);
      const second = yield* synthesize("Second.").pipe(Effect.forkChild);
      // Without the permit, the second request would reach the engine within these turns.
      yield* Effect.repeat(Effect.yieldNow, { times: 20 });
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      expect(log).toEqual(["acquire", "first done", "acquire"]);
    }).pipe(
      Effect.provide(
        SpeechSynthesis.layer.pipe(
          Layer.provide(
            layerFakes({
              onAcquire: Effect.sync(() => log.push("acquire")),
              onSpeak: () =>
                log.length === 1
                  ? Deferred.succeed(firstInferring, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseFirst)),
                    )
                  : Effect.void,
            }),
          ),
        ),
      ),
    );
  });

  it.effect("replays sentences heard before from the cache, without the engine", () => {
    const log: string[] = [];
    return Effect.gen(function* () {
      const first = yield* synthesize("Hi you. Bye!");
      const again = yield* synthesize("Hi you. Bye!");
      expect(summarize(again)).toEqual([
        "generating 0/2",
        "chunk 600",
        "generating 1/2",
        "chunk 400",
      ]);
      expect(again.filter((event) => event.type === "chunk")).toEqual(
        first.filter((event) => event.type === "chunk"),
      );
      // A new sentence after cached ones starts the engine for that sentence alone.
      yield* synthesize("Hi you. See you!");
      expect(log).toEqual(["acquire", "Hi you.", "Bye!", "acquire", "See you!"]);
    }).pipe(
      Effect.provide(
        SpeechSynthesis.layer.pipe(
          Layer.provide(
            layerFakes({
              onAcquire: Effect.sync(() => log.push("acquire")),
              onSpeak: (text) => Effect.sync(() => log.push(text)),
            }),
          ),
        ),
      ),
    );
  });

  it.effect("keeps the sentences of a stopped synthesis for the next one", () => {
    const spoken: string[] = [];
    return Effect.gen(function* () {
      const speech = yield* SpeechSynthesis.SpeechSynthesis;
      yield* speech.synthesize({ text: "Hi you. Bye!", voice: "default" }).pipe(
        Stream.filter((event) => event.type === "chunk"),
        Stream.take(1),
        Stream.runDrain,
      );
      yield* synthesize("Hi you. Bye!");
      expect(spoken.filter((text) => text === "Hi you.")).toHaveLength(1);
    }).pipe(
      Effect.provide(
        SpeechSynthesis.layer.pipe(
          Layer.provide(layerFakes({ onSpeak: (text) => Effect.sync(() => spoken.push(text)) })),
        ),
      ),
    );
  });

  it.effect("caches each voice apart", () => {
    const spoken: string[] = [];
    return Effect.gen(function* () {
      const speech = yield* SpeechSynthesis.SpeechSynthesis;
      yield* synthesize("Hi.");
      yield* speech.synthesize({ text: "Hi.", voice: "zoey" }).pipe(Stream.runDrain);
      expect(spoken).toEqual(["Hi.", "Hi."]);
    }).pipe(
      Effect.provide(
        SpeechSynthesis.layer.pipe(
          Layer.provide(layerFakes({ onSpeak: (text) => Effect.sync(() => spoken.push(text)) })),
        ),
      ),
    );
  });

  describe("with a Gemini voice", () => {
    it.effect("says the reply in the shared voice in one request, without the local engine", () => {
      const spoken: string[] = [];
      return Effect.gen(function* () {
        const events = yield* synthesize("Hi you. Bye!", undefined, "gemini-kore");
        expect(summarize(events)).toEqual(["generating 0/null", "chunk 2000"]);
        expect(spoken).toEqual(["iapetus/lite: Hi you. Bye!"]);
      }).pipe(
        Effect.provide(
          SpeechSynthesis.layer.pipe(
            Layer.provide(
              layerFakes({
                speak: fakeSpeak(spoken),
                onAcquire: Effect.die("the local engine started"),
              }),
            ),
          ),
        ),
      );
    });

    it.effect("never asks to say a reply with nothing to say", () => {
      const spoken: string[] = [];
      return Effect.gen(function* () {
        const events = yield* synthesize("---", undefined, "gemini-kore");
        expect(summarize(events)).toEqual([]);
        expect(spoken).toEqual([]);
      }).pipe(
        Effect.provide(
          SpeechSynthesis.layer.pipe(Layer.provide(layerFakes({ speak: fakeSpeak(spoken) }))),
        ),
      );
    });

    it.effect("plays what was said before a failure, then fails saying why", () =>
      Effect.gen(function* () {
        const speech = yield* SpeechSynthesis.SpeechSynthesis;
        const events: SpeechSynthesisEvent[] = [];
        const error = yield* speech.synthesize({ text: "Hi.", voice: "gemini-kore" }).pipe(
          Stream.runForEach((event) => Effect.sync(() => events.push(event))),
          Effect.flip,
        );
        expect(summarize(events)).toEqual(["generating 0/null", "chunk 1200"]);
        expect(error).toMatchObject({ _tag: "SpeechSynthesisError", message: "Limit reached." });
      }).pipe(
        Effect.provide(
          SpeechSynthesis.layer.pipe(
            Layer.provide(
              layerFakes({
                onAcquire: Effect.die("the local engine started"),
              }),
            ),
          ),
        ),
      ),
    );

    it.effect("replays a reading from the cache, apart for each shared voice and model", () => {
      const spoken: string[] = [];
      let shared = "iapetus";
      return Effect.gen(function* () {
        const first = yield* synthesize("Hi.", undefined, "gemini-kore");
        const again = yield* synthesize("Hi.", undefined, "gemini-puck");
        expect(again).toEqual(first);
        yield* synthesize("Hi.", undefined, "gemini-kore", "flash");
        shared = "charon";
        yield* synthesize("Hi.", undefined, "gemini-kore");
        expect(spoken).toEqual(["iapetus/lite: Hi.", "iapetus/flash: Hi.", "charon/lite: Hi."]);
      }).pipe(
        Effect.provide(
          SpeechSynthesis.layer.pipe(
            Layer.provide(layerFakes({ speak: fakeSpeak(spoken), voice: () => shared })),
          ),
        ),
      );
    });
  });
});
