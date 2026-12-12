import {
  CloudSpeechApiKey,
  GEMINI_STUDIO_VOICES,
  GeminiVoice,
  isSecretReference,
  type GeminiLibraryVoice,
  type GeminiSpeechModel,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Sse from "effect/encoding/Sse";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import * as ServerSettings from "../serverSettings.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { SPEECH_SAMPLE_RATE } from "./speechText.ts";

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";
const STREAM_ENDPOINT = `${ENDPOINT}?alt=sse`;
const VOICES_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/voices";
const isApiKey = Schema.is(CloudSpeechApiKey);
const isGeminiVoice = Schema.is(GeminiVoice);
// Hundreds of voices in a few pages; a bound keeps a looping page token from running forever.
const MAX_VOICE_PAGES = 10;
const VOICE_LIBRARY_TTL_MS = 6 * 60 * 60_000;
const RATE_LIMIT_MAX_RETRIES = 3;
const RATE_LIMIT_MIN_DELAY_MS = 500;
const RATE_LIMIT_BASE_DELAY_MS = 1_500;
const RATE_LIMIT_MAX_DELAY_MS = 15_000;
const STREAM_IDLE_TIMEOUT = Duration.minutes(1);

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
    /** Gemini's own explanation of a rejected or rate-limited request. */
    detail: Schema.optional(Schema.String),
    /** Server-requested wait from `Retry-After`, in milliseconds. */
    retryAfterMs: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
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
        return this.detail
          ? `Gemini's rate limit or quota was reached: ${this.detail}`
          : "Gemini's rate limit or quota was reached.";
      case "unavailable":
        return "Gemini couldn't be reached.";
      case "no-audio":
        return "Gemini returned no audio.";
    }
  }
}

const isGeminiSpeechError = Schema.is(GeminiSpeechError);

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
const StreamEvent = Schema.Struct({
  event_type: Schema.optional(Schema.String),
  delta: Schema.optional(
    Schema.Struct({
      type: Schema.optional(Schema.String),
      data: Schema.optional(Schema.String),
    }),
  ),
  error: Schema.optional(
    Schema.Struct({
      code: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
      status: Schema.optional(Schema.String),
      message: Schema.optional(Schema.String),
    }),
  ),
});
const decodeStreamEvent = Schema.decodeUnknownSync(Schema.fromJsonString(StreamEvent));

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
        type: Schema.optional(Schema.String),
      }),
    ),
  ),
  next_page_token: Schema.optional(Schema.String),
});
type ListedVoice = NonNullable<typeof VoicesResponse.Type.voices>[number];

const nonEmpty = (value: string | undefined) => value?.trim() || null;

const parseRetryAfterMs = (value: string | undefined, nowMs: number): number | undefined => {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const at = Date.parse(trimmed);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : undefined;
};

const isDailyQuotaDetail = (detail: string | undefined) =>
  /per day|daily|\brpd\b|requestsperday/i.test(detail ?? "");

const retryDelayMs = (error: GeminiSpeechError, attempt: number): number => {
  const raw =
    error.retryAfterMs !== undefined ? error.retryAfterMs : RATE_LIMIT_BASE_DELAY_MS * 2 ** attempt;
  return Math.min(RATE_LIMIT_MAX_DELAY_MS, Math.max(RATE_LIMIT_MIN_DELAY_MS, raw));
};

const streamErrorOf = (error: NonNullable<typeof StreamEvent.Type.error>): GeminiSpeechError => {
  const detail = nonEmpty(error.message) ?? undefined;
  const code = String(error.code ?? "").toLowerCase();
  const status = (error.status ?? "").toLowerCase();
  if (
    code === "429" ||
    code.includes("rate_limit") ||
    code.includes("resource_exhausted") ||
    status.includes("resource_exhausted")
  ) {
    return new GeminiSpeechError({ reason: "rate-limit", ...(detail ? { detail } : {}) });
  }
  if (code.startsWith("4") || code.includes("invalid")) {
    return new GeminiSpeechError({ reason: "rejected", ...(detail ? { detail } : {}) });
  }
  return new GeminiSpeechError({ reason: "unavailable", ...(detail ? { detail } : {}) });
};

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
    languageCode: language,
    gender: nonEmpty(listed.gender)?.toLowerCase() ?? null,
    description: nonEmpty(listed.description),
    custom,
  };
};

