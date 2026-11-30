import {
  CloudSpeechApiKey,
  isSecretReference,
  type GeminiSpeechModel,
  type GeminiVoice,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { SPEECH_SAMPLE_RATE } from "./speechText.ts";

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";
const isApiKey = Schema.is(CloudSpeechApiKey);

export class GeminiSpeechError extends Schema.TaggedError<GeminiSpeechError>()(
  "GeminiSpeechError",
  {
    reason: Schema.Literals([
      "missing-key",
      "unreadable-key",
      "rejected",
      "rate-limit",
      "unavailable",
      "no-audio",
    ]),
    /** Gemini's own explanation of a rejected request. */
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "missing-key":
        return "This environment has no Gemini API key.";
      case "unreadable-key":
        return "This environment couldn't read its Gemini API key.";
      case "rejected":
        return this.detail
          ? `Gemini refused the request: ${this.detail}`
          : "Gemini refused the request.";
      case "rate-limit":
        return "Gemini's rate limit or quota was reached.";
      case "unavailable":
        return "Gemini couldn't be reached.";
      case "no-audio":
        return "Gemini returned no audio.";
    }
  }
}

const AudioResponse = Schema.Struct({
  steps: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      content: Schema.optional(
        Schema.Array(Schema.Struct({ type: Schema.String, data: Schema.optional(Schema.String) })),
      ),
    }),
  ),
});
const ErrorResponse = Schema.Struct({
  error: Schema.Struct({ message: Schema.String }),
});

/** Gemini reads `<…>` as vocal tags and `|…|` as listener reactions, so neither may reach it. */
const geminiSpeechText = (text: string) => text.replace(/[<>|]/g, " ");

/** Gemini's name for a voice: `gemini-kore` is `Kore`. */
const geminiVoiceName = (voice: GeminiVoice) =>
  voice.slice("gemini-".length, "gemini-".length + 1).toUpperCase() +
  voice.slice("gemini-".length + 1);

export class GeminiSpeech extends Context.Service<
  GeminiSpeech,
  {
    /** Returns 24 kHz mono 16-bit little-endian PCM for `text`, with the host's Gemini API key. */
    readonly speak: (input: {
      readonly text: string;
      readonly voice: GeminiVoice;
      readonly model: GeminiSpeechModel;
    }) => Effect.Effect<Uint8Array, GeminiSpeechError>;
  }
>()("t3/speech/GeminiSpeech") {}

export const layer = Layer.effect(
  GeminiSpeech,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const resolver = yield* SecretResolver.SecretResolver;
    const http = yield* HttpClient.HttpClient;

    const speak = Effect.fn("GeminiSpeech.speak")(
      function* ({ text, voice, model }: Parameters<GeminiSpeech["Service"]["speak"]>[0]) {
        const source = yield* settings.getSettings.pipe(
          Effect.map((value) => value.cloudSpeechCredentials.gemini),
          Effect.mapError(() => new GeminiSpeechError({ reason: "unreadable-key" })),
        );
        if (!source) return yield* new GeminiSpeechError({ reason: "missing-key" });
        if (isSecretReference(source)) yield* resolver.invalidate([source]);
        const key = yield* requireSettingsSecret(resolver, source).pipe(
          Effect.mapError(() => new GeminiSpeechError({ reason: "unreadable-key" })),
        );
        if (!isApiKey(key)) return yield* new GeminiSpeechError({ reason: "unreadable-key" });
        const request = HttpClientRequest.post(ENDPOINT).pipe(
          HttpClientRequest.setHeader("x-goog-api-key", key),
          HttpClientRequest.bodyJsonUnsafe({
            model,
            input: [
              { type: "user_input", content: [{ type: "text", text: geminiSpeechText(text) }] },
            ],
            response_format: {
              type: "audio",
              mime_type: "audio/l16",
              sample_rate: SPEECH_SAMPLE_RATE,
            },
            generation_config: { speech_config: [{ voice: geminiVoiceName(voice) }] },
          }),
        );
        const unavailable = () => new GeminiSpeechError({ reason: "unavailable" });
        const response = yield* http
          .execute(request)
          .pipe(
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
            Effect.provideService(HttpClient.TracerPropagationEnabled, false),
            Effect.mapError(unavailable),
          );
        if (response.status === 429) return yield* new GeminiSpeechError({ reason: "rate-limit" });
        if (response.status >= 400 && response.status < 500) {
          const detail = yield* HttpClientResponse.schemaBodyJson(ErrorResponse)(response).pipe(
            Effect.map((body) => body.error.message),
            Effect.orElseSucceed(() => undefined),
          );
          return yield* new GeminiSpeechError({
            reason: "rejected",
            ...(detail ? { detail } : {}),
          });
        }
        if (response.status < 200 || response.status >= 300) return yield* unavailable();
        const { steps } = yield* HttpClientResponse.schemaBodyJson(AudioResponse)(response).pipe(
          Effect.mapError(() => new GeminiSpeechError({ reason: "no-audio" })),
        );
        // Like the SDKs' `output_audio`, the last audio block is the answer.
        const audio = steps
          .filter((step) => step.type === "model_output")
          .flatMap((step) => step.content ?? [])
          .findLast((part) => part.type === "audio" && part.data);
        const pcm = Base64.decode(audio?.data ?? "");
        if (Result.isFailure(pcm) || pcm.success.byteLength < 2)
          return yield* new GeminiSpeechError({ reason: "no-audio" });
        // An odd trailing byte is half a sample.
        return pcm.success.subarray(0, pcm.success.byteLength - (pcm.success.byteLength % 2));
      },
      (effect) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: "1 minute",
            orElse: () => Effect.fail(new GeminiSpeechError({ reason: "unavailable" })),
          }),
        ),
    );

    return GeminiSpeech.of({ speak });
  }),
);
