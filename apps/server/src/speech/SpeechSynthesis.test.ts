import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import { geminiLibraryVoices } from "./GeminiSpeech.ts";
import * as SpeechSynthesis from "./SpeechSynthesis.ts";

const pcm = (seconds: number) => ({
  pcm: new Int16Array(24_000 * seconds).fill(7),
  rate: 24_000,
  startSeconds: 0,
  span: { start: 0, end: 1 },
});

it.effect("streams Gemini voices to t3-one as WAV chunks of a few seconds", () =>
  Effect.gen(function* () {
    const requests: Array<{ provider: string; voice: string; model: string }> = [];
    const service = yield* SpeechSynthesis.SpeechSynthesis.pipe(
      Effect.provide(
        SpeechSynthesis.layer.pipe(
          Layer.provide(
            Layer.mock(CloudSpeech.CloudSpeech)({
              stream: (provider, request) => {
                requests.push({ provider, voice: request.voice, model: request.model });
                return Stream.make(Uint8Array.of(0xff), pcm(3), pcm(3), pcm(1));
              },
            }),
          ),
          Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        ),
      ),
    );
    const events = yield* service
      .synthesize({ text: "Hello there.", voice: "gemini-kore" })
      .pipe(Stream.runCollect);
    expect(requests).toEqual([{ provider: "neon", voice: "Kore", model: "gemini-3.8-flash-tts" }]);
    expect(events.map((event) => event.type)).toEqual(["progress", "chunk", "chunk"]);
    const chunks = events.flatMap((event) => (event.type === "chunk" ? [event] : []));
    expect(chunks.map((chunk) => chunk.durationSeconds)).toEqual([6, 1]);
    expect(Buffer.from(chunks[0]!.audio).toString("ascii", 0, 4)).toBe("RIFF");
    expect(chunks[0]!.audio.byteLength).toBe(44 + 24_000 * 6 * 2);

    // A local voice saved before the move to Gemini speaks with Gemini's default voice.
    yield* service.synthesize({ text: "Hi.", voice: "everly" }).pipe(Stream.runDrain);
    expect(requests[1]?.voice).toBe("Kore");
  }),
);

it("lists the key's own voices and English library voices with t3-one's ids", () => {
  expect(
    geminiLibraryVoices([
      { id: "Kore", display_name: "Kore", language_code: "en-US", type: "PREBUILT" },
      { id: "ava-gb", display_name: "Ava", accent: "Glasgow English", language_code: "en-GB" },
      { id: "luz", display_name: "Luz", language_code: "es-ES", type: "PREBUILT" },
      { id: "mine", display_name: "My voice", language_code: "pt-BR", type: "CUSTOM" },
    ]).map(({ voice, accent, custom }) => ({ voice, accent, custom })),
  ).toEqual([
    { voice: "gemini-kore", accent: null, custom: false },
    { voice: "gemini-ava-gb", accent: "Glasgow English", custom: false },
    { voice: "gemini-mine", accent: null, custom: true },
  ]);
});
