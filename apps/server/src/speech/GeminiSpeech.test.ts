import { describe, expect, it } from "@effect/vitest";
import type { GeminiVoice } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import * as GeminiSpeech from "./GeminiSpeech.ts";
import { concatBytes } from "./speechText.ts";

const withGemini = <A, E>(
  key: string,
  upstream: typeof fetch,
  use: (gemini: GeminiSpeech.GeminiSpeech["Service"]) => Effect.Effect<A, E>,
) =>
  GeminiSpeech.GeminiSpeech.pipe(
    Effect.flatMap(use),
    Effect.provideService(FetchHttpClient.Fetch, upstream),
    Effect.provide(
      GeminiSpeech.layer.pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(
          ServerSettings.ServerSettingsService.layerTest({
            cloudSpeechCredentials: { gemini: key },
          }),
        ),
        Layer.provide(
          Layer.mock(SecretResolver.SecretResolver)({
            read: () => Effect.succeed([]),
            label: () => Effect.succeed("Vault"),
            invalidate: () => Effect.void,
          }),
        ),
      ),
    ),
  );

const speakWith = (
  key: string,
  upstream: typeof fetch,
  text = "Hi <you> | there.",
  voice: GeminiVoice = "gemini-zubenelgenubi",
) =>
  withGemini(key, upstream, (gemini) =>
    gemini
      .speak({ text, voice, model: "gemini-3.8-flash-tts" })
      .pipe(Stream.runCollect, Effect.map(concatBytes)),
  );