export class GeminiSpeech extends Context.Service<
  GeminiSpeech,
  {
    /**
     * Streams 24 kHz mono 16-bit little-endian PCM chunks for `text`, with the host's Gemini
     * API key. Transient 429s before audio begins are retried with backoff.
     */
    readonly speak: (input: {
      readonly text: string;
      readonly voice: GeminiVoice;
      readonly model: GeminiSpeechModel;
    }) => Stream.Stream<Uint8Array, GeminiSpeechError>;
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
        Effect.mapError((cause) => new GeminiSpeechError({ reason: "unreadable-key", cause })),
      );
      if (!source) return yield* new GeminiSpeechError({ reason: "missing-key" });
      if (isSecretReference(source)) yield* resolver.invalidate([source]);
      const key = yield* requireSettingsSecret(resolver, source).pipe(
        Effect.mapError((cause) => new GeminiSpeechError({ reason: "unreadable-key", cause })),
      );
      if (!isApiKey(key)) return yield* new GeminiSpeechError({ reason: "unreadable-key" });
      return key;
    });

    const rejection = Effect.fn("GeminiSpeech.rejection")(function* (
      response: HttpClientResponse.HttpClientResponse,
    ) {
      if (response.status === 429) {
        const now = yield* Clock.currentTimeMillis;
        const retryAfterMs = parseRetryAfterMs(response.headers["retry-after"], now);
        const detail = yield* HttpClientResponse.schemaBodyJson(ErrorResponse)(response).pipe(
          Effect.map((body) => nonEmpty(body.error.message) ?? undefined),
          Effect.orElseSucceed(() => undefined),
        );
        return new GeminiSpeechError({
          reason: "rate-limit",
          ...(detail ? { detail } : {}),
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
      }
      if (response.status >= 400 && response.status < 500) {
        const detail = yield* HttpClientResponse.schemaBodyJson(ErrorResponse)(response).pipe(
          Effect.map((body) => nonEmpty(body.error.message) ?? undefined),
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
        Effect.mapError((cause) => new GeminiSpeechError({ reason: "unavailable", cause })),
      );

    const decodeUnaryAudio = (response: HttpClientResponse.HttpClientResponse) =>
      HttpClientResponse.schemaBodyJson(AudioResponse)(response).pipe(
        Effect.mapError((cause) => new GeminiSpeechError({ reason: "no-audio", cause })),
        Effect.flatMap(({ steps }) => {
          // Like the SDKs' `output_audio`, the last audio block is the answer.
          const audio = steps
            .filter((step) => step.type === "model_output")
            .flatMap((step) => step.content ?? [])
            .findLast((part) => part.type === "audio" && part.data);
          const pcm = Base64.decode(audio?.data ?? "");
          if (Result.isFailure(pcm) || pcm.success.byteLength < 2) {
            return Effect.fail(new GeminiSpeechError({ reason: "no-audio" }));
          }
          // An odd trailing byte is half a sample.
          return Effect.succeed(
            pcm.success.subarray(0, pcm.success.byteLength - (pcm.success.byteLength % 2)),
          );
        }),
      );

    const decodeSseAudio = (
      response: HttpClientResponse.HttpClientResponse,
    ): Stream.Stream<Uint8Array, GeminiSpeechError> =>
      Stream.suspend(() => {
        // Carry an odd trailing byte across deltas so 16-bit sample alignment stays intact.
        let carry: number | null = null;
        let receivedAudio = false;
        const audioChunks = response.stream.pipe(
          Stream.timeoutOrElse({
            duration: STREAM_IDLE_TIMEOUT,
            orElse: () => Stream.fail(new GeminiSpeechError({ reason: "unavailable" })),
          }),
          Stream.decodeText,
          Stream.pipeThroughChannel(Sse.decode()),
          Stream.mapError((error) =>
            isGeminiSpeechError(error) ? error : new GeminiSpeechError({ reason: "unavailable" }),
          ),
          Stream.mapEffect((event): Effect.Effect<Uint8Array | null, GeminiSpeechError> => {
            const raw = event.data.trim();
            if (!raw || raw === "[DONE]") return Effect.succeed(null);
            let parsed: typeof StreamEvent.Type;
            try {
              parsed = decodeStreamEvent(raw);
            } catch {
              return Effect.succeed(null);
            }
            if (parsed.event_type === "error" || event.event === "error" || parsed.error) {
              return Effect.fail(streamErrorOf(parsed.error ?? {}));
            }
            if (parsed.delta?.type !== "audio" || !parsed.delta.data) {
              return Effect.succeed(null);
            }
            const decoded = Base64.decode(parsed.delta.data);
            if (Result.isFailure(decoded) || decoded.success.byteLength === 0) {
              return Effect.succeed(null);
            }
            let bytes = decoded.success;
            if (carry !== null) {
              const joined = new Uint8Array(1 + bytes.byteLength);
              joined[0] = carry;
              joined.set(bytes, 1);
              bytes = joined;
              carry = null;
            }
            if (bytes.byteLength % 2 === 1) {
              carry = bytes[bytes.byteLength - 1]!;
              bytes = bytes.subarray(0, bytes.byteLength - 1);
            }
            if (bytes.byteLength < 2) return Effect.succeed(null);
            receivedAudio = true;
            return Effect.succeed(bytes);
          }),
          Stream.filter((chunk): chunk is Uint8Array => chunk !== null),
        );
        return audioChunks.pipe(
          Stream.concat(
            Stream.suspend(() =>
              receivedAudio
                ? Stream.empty
                : Stream.fail(new GeminiSpeechError({ reason: "no-audio" })),
            ),
          ),
        );
      });

    const openStream = (
      key: string,
      input: Parameters<GeminiSpeech["Service"]["speak"]>[0],
    ): Stream.Stream<Uint8Array, GeminiSpeechError> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const request = HttpClientRequest.post(STREAM_ENDPOINT).pipe(
            HttpClientRequest.setHeader("x-goog-api-key", key),
            HttpClientRequest.setHeader("accept", "text/event-stream"),
            HttpClientRequest.bodyJsonUnsafe({
              model: input.model,
              input: [
                {
                  type: "user_input",
                  content: [{ type: "text", text: geminiSpeechText(input.text) }],
                },
              ],
              response_format: {
                type: "audio",
                mime_type: "audio/l16",
                sample_rate: SPEECH_SAMPLE_RATE,
              },
              generation_config: { speech_config: [{ voice: geminiVoiceName(input.voice) }] },
              stream: true,
            }),
          );
          const response = yield* execute(request).pipe(
            Effect.timeoutOrElse({
              duration: STREAM_IDLE_TIMEOUT,
              orElse: () => Effect.fail(new GeminiSpeechError({ reason: "unavailable" })),
            }),
          );
          const rejected = yield* rejection(response);
          if (rejected) return yield* rejected;
          const contentType = response.headers["content-type"]?.toLowerCase() ?? "";
          if (contentType.includes("application/json")) {
            return Stream.fromEffect(decodeUnaryAudio(response));
          }
          return decodeSseAudio(response);
        }),
      );

    const speak: GeminiSpeech["Service"]["speak"] = (input) =>
      Stream.unwrap(
        apiKey().pipe(
          Effect.map((key) => {
            const runAttempt = (attempt: number): Stream.Stream<Uint8Array, GeminiSpeechError> => {
              let emitted = false;
              return openStream(key, input).pipe(
                Stream.tap(() =>
                  Effect.sync(() => {
                    emitted = true;
                  }),
                ),
                Stream.catch((error) => {
                  if (
                    !emitted &&
                    error.reason === "rate-limit" &&
                    !isDailyQuotaDetail(error.detail) &&
                    attempt < RATE_LIMIT_MAX_RETRIES
                  ) {
                    const delayMs = retryDelayMs(error, attempt);
                    return Stream.fromEffect(Effect.sleep(Duration.millis(delayMs))).pipe(
                      Stream.flatMap(() => runAttempt(attempt + 1)),
                    );
                  }
                  return Stream.fail(error);
                }),
              );
            };
            return runAttempt(0);
          }),
        ),
      ).pipe(Stream.withSpan("GeminiSpeech.speak"));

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
          Effect.mapError((cause) => new GeminiSpeechError({ reason: "unavailable", cause })),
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
