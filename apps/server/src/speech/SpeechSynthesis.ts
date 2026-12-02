import {
  GEMINI_SPEECH_MODELS,
  isGeminiVoice,
  type GeminiLibraryVoice,
  type GeminiSpeechModel,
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
  concatBytes,
  createPcmChunkSlicer,
  encodeWav,
  estimateRemainingSeconds,
  prepareSpeechText,
  SPEECH_SAMPLE_RATE,
  splitGeminiSpeechText,
  splitSpeechText,
  wavDurationSeconds,
  wavFromPcm16,
} from "./speechText.ts";

const GEMINI_FLASH_MODEL = GEMINI_SPEECH_MODELS[0];
const GEMINI_FLASH_LITE_MODEL = GEMINI_SPEECH_MODELS[1];

type SpeechSynthesisFailure =
  | ReadAloudScript.ReadAloudScriptError
  | PhononEngine.SpeechModelDownloadError
  | PhononEngine.SpeechEngineError;

export class SpeechSynthesis extends Context.Service<
  SpeechSynthesis,
  {
    /**
     * Speaks `text`, or `markdown` as the read aloud model rewrites it, one WAV chunk at a time.
     * Local syntheses run one at a time, as each uses every core it can; Gemini voices stream
     * large segments sequentially with rate-limit fallback to Flash-Lite and then the local voice.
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
          const prepared = prepareSpeechText(speech);
          const generated = { characters: 0, seconds: 0 };
          const localVoice = isGeminiVoice(voice) ? "default" : voice;
          const localKeyOf = (chunk: string) => [
            "audio",
            PhononEngine.SPEECH_ENGINE_REVISION,
            localVoice,
            chunk,
          ];
          let notice: string | undefined;

          const emitProgress = (index: number, items: ReadonlyArray<string>) =>
            emit({
              type: "progress",
              stage: "generating",
              completed: index,
              total: items.length,
              ...(index > 0
                ? {
                    estimatedDurationSeconds:
                      generated.seconds + estimateRemainingSeconds(items.slice(index), generated),
                  }
                : {}),
            });

          const deliverAudio = Effect.fn("SpeechSynthesis.deliverAudio")(function* (
            audio: Uint8Array,
            seconds: number,
          ) {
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

          const deliverLocal = (chunk: string, audio: Uint8Array, seconds: number) =>
            Effect.sync(() => {
              generated.characters += chunk.length;
            }).pipe(Effect.andThen(deliverAudio(audio, seconds)));

          const speakWithGemini = Effect.fn("SpeechSynthesis.speakWithGemini")(function* (
            geminiVoice: GeminiVoice,
            segments: ReadonlyArray<string>,
          ) {
            let activeModel: GeminiSpeechModel = yield* settings.getSettings.pipe(
              Effect.map((current) => current.readAloudGeminiModel),
              Effect.orElseSucceed(() => GEMINI_FLASH_MODEL),
            );
            const keyOf = (model: GeminiSpeechModel, segment: string) => [
              "audio",
              "gemini",
              model,
              geminiVoice,
              segment,
            ];
            const slicer = createPcmChunkSlicer();

            const deliverPcmSlice = (pcm: Uint8Array) => {
              const audio = wavFromPcm16(pcm);
              return deliverAudio(audio, pcm.byteLength / 2 / SPEECH_SAMPLE_RATE);
            };

            const speakSegment = Effect.fn("SpeechSynthesis.speakGeminiSegment")(function* (
              model: GeminiSpeechModel,
              segment: string,
            ): Effect.fn.Return<
              | { readonly ok: true }
              | {
                  readonly ok: false;
                  readonly error: GeminiSpeech.GeminiSpeechError;
                  readonly emittedAny: boolean;
                }
            > {
              // Gemini answers a lone symbol with no audio, which would read as a failure.
              if (!/[\p{L}\p{N}]/u.test(segment)) return { ok: true };
              const hit = yield* cache.get(keyOf(model, segment));
              const cachedSeconds = hit && wavDurationSeconds(hit);
              if (hit && cachedSeconds !== null) {
                const pcm = hit.subarray(44);
                const slices = slicer.push(pcm);
                const tail = slicer.flush();
                if (slices.length === 0 && tail !== null && tail.byteLength === pcm.byteLength) {
                  yield* deliverAudio(hit, cachedSeconds);
                } else {
                  for (const slice of slices) yield* deliverPcmSlice(slice);
                  if (tail !== null) yield* deliverPcmSlice(tail);
                }
                generated.characters += segment.length;
                return { ok: true };
              }

              let emittedAny = false;
              const rawParts: Uint8Array[] = [];
              const streamResult = yield* gemini
                .speak({ text: segment, voice: geminiVoice, model })
                .pipe(
                  Stream.runForEach((pcm) =>
                    Effect.gen(function* () {
                      rawParts.push(pcm);
                      for (const slice of slicer.push(pcm)) {
                        emittedAny = true;
                        yield* deliverPcmSlice(slice);
                      }
                    }),
                  ),
                  Effect.result,
                );

              if (Result.isFailure(streamResult)) {
                const tail = slicer.flush();
                if (emittedAny && tail !== null) yield* deliverPcmSlice(tail);
                return { ok: false, error: streamResult.failure, emittedAny };
              }

              const tail = slicer.flush();
              if (tail !== null) yield* deliverPcmSlice(tail);
              const fullPcm = concatBytes(rawParts);
              if (fullPcm.byteLength >= 2) {
                // Saved before moving on, so a listener who stops after this segment keeps it.
                yield* cache.set(keyOf(model, segment), wavFromPcm16(fullPcm));
              }
              generated.characters += segment.length;
              return { ok: true };
            });

            for (let index = 0; index < segments.length; index++) {
              const segment = segments[index]!;
              yield* emitProgress(index, segments);
              let outcome = yield* speakSegment(activeModel, segment);
              if (
                !outcome.ok &&
                !outcome.emittedAny &&
                outcome.error.reason === "rate-limit" &&
                activeModel === GEMINI_FLASH_MODEL
              ) {
                activeModel = GEMINI_FLASH_LITE_MODEL;
                notice = "Gemini Flash hit a rate limit; switched to Flash-Lite.";
                yield* Effect.logWarning("Gemini Flash rate-limited; switching to Flash-Lite");
                outcome = yield* speakSegment(activeModel, segment);
              }
              if (!outcome.ok) {
                const remaining = segments.slice(outcome.emittedAny ? index + 1 : index);
                return { remaining, error: outcome.error };
              }
            }
            return null;
          });

          let localChunks: ReadonlyArray<string>;
          if (isGeminiVoice(voice)) {
            const segments = splitGeminiSpeechText(prepared);
            const failure = yield* speakWithGemini(voice, segments);
            if (failure === null) return;
            notice = `${failure.error.message} Using the local voice instead.`;
            yield* Effect.logWarning("Gemini speech failed; using the local voice").pipe(
              Effect.annotateLogs({ reason: failure.error.reason }),
            );
            localChunks =
              failure.remaining.length > 0 ? splitSpeechText(failure.remaining.join("\n")) : [];
          } else {
            localChunks = splitSpeechText(prepared);
          }

          if (localChunks.length === 0) return;

          const cachedLocal = (chunk: string) =>
            cache.get(localKeyOf(chunk)).pipe(
              Effect.map((audio) => {
                const seconds = audio && wavDurationSeconds(audio);
                return audio && seconds !== null ? { audio, seconds } : null;
              }),
            );

          let index = 0;
          // Chunks heard before play at once, without waiting behind another synthesis.
          for (; index < localChunks.length; index++) {
            const hit = yield* cachedLocal(localChunks[index]!);
            if (hit === null) break;
            yield* emitProgress(index, localChunks);
            yield* deliverLocal(localChunks[index]!, hit.audio, hit.seconds);
          }
          if (index === localChunks.length) return;
          yield* emit({ type: "progress", stage: "starting", completed: 0, total: null });
          yield* permit.withPermit(
            Effect.scoped(
              Effect.gen(function* () {
                const session = yield* engine.acquire({
                  voice: localVoice,
                  onDownloadProgress: (completed, total) =>
                    emit({ type: "progress", stage: "downloading-model", completed, total }),
                });
                for (; index < localChunks.length; index++) {
                  const chunk = localChunks[index]!;
                  yield* emitProgress(index, localChunks);
                  const hit = yield* cachedLocal(chunk);
                  if (hit !== null) {
                    yield* deliverLocal(chunk, hit.audio, hit.seconds);
                    continue;
                  }
                  const samples = yield* session.speak(chunk);
                  const audio = encodeWav(samples);
                  // Saved before it is sent, so a listener who stops after it keeps it.
                  yield* cache.set(localKeyOf(chunk), audio);
                  yield* deliverLocal(chunk, audio, samples.length / SPEECH_SAMPLE_RATE);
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
