import {
  CloudSpeechApiKey,
  GEMINI_STUDIO_VOICES,
  GeminiVoice,
  isSecretReference,
  type GeminiLibraryVoice,
  type GeminiSpeechModel,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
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
const VOICES_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/voices";
const isApiKey = Schema.is(CloudSpeechApiKey);
const isGeminiVoice = Schema.is(GeminiVoice);
// Hundreds of voices in a few pages; a bound keeps a looping page token from running forever.
const MAX_VOICE_PAGES = 10;
const VOICE_LIBRARY_TTL_MS = 6 * 60 * 60_000;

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

const studioVoiceOf = (id: string) =>
  GEMINI_STUDIO_VOICES.find((voice) => voice === `gemini-${id.toLowerCase()}`);

/** Gemini's id for a voice: studio voices are saved lowercase, so `gemini-kore` is `Kore`. */
const geminiVoiceName = (voice: GeminiVoice) => {
  const id = voice.slice("gemini-".length);
  return studioVoiceOf(id) ? id[0]!.toUpperCase() + id.slice(1) : id;
};

/** The saved voice for a library id, which keeps the studio voices on their lowercase ids. */
const libraryVoiceOf = (id: string) => studioVoiceOf(id) ?? `gemini-${id}`;

const VoicesResponse = Schema.Struct({
  voices: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.optional(Schema.String),
        display_name: Schema.optional(Schema.String),
        language_code: Schema.optional(Schema.String),
        accent: Schema.optional(Schema.String),
        gender: Schema.optional(Schema.String),
        description: Schema.optional(Schema.String),
        persona: Schema.optional(Schema.String),
        type: Schema.optional(Schema.String),
      }),
    ),
  ),
  next_page_token: Schema.optional(Schema.String),
});
type ListedVoice = NonNullable<typeof VoicesResponse.Type.voices>[number];

const nonEmpty = (value: string | undefined) => value?.trim() || null;

/** Read aloud speaks English, so only English voices and the project's own voices are offered. */
const libraryVoice = (listed: ListedVoice): GeminiLibraryVoice | null => {
  const id = nonEmpty(listed.id);
  if (id === null) return null;
  const voice = libraryVoiceOf(id);
  if (!isGeminiVoice(voice)) return null;
  const custom = listed.type !== undefined && !/prebuilt/i.test(listed.type);
  const language = nonEmpty(listed.language_code);
  if (!custom && language !== null && !/^en(-|$)/i.test(language)) return null;
  return {
    voice,
    name: nonEmpty(listed.display_name) ?? id,
    accent: nonEmpty(listed.accent),
    gender: nonEmpty(listed.gender)?.toLowerCase() ?? null,
    description: nonEmpty(listed.persona) ?? nonEmpty(listed.description),
    custom,
  };
};

export class GeminiSpeech extends Context.Service<
  GeminiSpeech,
  {
    /** Returns 24 kHz mono 16-bit little-endian PCM for `text`, with the host's Gemini API key. */
    readonly speak: (input: {
      readonly text: string;
      readonly voice: GeminiVoice;
      readonly model: GeminiSpeechModel;
    }) => Effect.Effect<Uint8Array, GeminiSpeechError>;
    /** The English voices in Gemini's voice library, kept for a few hours per key. */
    readonly voices: Effect.Effect<ReadonlyArray<GeminiLibraryVoice>, GeminiSpeechError>;
  }
>()("t3/speech/GeminiSpeech") {}

export const layer = Layer.effect(
  GeminiSpeech,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const resolver = yield* SecretResolver.SecretResolver;
    const http = yield* HttpClient.HttpClient;

    const apiKey = Effect.fn("GeminiSpeech.apiKey")(function* () {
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
      return key;
    });

    const rejection = Effect.fn("GeminiSpeech.rejection")(function* (
      response: HttpClientResponse.HttpClientResponse,
    ) {
      if (response.status === 429) return new GeminiSpeechError({ reason: "rate-limit" });
      if (response.status >= 400 && response.status < 500) {
        const detail = yield* HttpClientResponse.schemaBodyJson(ErrorResponse)(response).pipe(
          Effect.map((body) => body.error.message),
          Effect.orElseSucceed(() => undefined),
        );
        return new GeminiSpeechError({ reason: "rejected", ...(detail ? { detail } : {}) });
      }
      return response.status < 200 || response.status >= 300
        ? new GeminiSpeechError({ reason: "unavailable" })
        : null;
    });

    const execute = (request: HttpClientRequest.HttpClientRequest) =>
      http.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.mapError(() => new GeminiSpeechError({ reason: "unavailable" })),
      );

    const speak = Effect.fn("GeminiSpeech.speak")(
      function* ({ text, voice, model }: Parameters<GeminiSpeech["Service"]["speak"]>[0]) {
        const key = yield* apiKey();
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
        const response = yield* execute(request);
        const rejected = yield* rejection(response);
        if (rejected) return yield* rejected;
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

    let library: {
      readonly key: string;
      readonly at: number;
      readonly voices: ReadonlyArray<GeminiLibraryVoice>;
    } | null = null;
    const voices = Effect.gen(function* () {
      const key = yield* apiKey();
      const now = yield* Clock.currentTimeMillis;
      if (library?.key === key && now - library.at < VOICE_LIBRARY_TTL_MS) return library.voices;
      const listed: Array<GeminiLibraryVoice> = [];
      let pageToken: string | undefined;
      for (let page = 0; page < MAX_VOICE_PAGES; page++) {
        const response = yield* execute(
          HttpClientRequest.get(VOICES_ENDPOINT).pipe(
            HttpClientRequest.setHeader("x-goog-api-key", key),
            HttpClientRequest.setUrlParams({
              page_size: "1000",
              ...(pageToken ? { page_token: pageToken } : {}),
            }),
          ),
        );
        const rejected = yield* rejection(response);
        if (rejected) return yield* rejected;
        const body = yield* HttpClientResponse.schemaBodyJson(VoicesResponse)(response).pipe(
          Effect.mapError(() => new GeminiSpeechError({ reason: "unavailable" })),
        );
        for (const voice of body.voices ?? []) {
          const entry = libraryVoice(voice);
          if (entry && !listed.some((known) => known.voice === entry.voice)) listed.push(entry);
        }
        pageToken = body.next_page_token || undefined;
        if (!pageToken) break;
      }
      library = { key, at: now, voices: listed };
      return listed;
    }).pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () => Effect.fail(new GeminiSpeechError({ reason: "unavailable" })),
      }),
      Effect.withSpan("GeminiSpeech.voices"),
    );

    return GeminiSpeech.of({ speak, voices });
  }),
);
