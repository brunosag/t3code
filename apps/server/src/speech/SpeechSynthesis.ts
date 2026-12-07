// Fork: `speech.synthesize` and `speech.geminiVoices` for the user's t3-one Android app, which
// plays WAV chunks. Both run on read aloud's Gemini voices in `CloudSpeech`.
import {
  SpeechStreamError,
  type GeminiLibraryVoice,
  type SpeechSynthesisEvent,
  type SpeechSynthesisInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import { GEMINI_SPEECH_RATE, geminiLibraryVoices, geminiVoiceId } from "./GeminiSpeech.ts";

// Chunks of a few seconds: t3-one plays each WAV as its own clip.
const CHUNK_SAMPLES = GEMINI_SPEECH_RATE * 4;

export function wavFromPcm16(samples: Int16Array, rate = GEMINI_SPEECH_RATE) {
  const wav = new Uint8Array(44 + samples.byteLength);
  const view = new DataView(wav.buffer);
  const tag = (at: number, value: string) => {
    for (let index = 0; index < value.length; index++)
      view.setUint8(at + index, value.charCodeAt(index));
  };
  tag(0, "RIFF");
  view.setUint32(4, 36 + samples.byteLength, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, samples.byteLength, true);
  wav.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), 44);
  return wav;
}

export class SpeechSynthesis extends Context.Service<
  SpeechSynthesis,
  {
    readonly synthesize: (
      input: SpeechSynthesisInput,
    ) => Stream.Stream<SpeechSynthesisEvent, SpeechStreamError>;
    readonly geminiVoices: Effect.Effect<ReadonlyArray<GeminiLibraryVoice>, SpeechStreamError>;
  }
>()("t3/speech/SpeechSynthesis") {}

export const layer = Layer.effect(
  SpeechSynthesis,
  Effect.gen(function* () {
    const cloud = yield* CloudSpeech.CloudSpeech;
    const settings = yield* ServerSettings.ServerSettingsService;
    const failed = (error: { readonly message: string }) =>
      new SpeechStreamError({ message: error.message });

    const synthesize = (input: SpeechSynthesisInput) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const model = yield* settings.getSettings.pipe(
            Effect.map((current) => current.readAloudGeminiModel),
          );
          let pending: Int16Array[] = [];
          let pendingSamples = 0;
          const take = (): SpeechSynthesisEvent[] => {
            if (pendingSamples === 0) return [];
            const samples = new Int16Array(pendingSamples);
            let at = 0;
            for (const part of pending) {
              samples.set(part, at);
              at += part.length;
            }
            pending = [];
            pendingSamples = 0;
            return [
              {
                type: "chunk",
                audio: wavFromPcm16(samples),
                durationSeconds: samples.length / GEMINI_SPEECH_RATE,
              },
            ];
          };
          const started: SpeechSynthesisEvent = {
            type: "progress",
            stage: "generating",
            completed: 0,
            total: null,
          };
          if (!input.text.trim()) return Stream.make(started);
          return Stream.make(started).pipe(
            Stream.concat(
              cloud
                .stream("neon", {
                  text: input.text,
                  model,
                  voice: geminiVoiceId(input.voice),
                  speed: 1,
                  language: "en",
                })
                .pipe(
                  Stream.flatMap((part) => {
                    if (part instanceof Uint8Array || !("pcm" in part)) return Stream.empty;
                    pending.push(part.pcm);
                    pendingSamples += part.pcm.length;
                    return Stream.fromIterable(pendingSamples >= CHUNK_SAMPLES ? take() : []);
                  }),
                  Stream.concat(Stream.suspend(() => Stream.fromIterable(take()))),
                ),
            ),
          );
        }),
      ).pipe(Stream.mapError(failed));

    const geminiVoices = cloud.geminiLibrary.pipe(
      Effect.map(geminiLibraryVoices),
      Effect.mapError(failed),
    );

    return SpeechSynthesis.of({ synthesize, geminiVoices });
  }),
);
