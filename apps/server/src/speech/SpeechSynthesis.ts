import {
  GEMINI_SPEECH_MODELS,
  isGeminiVoice,
  type GeminiLibraryVoice,
  type GeminiVoice,
  type SpeechSynthesisEvent,
  type SpeechSynthesisInput,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as GeminiSpeech from "./GeminiSpeech.ts";
import * as PhononEngine from "./PhononEngine.ts";
import * as ReadAloudScript from "./readAloudScript.ts";
import * as SpeechCache from "./SpeechCache.ts";
import {
  encodeWav,
  estimateRemainingSeconds,
  prepareSpeechText,
  SPEECH_SAMPLE_RATE,
  splitSpeechText,
  wavDurationSeconds,
  wavFromPcm16,
} from "./speechText.ts";

/** Gemini requests run this far ahead of playback, so a slow one rarely leaves a gap. */
const GEMINI_REQUESTS_IN_FLIGHT = 3;

type SpeechSynthesisFailure =
  | ReadAloudScript.ReadAloudScriptError
  | PhononEngine.SpeechModelDownloadError
  | PhononEngine.SpeechEngineError;

export class SpeechSynthesis extends Context.Service<
  SpeechSynthesis,
  {
    /**
     * Speaks `text`, or `markdown` as the read aloud model rewrites it, one sentence-sized WAV
     * chunk at a time. Local syntheses run one at a time, as each uses every core it can; Gemini
     * voices go to Gemini, and when it fails the rest falls back to the default local voice.
     */
    readonly synthesize: (
      input: SpeechSynthesisInput,
    ) => Stream.Stream<SpeechSynthesisEvent, SpeechSynthesisFailure>;
    /** The voices this host's Gemini API key can speak beyond the studio ones. */
    readonly geminiVoices: Effect.Effect<
      ReadonlyArray<GeminiLibraryVoice>,
      GeminiSpeech.GeminiSpeechError
    >;
  }
>()("t3/speech/SpeechSynthesis") {}

const make = Effect.gen(function* () {
  const engine = yield* PhononEngine.PhononEngine;
  const script = yield* ReadAloudScript.ReadAloudScript;
  const cache = yield* SpeechCache.SpeechCache;
  const gemini = yield* GeminiSpeech.GeminiSpeech;
  const settings = yield* ServerSettings.ServerSettingsService;
  const permit = yield* Semaphore.make(1);

  /**
   * Speaks `chunks` with Gemini, a few requests ahead of playback and in order. Returns null once
   * every chunk is delivered, or the first chunk Gemini failed on.
   */
  const speakWithGemini = Effect.fn("SpeechSynthesis.speakWithGemini")(function* (
    voice: GeminiVoice,
    chunks: ReadonlyArray<string>,
    progress: (index: number) => Effect.Effect<void>,
    deliver: (chunk: string, audio: Uint8Array, seconds: number) => Effect.Effect<void>,
  ) {
    const model = yield* settings.getSettings.pipe(
      Effect.map((current) => current.readAloudGeminiModel),
      Effect.orElseSucceed(() => GEMINI_SPEECH_MODELS[0]),
    );
    const keyOf = (chunk: string) => ["audio", "gemini", model, voice, chunk];
    const generate = (chunk: string) =>
      cache.get(keyOf(chunk)).pipe(
        Effect.flatMap((hit) => {
          const seconds = hit && wavDurationSeconds(hit);
          if (hit && seconds !== null) return Effect.succeed({ audio: hit, seconds });
          // Gemini answers a lone symbol with no audio, which would read as a failure.
          if (!/[\p{L}\p{N}]/u.test(chunk))
            return Effect.succeed({ audio: new Uint8Array(), seconds: 0 });
          return gemini.speak({ text: chunk, voice, model }).pipe(
            Effect.map(wavFromPcm16),
            // Saved before it is sent, so a listener who stops after it keeps it.
            Effect.tap((audio) => cache.set(keyOf(chunk), audio)),
            Effect.map((audio) => ({ audio, seconds: wavDurationSeconds(audio) ?? 0 })),
          );
        }),
        Effect.result,
      );
    const outcome: { failure: { index: number; error: GeminiSpeech.GeminiSpeechError } | null } = {
      failure: null,
    };
    let index = 0;
    yield* progress(0);
    yield* Stream.fromIterable(chunks).pipe(
      Stream.mapEffect(generate, { concurrency: GEMINI_REQUESTS_IN_FLIGHT }),
      Stream.takeUntil(Result.isFailure),
      Stream.runForEach((result) => {
        if (Result.isFailure(result)) {
          outcome.failure = { index, error: result.failure };
          return Effect.void;
        }
        const chunk = chunks[index]!;
        index += 1;
        return deliver(chunk, result.success.audio, result.success.seconds).pipe(
          Effect.andThen(index < chunks.length ? progress(index) : Effect.void),
        );
      }),
    );
    return outcome.failure;
  });

  const synthesize: SpeechSynthesis["Service"]["synthesize"] = ({ text, markdown, voice }) =>
    Stream.callback<SpeechSynthesisEvent, SpeechSynthesisFailure>(
      (queue: Queue.Queue<SpeechSynthesisEvent, SpeechSynthesisFailure | Cause.Done>) => {
        const emit = (event: SpeechSynthesisEvent) => Queue.offer(queue, event).pipe(Effect.asVoid);
        const spoken =
          markdown === undefined
            ? Effect.succeed(text)
            : script
                .write(
                  markdown,
                  emit({ type: "progress", stage: "wording", completed: 0, total: null }),
                )
                .pipe(Effect.map((written) => written ?? text));
        const speak = Effect.fn("SpeechSynthesis.speak")(function* (speech: string) {
          const chunks = splitSpeechText(prepareSpeechText(speech));
          const generated = { characters: 0, seconds: 0 };
          const localVoice = isGeminiVoice(voice) ? "default" : voice;
          const keyOf = (chunk: string) => [
            "audio",
            PhononEngine.SPEECH_ENGINE_REVISION,
            localVoice,
            chunk,
          ];
          let notice: string | undefined;
          const progress = (index: number) =>
            emit({
              type: "progress",
              stage: "generating",
              completed: index,
              total: chunks.length,
              ...(index > 0
                ? {
                    estimatedDurationSeconds:
                      generated.seconds + estimateRemainingSeconds(chunks.slice(index), generated),
                  }
                : {}),
            });
          const deliver = Effect.fn("SpeechSynthesis.deliver")(function* (
            chunk: string,
            audio: Uint8Array,
            seconds: number,
          ) {
            generated.characters += chunk.length;
            generated.seconds += seconds;
            // Text with nothing to pronounce, such as a lone symbol, yields no audio.
            if (seconds === 0) return;
            const told = notice;
            notice = undefined;
            yield* emit({
              type: "chunk",
              audio,
              durationSeconds: seconds,
              ...(told === undefined ? {} : { notice: told }),
            });
          });
          const cached = (chunk: string) =>
            cache.get(keyOf(chunk)).pipe(
              Effect.map((audio) => {
                const seconds = audio && wavDurationSeconds(audio);
                return audio && seconds !== null ? { audio, seconds } : null;
              }),
            );
          let index = 0;
          if (isGeminiVoice(voice)) {
            const failure = yield* speakWithGemini(voice, chunks, progress, deliver);
            if (failure === null) return;
            index = failure.index;
            notice = `${failure.error.message} Using the local voice instead.`;
            yield* Effect.logWarning("Gemini speech failed; using the local voice").pipe(
              Effect.annotateLogs({ reason: failure.error.reason }),
            );
          }
          // Chunks heard before play at once, without waiting behind another synthesis.
          for (; index < chunks.length; index++) {
            const hit = yield* cached(chunks[index]!);
            if (hit === null) break;
            yield* progress(index);
            yield* deliver(chunks[index]!, hit.audio, hit.seconds);
          }
          if (index === chunks.length) return;
          yield* emit({ type: "progress", stage: "starting", completed: 0, total: null });
          yield* permit.withPermit(
            Effect.scoped(
              Effect.gen(function* () {
                const session = yield* engine.acquire({
                  voice: localVoice,
                  onDownloadProgress: (completed, total) =>
                    emit({ type: "progress", stage: "downloading-model", completed, total }),
                });
                for (; index < chunks.length; index++) {
                  const chunk = chunks[index]!;
                  yield* progress(index);
                  const hit = yield* cached(chunk);
                  if (hit !== null) {
                    yield* deliver(chunk, hit.audio, hit.seconds);
                    continue;
                  }
                  const samples = yield* session.speak(chunk);
                  const audio = encodeWav(samples);
                  // Saved before it is sent, so a listener who stops after it keeps it.
                  yield* cache.set(keyOf(chunk), audio);
                  yield* deliver(chunk, audio, samples.length / SPEECH_SAMPLE_RATE);
                }
              }),
            ),
          );
        });
        return spoken.pipe(
          Effect.flatMap(speak),
          Effect.catch((error) => Queue.fail(queue, error)),
          Effect.andThen(Queue.end(queue)),
          Effect.forkScoped,
        );
      },
    );

  return SpeechSynthesis.of({ synthesize, geminiVoices: gemini.voices });
});

export const layer = Layer.effect(SpeechSynthesis, make);