const sseAudioResponse = (chunks: ReadonlyArray<Uint8Array>) => {
  const events = [
    `event: step.start\ndata: ${JSON.stringify({ event_type: "step.start", step: { type: "model_output" } })}\n\n`,
    ...chunks.map(
      (pcm) =>
        `event: step.delta\ndata: ${JSON.stringify({
          event_type: "step.delta",
          delta: { type: "audio", data: Buffer.from(pcm).toString("base64") },
        })}\n\n`,
    ),
    `event: interaction.completed\ndata: ${JSON.stringify({ event_type: "interaction.completed" })}\n\n`,
  ].join("");
  return new Response(events, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
};

const unaryAudioResponse = (pcm: Uint8Array) =>
  Response.json({
    steps: [
      { type: "user_input", content: [{ type: "text", text: "ignored" }] },
      {
        type: "model_output",
        content: [{ type: "audio", data: Buffer.from(pcm).toString("base64") }],
      },
    ],
  });

describe("GeminiSpeech", () => {
  it.effect(
    "streams raw PCM over SSE from the interactions API in the chosen voice and model",
    () =>
      Effect.gen(function* () {
        // Split across an odd byte boundary to verify sample alignment is preserved across deltas.
        const upstream = vi.fn<typeof fetch>(async () =>
          sseAudioResponse([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]),
        );
        const pcm = yield* speakWith("AIza-test", upstream);
        // The final odd trailing byte is half a sample.
        expect([...pcm]).toEqual([1, 2, 3, 4]);
        const [url, init] = upstream.mock.calls[0]!;
        expect(String(url)).toBe(
          "https://generativelanguage.googleapis.com/v1beta/interactions?alt=sse",
        );
        expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("AIza-test");
        expect(new Headers(init?.headers).get("accept")).toBe("text/event-stream");
        expect(JSON.parse(String(init?.body))).toEqual({
          model: "gemini-3.8-flash-tts",
          input: [{ type: "user_input", content: [{ type: "text", text: "Hi  you    there." }] }],
          response_format: { type: "audio", mime_type: "audio/l16", sample_rate: 24_000 },
          generation_config: { speech_config: [{ voice: "Zubenelgenubi" }] },
          stream: true,
        });
      }),
  );

  it.effect("still accepts a unary JSON audio response when returned", () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>(async () =>
        unaryAudioResponse(new Uint8Array([1, 2, 3, 4, 5])),
      );
      const pcm = yield* speakWith("AIza-test", upstream);
      expect([...pcm]).toEqual([1, 2, 3, 4]);
    }),
  );

  it.effect("fails without calling Gemini when the host has no key", () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>();
      const error = yield* speakWith("", upstream).pipe(Effect.flip);
      expect(error).toMatchObject({ reason: "missing-key" });
      expect(upstream).not.toHaveBeenCalled();
    }),
  );

  it.effect.each([
    [
      429,
      { error: { message: "Quota exceeded for requests per day." } },
      "Gemini's rate limit or quota was reached: Quota exceeded for requests per day.",
    ],
    [
      400,
      { error: { message: "API key not valid." } },
      "Gemini refused the request: API key not valid.",
    ],
    [503, {}, "Gemini couldn't be reached."],
  ] as const)("explains a %i response", ([status, body, message]) =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>(async () => Response.json(body, { status }));
      const error = yield* speakWith("AIza-test", upstream).pipe(Effect.flip);
      expect(error.message).toBe(message);
      // Daily quota 429s do not waste time retrying.
      expect(upstream).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("retries transient 429 responses respecting Retry-After before failing", () =>
    Effect.gen(function* () {
      let calls = 0;
      const upstream = vi.fn<typeof fetch>(async () => {
        calls += 1;
        if (calls === 1) {
          return Response.json(
            { error: { message: "RPM limit reached." } },
            { status: 429, headers: { "retry-after": "2" } },
          );
        }
        return sseAudioResponse([new Uint8Array([10, 20, 30, 40])]);
      });
      const fiber = yield* speakWith("AIza-test", upstream).pipe(Effect.forkChild);
      yield* TestClock.adjust("2 seconds");
      const pcm = yield* Fiber.join(fiber);
      expect([...pcm]).toEqual([10, 20, 30, 40]);
      expect(upstream).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect("fails with Gemini's message after exhausting transient 429 retries", () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>(async () =>
        Response.json(
          { error: { message: "Too many requests per minute." } },
          { status: 429, headers: { "retry-after": "1" } },
        ),
      );
      const fiber = yield* speakWith("AIza-test", upstream).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("1 second");
      const error = yield* Fiber.join(fiber);
      expect(error).toMatchObject({ reason: "rate-limit" });
      expect(error.message).toBe(
        "Gemini's rate limit or quota was reached: Too many requests per minute.",
      );
      expect(upstream).toHaveBeenCalledTimes(4);
    }),
  );

  it.effect("maps in-stream SSE error events to GeminiSpeechError", () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>(
        async () =>
          new Response(
            `event: error\ndata: ${JSON.stringify({
              event_type: "error",
              error: { code: "invalid_request", message: "Unsupported voice." },
            })}\n\n`,
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      );
      const error = yield* speakWith("AIza-test", upstream).pipe(Effect.flip);
      expect(error).toMatchObject({ reason: "rejected" });
      expect(error.message).toBe("Gemini refused the request: Unsupported voice.");
    }),
  );

  it.effect("fails when the stream holds no audio", () =>
    Effect.gen(function* () {
      const error = yield* speakWith("AIza-test", async () => sseAudioResponse([])).pipe(
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: "no-audio" });
    }),
  );

  it.effect("speaks a library voice by its own id", () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>(async () => sseAudioResponse([new Uint8Array([1, 2])]));
      yield* speakWith("AIza-test", upstream, "Hello.", "gemini-en-GB-Oliver");
      const [, init] = upstream.mock.calls[0]!;
      expect(JSON.parse(String(init?.body)).generation_config).toEqual({
        speech_config: [{ voice: "en-GB-Oliver" }],
      });
    }),
  );

  it.effect("lists English and the project's own voices across pages, once per key", () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(String(input));
        return url.searchParams.get("page_token") === "next"
          ? Response.json({
              voices: [
                {
                  id: "en-GB-Oliver",
                  display_name: "Oliver",
                  language_code: "en-GB",
                  accent: "British",
                  gender: "MALE",
                  description: "Calm narrator. Warm and measured.",
                  type: "prebuilt",
                },
                { id: "fr-FR-Lea", language_code: "fr-FR", accent: "French", type: "prebuilt" },
              ],
            })
          : Response.json({
              voices: [
                {
                  id: "voice_abc",
                  display_name: "My voice",
                  language_code: "pt-BR",
                  type: "prompted",
                },
                {
                  id: "Kore",
                  display_name: "Kore",
                  language_code: "en-US",
                  accent: "American",
                  gender: "female",
                  type: "prebuilt",
                },
              ],
              next_page_token: "next",
            });
      });
      const [first, second] = yield* withGemini("AIza-test", upstream, (gemini) =>
        Effect.all([gemini.voices, gemini.voices]),
      );
      expect(first).toEqual([
        {
          voice: "gemini-voice_abc",
          name: "My voice",
          accent: null,
          languageCode: "pt-BR",
          gender: null,
          description: null,
          custom: true,
        },
        {
          voice: "gemini-kore",
          name: "Kore",
          accent: "American",
          languageCode: "en-US",
          gender: "female",
          description: null,
          custom: false,
        },
        {
          voice: "gemini-en-GB-Oliver",
          name: "Oliver",
          accent: "British",
          languageCode: "en-GB",
          gender: "male",
          description: "Calm narrator. Warm and measured.",
          custom: false,
        },
      ]);
      expect(second).toBe(first);
      expect(upstream).toHaveBeenCalledTimes(2);
      const url = new URL(String(upstream.mock.calls[0]![0]));
      expect(url.origin + url.pathname).toBe(
        "https://generativelanguage.googleapis.com/v1beta/voices",
      );
      expect(new Headers(upstream.mock.calls[0]![1]?.headers).get("x-goog-api-key")).toBe(
        "AIza-test",
      );
    }),
  );

  it.effect("needs a key to list voices", () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>();
      const error = yield* withGemini("", upstream, (gemini) => gemini.voices).pipe(Effect.flip);
      expect(error).toMatchObject({ reason: "missing-key" });
      expect(upstream).not.toHaveBeenCalled();
    }),
  );
});
