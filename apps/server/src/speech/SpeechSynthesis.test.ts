import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { GeminiSpeechModel, ReadAloudVoice, SpeechSynthesisEvent } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as GeminiSpeech from "./GeminiSpeech.ts";
import * as PhononEngine from "./PhononEngine.ts";
import * as ReadAloudScript from "./readAloudScript.ts";
import * as SpeechCache from "./SpeechCache.ts";
import { SPEECH_SAMPLE_RATE } from "./speechText.ts";
import * as SpeechSynthesis from "./SpeechSynthesis.ts";

interface FakeEngineOptions {
  readonly onAcquire?: Effect.Effect<void>;
  readonly onSpeak?: (text: string) => Effect.Effect<void, PhononEngine.SpeechEngineError>;
  readonly downloadProgress?: ReadonlyArray<readonly [number, number]>;
  readonly write?: ReadAloudScript.ReadAloudScript["Service"]["write"];
  /** Without it, the host has no Gemini API key. */
  readonly gemini?: GeminiSpeech.GeminiSpeech["Service"]["speak"];
  readonly geminiModel?: GeminiSpeechModel;
}

/**
 * Speaks 100 samples per letter or sentence mark, so digits and dashes yield no audio. Without
 * `write`, no read aloud model is set.
 */
function layerFakes(options: FakeEngineOptions = {}) {
  const script = Layer.succeed(
    ReadAloudScript.ReadAloudScript,
    ReadAloudScript.ReadAloudScript.of({ write: options.write ?? (() => Effect.succeed(null)) }),
  );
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
  const gemini = Layer.succeed(
    GeminiSpeech.GeminiSpeech,
    GeminiSpeech.GeminiSpeech.of({
      speak:
        options.gemini ??
        (() => Stream.fail(new GeminiSpeech.GeminiSpeechError({ reason: "missing-key" }))),
      voices: Effect.succeed([]),
    }),
  );
  const settings = ServerSettings.ServerSettingsService.layerTest(
    options.geminiModel === undefined ? {} : { readAloudGeminiModel: options.geminiModel },
  );
  return Layer.mergeAll(engine, script, cache, gemini, settings);
}

/** Speaks 16-bit samples, 200 per letter or sentence mark, so Gemini audio stands apart. */
const fakeGemini =
  (spoken: string[] = []): GeminiSpeech.GeminiSpeech["Service"]["speak"] =>
  ({ text }) =>
    Stream.fromEffect(
      Effect.sync(() => {
        spoken.push(text);
        return new Uint8Array((text.match(/[\p{L}.!?]/gu)?.length ?? 0) * 400);
      }),
    );

