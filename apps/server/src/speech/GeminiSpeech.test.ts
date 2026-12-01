import { describe, expect, it } from "@effect/vitest";
import type { GeminiVoice } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import * as GeminiSpeech from "./GeminiSpeech.ts";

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
    gemini.speak({ text, voice, model: "gemini-3.8-flash-tts" }),
  );

const audioResponse = (pcm: Uint8Array) =>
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
  it.effect("asks the interactions API for raw PCM in the chosen voice and model", () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>(async () =>
        audioResponse(new Uint8Array([1, 2, 3, 4, 5])),
      );
      const pcm = yield* speakWith("AIza-test", upstream);
      // The odd trailing byte is half a sample.
      expect([...pcm]).toEqual([1, 2, 3, 4]);
      const [url, init] = upstream.mock.calls[0]!;
      expect(String(url)).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
      expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("AIza-test");
      expect(JSON.parse(String(init?.body))).toEqual({
        model: "gemini-3.8-flash-tts",
        input: [{ type: "user_input", content: [{ type: "text", text: "Hi  you    there." }] }],
        response_format: { type: "audio", mime_type: "audio/l16", sample_rate: 24_000 },
        generation_config: { speech_config: [{ voice: "Zubenelgenubi" }] },
      });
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
    [429, {}, "Gemini's rate limit or quota was reached."],
    [
      400,
      { error: { message: "API key not valid." } },
      "Gemini refused the request: API key not valid.",
    ],
    [503, {}, "Gemini couldn't be reached."],
  ] as const)("explains a %i response", ([status, body, message]) =>
    Effect.gen(function* () {
      const error = yield* speakWith("AIza-test", async () => Response.json(body, { status })).pipe(
        Effect.flip,
      );
      expect(error.message).toBe(message);
    }),
  );

  it.effect("fails when the response holds no audio", () =>
    Effect.gen(function* () {
      const error = yield* speakWith("AIza-test", async () => Response.json({ steps: [] })).pipe(
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: "no-audio" });
    }),
  );

  it.effect("speaks a library voice by its own id", () =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>(async () => audioResponse(new Uint8Array([1, 2])));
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
