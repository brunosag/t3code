import { DEFAULT_READ_ALOUD_MODEL, isGeminiVoice } from "@t3tools/contracts/settings";
import {
  SpeechSynthesisError,
  type SpeechSynthesisEvent,
  type SpeechSynthesisInput,
} from "@t3tools/contracts/speechSynthesis";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as PhononEngine from "./PhononEngine.ts";
import * as SpeechCache from "./SpeechCache.ts";
import {
  concatBytes,
  createPcmChunkSlicer,
  encodeWav,
  estimateRemainingSeconds,
  prepareSpeechText,
  SPEECH_SAMPLE_RATE,
  splitSpeechText,
  wavDurationSeconds,
  wavFromPcm16,
} from "./speechText.ts";
import * as VoiceService from "./VoiceService.ts";

type SpeechSynthesisFailure =
  | SpeechSynthesisError
  | PhononEngine.SpeechModelDownloadError
  | PhononEngine.SpeechEngineError;

const PartsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeParts = Schema.decodeUnknownOption(PartsJson);
const encodeParts = Schema.encodeOption(PartsJson);

export class SpeechSynthesis extends Context.Service<
  SpeechSynthesis,
  {
    /**
     * Speaks `text`, or `markdown` as the voice service scripts it, one WAV chunk at a time. A
     * Gemini voice is the user's shared voice, said by the voice service in one request; local
     * syntheses run one at a time, as each uses every core it can.
     */
    readonly synthesize: (
      input: SpeechSynthesisInput,
    ) => Stream.Stream<SpeechSynthesisEvent, SpeechSynthesisFailure>;
  }
>()("t3/speech/SpeechSynthesis") {}

