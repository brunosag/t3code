import {
  CLOUD_SPEECH_CREDENTIALS,
  CloudSpeechApiKey,
  CloudSpeechError,
  CloudSpeechModel,
  CloudSpeechModelId,
  SettingsSecretValue,
  isSecretReference,
  type SecretReference,
  type ServerSettingsError,
  type CloudSpeechKeys,
  type CloudSpeechProvider,
  EnvironmentSpeechTranscriptionResult,
  type SpeechAudioEncoding,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import {
  cloudSpeechLanguages,
  effectiveSpeechLanguage,
  encodeSpeechWav,
} from "@t3tools/shared/speech";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ServerSettings from "../serverSettings.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { applySpeechAliases, speechRecognitionWords } from "./customWords.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";
import { decodeSpeechPcm, SpeechInvalidAudioError } from "./SpeechService.ts";

const endpoints = {
  openai: { url: "https://api.openai.com/v1/audio/transcriptions", model: "gpt-transcribe" },
  xai: { url: "https://api.x.ai/v1/stt", model: "grok-voice-transcribe-2.0" },
  openrouter: { url: "https://openrouter.ai/api/v1/audio/transcriptions" },
};
const NEON_TRANSCRIPTION_URL =
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent";
const GeminiError = Schema.Struct({
  error: Schema.Struct({
    status: Schema.optional(Schema.String),
    details: Schema.optional(
      Schema.Array(Schema.Struct({ reason: Schema.optional(Schema.String) })),
    ),
  }),
});
const decodeGeminiError = Schema.decodeUnknownOption(Schema.fromJsonString(GeminiError));

function rejectionReason(
  provider: CloudSpeechProvider,
  status: number,
  body: string,
): CloudSpeechError["reason"] {
  // Gemini reports an invalid key as a 400 and names the cause in its error body.
  const gemini =
    provider === "neon"
      ? Option.match(decodeGeminiError(body), {
          onNone: (): ReadonlyArray<string | undefined> => [],
          onSome: ({ error }) => [
            error.status,
            ...(error.details ?? []).map((detail) => detail.reason),
          ],
        })
      : [];
  return status === 429 || gemini.includes("RESOURCE_EXHAUSTED")
    ? "rate-limit"
    : [401, 402, 403].includes(status) || gemini.includes("API_KEY_INVALID")
      ? "rejected-key"
      : status === 404 && (provider === "openrouter" || provider === "neon")
        ? "model-unavailable"
        : "unavailable";
}
const NeonResponse = Schema.Struct({
  candidates: Schema.optional(
    Schema.Array(
      Schema.Struct({
        content: Schema.optional(
          Schema.Struct({
            parts: Schema.optional(
              Schema.Array(
                Schema.Struct({
                  text: Schema.optional(Schema.String),
                  thought: Schema.optional(Schema.Boolean),
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  ),
});
const OPENROUTER_CATALOG_URL =
  "https://openrouter.ai/api/v1/models?output_modalities=transcription&zdr=true";
const isApiKey = Schema.is(CloudSpeechApiKey);
const isModelId = Schema.is(CloudSpeechModelId);
const sameCredential = Schema.toEquivalence(SettingsSecretValue);
const OpenRouterCatalog = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String) })),
});

function audioBody(
  provider: "openai" | "xai",
  audio: ArrayBuffer,
  language: string,
  options: SpeechTranscriptionOptions,
) {
  const form = new FormData();
  form.set("model", endpoints[provider].model);
  if (language !== "auto") form.set(provider === "openai" ? "languages[]" : "language", language);
  for (const term of speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
  )) {
    if (provider === "openai" && /[<>\r\n]/.test(term)) continue;
    form.append(provider === "openai" ? "keywords[]" : "keyterm", term);
  }
  if (provider === "xai") {
    if (language !== "auto") form.set("format", "true");
    form.set(
      "filler_words",
      String(!options.speechRemoveFillerWords || Boolean(options.speechCorrectionWord)),
    );
    if (!options.speechSilenceFiltering) form.set("vad_threshold", "0");
  }
  // xAI ignores options that follow the file part.
  form.set("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
  return HttpClientRequest.bodyFormData(form);
}

function openRouterBody(model: string, audio: ArrayBuffer, language: string) {
  return HttpClientRequest.bodyJsonUnsafe({
    model,
    input_audio: { data: Buffer.from(audio).toString("base64"), format: "wav" },
    ...(language !== "auto" ? { language } : {}),
    provider: { zdr: true },
  });
}

/** Shin's clean-verbatim instructions, with T3's vocabulary in place of Shin's dictionary. */
function neonTranscriptionPrompt(language: string, options: SpeechTranscriptionOptions) {
  const lines = [
    options.speechTranslateToEnglish
      ? "Transcribe this dictated message in clean verbatim, translated into English."
      : language === "auto"
        ? "Transcribe this dictated message in clean verbatim, in the language spoken."
        : `Transcribe this dictated message in clean verbatim. The speaker speaks ${new Intl.DisplayNames(["en"], { type: "language" }).of(language) ?? language}.`,
    "Rules:",
    '- Keep the speaker\'s natural voice, casual wording, and conversational expressions ("you know", "I don\'t know", "right?"). Do NOT rewrite sentences into formal prose or summarize.',
    '- Clean up speech disfluencies: remove stutters, repeated words ("on a on a" -> "on a", "and and" -> "and"), and cut-off false starts.',
    '- Use clean punctuation, standard spellings ("because" not "cuz"), and paragraph breaks where the topic shifts.',
    "- If the recording contains no intelligible speech (only silence or background noise), output an empty string.",
  ];
  if (options.speechCorrectionWord)
    lines.push(
      `- When the speaker says "${options.speechCorrectionWord}", keep that word exactly as said: a later step acts on it.`,
    );
  const vocabulary = [
    ...(options.speechHints ?? []).map((term) => `  - ${term}`),
    ...options.speechCustomWords.map(({ term, aliases }) =>
      aliases.length ? `  - ${term} (may sound like: ${aliases.join(", ")})` : `  - ${term}`,
    ),
  ];
  if (vocabulary.length)
    lines.push("- Personal vocabulary (use these exact spellings when spoken):", ...vocabulary);
  lines.push("Output only the transcript text, nothing else.");
  return lines.join("\n");
}

export class CloudSpeech extends Context.Service<
  CloudSpeech,
  {
    readonly configured: (
      warm?: CloudSpeechProvider,
    ) => Effect.Effect<CloudSpeechKeys, ServerSettingsError>;
    /** OpenRouter's public transcription catalog, cached briefly on this server. */
    readonly models: Effect.Effect<ReadonlyArray<CloudSpeechModel>, CloudSpeechError>;
    readonly setKey: (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) => Effect.Effect<void, ServerSettingsError>;
    readonly transcribe: (
      provider: CloudSpeechProvider,
      pcm: Uint8Array,
      options: SpeechTranscriptionOptions,
      model?: string | undefined,
      encoding?: SpeechAudioEncoding,
    ) => Effect.Effect<string, CloudSpeechError | SpeechInvalidAudioError | ServerSettingsError>;
  }
>()("t3/speech/CloudSpeech") {}

export const layer = Layer.effect(
  CloudSpeech,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const resolver = yield* SecretResolver.SecretResolver;
    const http = yield* HttpClient.HttpClient;
    const scope = yield* Effect.scope;
    const credential = (provider: CloudSpeechProvider) =>
      settings.getSettings.pipe(
        Effect.map((value) => value.cloudSpeechCredentials[CLOUD_SPEECH_CREDENTIALS[provider]]),
      );
    const execute = (request: HttpClientRequest.HttpClientRequest) =>
      http
        .execute(request)
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        );
    const fetchCatalog = Effect.fn("CloudSpeech.catalog")(function* () {
      const unavailable = () =>
        new CloudSpeechError({ provider: "openrouter", reason: "unavailable" });
      const response = yield* execute(HttpClientRequest.get(OPENROUTER_CATALOG_URL)).pipe(
        Effect.mapError(unavailable),
      );
      if (response.status < 200 || response.status >= 300) return yield* unavailable();
      const { data } = yield* HttpClientResponse.schemaBodyJson(OpenRouterCatalog)(response).pipe(
        Effect.mapError(unavailable),
      );
      return data.flatMap(({ id, name }) =>
        isModelId(id) ? [{ id, name: name?.trim() || id }] : [],
      );
    });
    // The catalog is public, so the cache holds no credential or consent state.
    const models = yield* Effect.cachedWithTTL(
      fetchCatalog().pipe(
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(new CloudSpeechError({ provider: "openrouter", reason: "unavailable" })),
        }),
      ),
      (exit) => (Exit.isSuccess(exit) ? "10 minutes" : 0),
    );
    const configured = Effect.fn("CloudSpeech.configured")(function* (warm?: CloudSpeechProvider) {
      const { openai, xai, openrouter, gemini } = (yield* settings.getSettings)
        .cloudSpeechCredentials;
      const keys: CloudSpeechKeys = {
        openai: Boolean(openai),
        xai: Boolean(xai),
        openrouter: Boolean(openrouter),
        neon: Boolean(gemini),
      };
      // Warm the public ZDR catalog while the user records so stopping does not wait on a cold fetch.
      if (warm === "openrouter" && keys.openrouter) {
        yield* models.pipe(Effect.ignore, Effect.forkIn(scope));
      }
      return keys;
    });
    const setKey = Effect.fn("CloudSpeech.setKey")(function* (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null,
    ) {
      yield* settings.updateSettings({
        cloudSpeechCredentials: {
          [CLOUD_SPEECH_CREDENTIALS[provider]]: Redacted.isRedacted(key)
            ? Redacted.value(key)
            : (key ?? ""),
        },
      });
    });
    const transcribe = Effect.fn("CloudSpeech.transcribe")(
      function* (
        provider: CloudSpeechProvider,
        pcm: Uint8Array,
        options: SpeechTranscriptionOptions,
        model?: string,
        encoding: SpeechAudioEncoding = "float32",
      ) {
        const source = yield* credential(provider);
        if (!source) return yield* new CloudSpeechError({ provider, reason: "missing-key" });
        if (provider === "openrouter" && (!model || !isModelId(model)))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        // PCM16 goes straight into the WAV container without a Float32 widening round-trip.
        const wavInput = yield* Effect.try({
          try: (): Float32Array | { readonly s16le: Uint8Array } => {
            if (encoding === "pcm16") {
              if (pcm.byteLength === 0 || pcm.byteLength % Int16Array.BYTES_PER_ELEMENT !== 0)
                throw new Error("Invalid PCM16 audio.");
              return { s16le: pcm };
            }
            return decodeSpeechPcm(pcm);
          },
          catch: () =>
            new SpeechInvalidAudioError({
              byteLength: pcm.byteLength,
              message: "Invalid PCM audio.",
            }),
        });
        const language = effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage);
        if (provider === "openrouter" && !(yield* models).some((entry) => entry.id === model))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        // A vault that locked since the last recording must not authorize a new upload.
        if (isSecretReference(source)) yield* resolver.invalidate([source]);
        const unreadable = () => new CloudSpeechError({ provider, reason: "unreadable-key" });
        const key = yield* requireSettingsSecret(resolver, source).pipe(
          Effect.mapError(unreadable),
        );
        if (!isApiKey(key)) return yield* unreadable();
        const audio = encodeSpeechWav(wavInput).buffer;
        const request =
          provider === "neon"
            ? HttpClientRequest.post(NEON_TRANSCRIPTION_URL).pipe(
                HttpClientRequest.setHeader("x-goog-api-key", key),
                HttpClientRequest.bodyJsonUnsafe({
                  contents: [
                    {
                      role: "user",
                      parts: [
                        {
                          inlineData: {
                            mimeType: "audio/wav",
                            data: Buffer.from(audio).toString("base64"),
                          },
                        },
                        { text: neonTranscriptionPrompt(language, options) },
                      ],
                    },
                  ],
                  // Low thinking, as Shin transcribes its voice notes.
                  generationConfig: { temperature: 0, thinkingConfig: { thinkingLevel: "low" } },
                }),
              )
            : HttpClientRequest.post(endpoints[provider].url).pipe(
                HttpClientRequest.bearerToken(Redacted.make(key)),
                provider === "openrouter"
                  ? openRouterBody(model!, audio, language)
                  : audioBody(provider, audio, language, options),
              );
        const unavailable = () => new CloudSpeechError({ provider, reason: "unavailable" });
        // A catalog fetch or vault lookup may have outlived the credential it started with.
        const current = yield* credential(provider);
        if (!current || !sameCredential(source, current))
          return yield* new CloudSpeechError({
            provider,
            reason: current ? "key-changed" : "missing-key",
          });
        const response = yield* execute(request).pipe(Effect.mapError(unavailable));
        // Gemini names its refusal in the body, read after the deadline below so it cannot cost the reason.
        if (response.status < 200 || response.status >= 300) return { rejected: response } as const;
        if (provider === "neon") {
          const { candidates } = yield* HttpClientResponse.schemaBodyJson(NeonResponse)(
            response,
          ).pipe(Effect.mapError(unavailable));
          // The prompt already asks for clean verbatim, so T3's filler-word pass would only undo it.
          return (candidates?.[0]?.content?.parts ?? [])
            .filter((part) => !part.thought)
            .map((part) => part.text ?? "")
            .join("")
            .trim();
        }
        const { text } = yield* HttpClientResponse.schemaBodyJson(
          EnvironmentSpeechTranscriptionResult,
        )(response).pipe(Effect.mapError(unavailable));
        const corrected = applySpeechAliases(text, options.speechCustomWords);
        return (
          options.speechRemoveFillerWords
            ? removeSpeechFillerWords(corrected, language, options.speechCorrectionWord)
            : corrected
        ).trim();
      },
      (effect, provider) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: "2 minutes",
            orElse: () => Effect.fail(new CloudSpeechError({ provider, reason: "unavailable" })),
          }),
          Effect.filterOrElse(
            (result) => typeof result === "string",
            ({ rejected }) =>
              rejected.text.pipe(
                Effect.timeout("2 seconds"),
                Effect.orElseSucceed(() => ""),
                Effect.flatMap((body) =>
                  Effect.fail(
                    new CloudSpeechError({
                      provider,
                      reason: rejectionReason(provider, rejected.status, body),
                    }),
                  ),
                ),
              ),
          ),
        ),
    );
    return CloudSpeech.of({ configured, models, setKey, transcribe });
  }),
);