const synthesize = (text: string, markdown?: string, voice: ReadAloudVoice = "default") =>
  Effect.gen(function* () {
    const speech = yield* SpeechSynthesis.SpeechSynthesis;
    return yield* speech
      .synthesize({ text, ...(markdown === undefined ? {} : { markdown }), voice })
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

  it.effect("speaks the reply as the read aloud model rewrites it, or the text without one", () => {
    const spoken: string[] = [];
    const layer = (written: string | null) =>
      SpeechSynthesis.layer.pipe(
        Layer.provide(
          layerFakes({
            onSpeak: (text) => Effect.sync(() => spoken.push(text)),
            write: (markdown, onWriting) =>
              written === null
                ? Effect.succeed(null)
                : onWriting.pipe(Effect.as(`${written}, from ${markdown.length} characters.`)),
          }),
        ),
      );
    return Effect.gen(function* () {
      const rewritten = yield* synthesize("Run vp i.", "Run `vp i`.").pipe(
        Effect.provide(layer("Run V P install")),
      );
      expect(summarize(rewritten).slice(0, 3)).toEqual([
        "wording 0/null",
        "starting 0/null",
        "generating 0/1",
      ]);
      yield* synthesize("Run vp i.", "Run `vp i`.").pipe(Effect.provide(layer(null)));
      expect(spoken).toEqual(["Run V P install, from 11 characters.", "Run vp i."]);
    });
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
    it.effect(
      "packs a reply into one Gemini streaming request without starting the local engine",
      () => {
        const spoken: string[] = [];
        return Effect.gen(function* () {
          const events = yield* synthesize("Hi you. Bye!", undefined, "gemini-kore");
          expect(summarize(events)).toEqual(["generating 0/1", "chunk 2000"]);
          expect(spoken).toEqual(["Hi you. Bye!"]);
        }).pipe(
          Effect.provide(
            SpeechSynthesis.layer.pipe(
              Layer.provide(
                layerFakes({
                  gemini: fakeGemini(spoken),
                  onAcquire: Effect.die("the local engine started"),
                }),
              ),
            ),
          ),
        );
      },
    );

    it.effect("never asks Gemini to speak a segment with nothing to say", () => {
      const spoken: string[] = [];
      return Effect.gen(function* () {
        const events = yield* synthesize("---", undefined, "gemini-kore");
        expect(summarize(events).filter((line) => line.startsWith("chunk"))).toEqual([]);
        expect(spoken).toEqual([]);
      }).pipe(
        Effect.provide(
          SpeechSynthesis.layer.pipe(Layer.provide(layerFakes({ gemini: fakeGemini(spoken) }))),
        ),
      );
    });

    it.effect(
      "switches from Flash to Flash-Lite on a rate limit before falling back to local",
      () => {
        const models: GeminiSpeechModel[] = [];
        return Effect.gen(function* () {
          const events = yield* synthesize("Hi you.", undefined, "gemini-kore");
          const chunks = events.flatMap((event) => (event.type === "chunk" ? [event] : []));
          expect(models).toEqual(["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"]);
          expect(chunks.map((chunk) => chunk.durationSeconds * SPEECH_SAMPLE_RATE)).toEqual([1200]);
          expect(chunks[0]?.notice).toBe("Gemini Flash hit a rate limit; switched to Flash-Lite.");
        }).pipe(
          Effect.provide(
            SpeechSynthesis.layer.pipe(
              Layer.provide(
                layerFakes({
                  onAcquire: Effect.die("the local engine started"),
                  gemini: (input) => {
                    models.push(input.model);
                    return input.model === "gemini-3.8-flash-tts"
                      ? Stream.fail(new GeminiSpeech.GeminiSpeechError({ reason: "rate-limit" }))
                      : fakeGemini()(input);
                  },
                }),
              ),
            ),
          ),
        );
      },
    );

    it.effect(
      "reads remaining segments with the local voice after Gemini fails on a later segment",
      () => {
        const longReply = Array.from(
          { length: 200 },
          (_, i) => `Sentence ${i} is spoken here.`,
        ).join(" ");
        return Effect.gen(function* () {
          const events = yield* synthesize(longReply, undefined, "gemini-kore");
          const chunks = events.flatMap((event) => (event.type === "chunk" ? [event] : []));
          expect(chunks.length).toBeGreaterThan(1);
          expect(chunks[0]?.notice).toBeUndefined();
          expect(
            chunks.some(
              (chunk) =>
                chunk.notice ===
                "Gemini's rate limit or quota was reached. Using the local voice instead.",
            ),
          ).toBe(true);
        }).pipe(
          Effect.provide(
            SpeechSynthesis.layer.pipe(
              Layer.provide(
                layerFakes({
                  gemini: (input) =>
                    input.text.startsWith("Sentence 0 ")
                      ? fakeGemini()(input)
                      : Stream.fail(new GeminiSpeech.GeminiSpeechError({ reason: "rate-limit" })),
                }),
              ),
            ),
          ),
        );
      },
    );

    it.effect("falls back to the local voice saying why once when Gemini fails on a segment", () =>
      Effect.gen(function* () {
        const events = yield* synthesize("Hi you. Bye now.", undefined, "gemini-kore");
        const chunks = events.flatMap((event) => (event.type === "chunk" ? [event] : []));
        expect(chunks.map((chunk) => chunk.durationSeconds * SPEECH_SAMPLE_RATE)).toEqual([
          600, 700,
        ]);
        expect(chunks[0]?.notice).toBe(
          "Gemini's rate limit or quota was reached. Using the local voice instead.",
        );
        expect(chunks[1]?.notice).toBeUndefined();
      }).pipe(
        Effect.provide(
          SpeechSynthesis.layer.pipe(
            Layer.provide(
              layerFakes({
                gemini: () =>
                  Stream.fail(new GeminiSpeech.GeminiSpeechError({ reason: "rate-limit" })),
              }),
            ),
          ),
        ),
      ),
    );

    it.effect("falls back from the first chunk when the host has no Gemini key", () =>
      Effect.gen(function* () {
        const events = yield* synthesize("Hi.", undefined, "gemini-kore");
        const chunk = events.find((event) => event.type === "chunk");
        expect(chunk?.type === "chunk" && chunk.durationSeconds * SPEECH_SAMPLE_RATE).toBe(300);
        expect(chunk?.type === "chunk" && chunk.notice).toBe(
          "This environment has no Gemini API key. Using the local voice instead.",
        );
      }).pipe(Effect.provide(SpeechSynthesis.layer.pipe(Layer.provide(layerFakes())))),
    );

    it.effect("replays segments from the cache, apart for each model", () => {
      const spoken: string[] = [];
      const speak = (geminiModel: GeminiSpeechModel) =>
        Effect.gen(function* () {
          const speech = yield* SpeechSynthesis.SpeechSynthesis;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* settings.updateSettings({ readAloudGeminiModel: geminiModel });
          yield* speech.synthesize({ text: "Hi.", voice: "gemini-puck" }).pipe(Stream.runDrain);
        });
      return Effect.gen(function* () {
        yield* speak("gemini-3.8-flash-tts");
        yield* speak("gemini-3.8-flash-tts");
        expect(spoken).toEqual(["Hi."]);
        yield* speak("gemini-3.8-flash-lite-tts");
        expect(spoken).toEqual(["Hi.", "Hi."]);
      }).pipe(
        Effect.provide(
          SpeechSynthesis.layer.pipe(
            Layer.provideMerge(layerFakes({ gemini: fakeGemini(spoken) })),
          ),
        ),
      );
    });
  });
});