const make = Effect.gen(function* () {
  const engine = yield* PhononEngine.PhononEngine;
  const cache = yield* SpeechCache.SpeechCache;
  const voiceService = yield* VoiceService.VoiceService;
  const permit = yield* Semaphore.make(1);

  /** The reply as a voice reads it, scripted once and kept. */
  const script = Effect.fn("SpeechSynthesis.script")(function* (
    markdown: string,
    onWriting: Effect.Effect<void>,
  ) {
    const key = ["voice-script", markdown];
    const cached = yield* cache.get(key);
    const known = cached === null ? Option.none() : decodeParts(new TextDecoder().decode(cached));
    if (Option.isSome(known)) return known.value;
    yield* onWriting;
    const parts = yield* voiceService.script(markdown).pipe(
      Effect.mapError(
        (error) =>
          new SpeechSynthesisError({
            reason: "wording",
            message: `Couldn't rewrite this reply for speech: ${error.message}`,
          }),
      ),
    );
    const saved = encodeParts(parts);
    if (Option.isSome(saved)) yield* cache.set(key, new TextEncoder().encode(saved.value));
    return parts;
  });

  const synthesize: SpeechSynthesis["Service"]["synthesize"] = ({
    text,
    markdown,
    voice,
    model = DEFAULT_READ_ALOUD_MODEL,
  }) =>
    Stream.callback<SpeechSynthesisEvent, SpeechSynthesisFailure>(
      (queue: Queue.Queue<SpeechSynthesisEvent, SpeechSynthesisFailure | Cause.Done>) => {
        const emit = (event: SpeechSynthesisEvent) => Queue.offer(queue, event).pipe(Effect.asVoid);
        const spoken: Effect.Effect<ReadonlyArray<string>, SpeechSynthesisFailure> = markdown ===
          undefined || !markdown.trim()
          ? Effect.succeed([text])
          : script(
              markdown,
              emit({ type: "progress", stage: "wording", completed: 0, total: null }),
            );
        const generated = { characters: 0, seconds: 0 };

        const deliverAudio = (audio: Uint8Array, seconds: number) =>
          Effect.suspend(() => {
            generated.seconds += seconds;
            // Text with nothing to pronounce, such as a lone symbol, yields no audio.
            return seconds === 0
              ? Effect.void
              : emit({ type: "chunk", audio, durationSeconds: seconds });
          });
        const deliverPcm = (pcm: Uint8Array) =>
          deliverAudio(wavFromPcm16(pcm), pcm.byteLength / 2 / SPEECH_SAMPLE_RATE);

        const speakShared = Effect.fn("SpeechSynthesis.speakShared")(function* (
          parts: ReadonlyArray<string>,
        ) {
          if (!parts.some((part) => /[\p{L}\p{N}]/u.test(part))) return;
          const unavailable = (error: VoiceService.VoiceServiceError) =>
            new SpeechSynthesisError({ reason: "engine", message: error.message });
          const shared = yield* voiceService.voice.pipe(Effect.mapError(unavailable));
          const key = ["audio", "voice-service", shared, model, parts];
          yield* emit({
            type: "progress",
            stage: "generating",
            completed: 0,
            total: null,
            estimatedDurationSeconds: estimateRemainingSeconds(parts, generated),
          });
          const slicer = createPcmChunkSlicer();
          const hit = yield* cache.get(key);
          if (hit !== null && wavDurationSeconds(hit) !== null) {
            for (const slice of slicer.push(hit.subarray(44))) yield* deliverPcm(slice);
            const tail = slicer.flush();
            if (tail !== null) yield* deliverPcm(tail);
            return;
          }
          const said: Uint8Array[] = [];
          const outcome = yield* voiceService.speak(parts, shared, model).pipe(
            Stream.runForEach((pcm) =>
              Effect.gen(function* () {
                said.push(pcm);
                for (const slice of slicer.push(pcm)) yield* deliverPcm(slice);
              }),
            ),
            Effect.result,
          );
          // What was said before a failure still plays.
          const tail = slicer.flush();
          if (tail !== null) yield* deliverPcm(tail);
          if (Result.isFailure(outcome)) return yield* unavailable(outcome.failure);
          const pcm = concatBytes(said);
          if (pcm.byteLength >= 2) yield* cache.set(key, wavFromPcm16(pcm));
        });

        const speakLocal = Effect.fn("SpeechSynthesis.speakLocal")(function* (
          chunks: ReadonlyArray<string>,
        ) {
          if (chunks.length === 0) return;
          const localVoice = isGeminiVoice(voice) ? "default" : voice;
          const keyOf = (chunk: string) => [
            "audio",
            PhononEngine.SPEECH_ENGINE_REVISION,
            localVoice,
            chunk,
          ];
          const emitProgress = (index: number) =>
            emit({
              type: "progress",
              stage: "generating",
              completed: index,
              total: chunks.length,
              // From the start, so a player's bar spans the whole reading before any of it is heard.
              estimatedDurationSeconds:
                generated.seconds + estimateRemainingSeconds(chunks.slice(index), generated),
            });
          const deliver = (chunk: string, audio: Uint8Array, seconds: number) =>
            Effect.sync(() => {
              generated.characters += chunk.length;
            }).pipe(Effect.andThen(deliverAudio(audio, seconds)));
          const cached = (chunk: string) =>
            cache.get(keyOf(chunk)).pipe(
              Effect.map((audio) => {
                const seconds = audio && wavDurationSeconds(audio);
                return audio && seconds !== null ? { audio, seconds } : null;
              }),
            );

          let index = 0;
          // Chunks heard before play at once, without waiting behind another synthesis.
          for (; index < chunks.length; index++) {
            const hit = yield* cached(chunks[index]!);
            if (hit === null) break;
            yield* emitProgress(index);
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
                  yield* emitProgress(index);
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

        const speak = (parts: ReadonlyArray<string>): Effect.Effect<void, SpeechSynthesisFailure> =>
          isGeminiVoice(voice)
            ? speakShared(parts)
            : speakLocal(splitSpeechText(prepareSpeechText(parts.join("\n\n"))));
        return spoken.pipe(
          Effect.flatMap(speak),
          Effect.catch((error) => Queue.fail(queue, error)),
          Effect.andThen(Queue.end(queue)),
          Effect.forkScoped,
        );
      },
    );

  return SpeechSynthesis.of({ synthesize });
});

export const layer = Layer.effect(SpeechSynthesis, make);
