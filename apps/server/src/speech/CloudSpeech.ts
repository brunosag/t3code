import type { SecretReference } from "@t3tools/contracts/secretReference";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import { isSecretReference, SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import {
  CLOUD_SPEECH_CREDENTIALS,
  CloudSpeechApiKey,
  CloudSpeechError,
  type CloudSpeechKeys,
  CloudSpeechModel,
  CloudSpeechModelId,
  type CloudSpeechProvider,
  EnvironmentSpeechTranscriptionResult,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import {
  cloudSpeechLanguages,
  effectiveSpeechLanguage,
  encodeSpeechWav,
  type SpeechRequestAudioEncoding,
} from "@t3tools/shared/speech";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ServerSettings from "../serverSettings.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { applySpeechAliases, speechRecognitionWords } from "./customWords.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";
import { decodeSpeechPcm, SpeechInvalidAudioError } from "./SpeechService.ts";
import * as VoiceService from "./VoiceService.ts";

const endpoints = {
  openai: { url: "https://api.openai.com/v1/audio/transcriptions", model: "gpt-transcribe" },
  xai: { url: "https://api.x.ai/v1/stt", model: "grok-voice-transcribe-2.0" },
  openrouter: { url: "https://openrouter.ai/api/v1/audio/transcriptions" },
};
function rejectionReason(
  provider: CloudSpeechProvider,
  status: number,
): CloudSpeechError["reason"] {
  return status === 429
    ? "rate-limit"
    : [401, 402, 403].includes(status)
      ? "rejected-key"
      : status === 404 && provider === "openrouter"
        ? "model-unavailable"
        : "unavailable";
}

/** The voice service's refusals, as the cloud providers' own. */
const neonReason = (reason: VoiceService.VoiceServiceError["reason"]): CloudSpeechError["reason"] =>
  reason === "rejected-key" ||
  reason === "rate-limit" ||
  reason === "model-unavailable" ||
  reason === "missing-key"
    ? reason
    : "unavailable";

/**
 * What Gemini (Helium) hears a recording with besides the shared dictionary: the project's name, and a line
 * only for an option the user turned on. The service keeps the prompt short; T3 adds no subject.
 */
function neonRequest(language: string, options: SpeechTranscriptionOptions) {
  const cue = options.speechCorrectionWord?.trim() ?? "";
  const context = [
    ...(options.speechTranslateToEnglish ? ["Write the transcript translated into English."] : []),
    ...(cue
      ? [`When the speaker says "${cue}", keep that word exactly as said: a later step acts on it.`]
      : []),
  ];
  const known = new Set([cue.toLowerCase()]);
  const terms = [
    ...(options.speechHints ?? []).map((term) => ({ term })),
    // Clients from before the shared dictionary still send their own lists.
    ...options.speechCustomWords.map(({ term, aliases }) =>
      aliases.length ? { term, hint: `may sound like: ${aliases.join(", ")}` } : { term },
    ),
  ].filter(({ term }) => {
    const key = term.toLowerCase();
    if (known.has(key)) return false;
    known.add(key);
    return true;
  });
  return {
    terms,
    context,
    language: options.speechTranslateToEnglish || language === "auto" ? undefined : language,
  };
}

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
  audio: File,
  language: string,
  options: SpeechTranscriptionOptions,
) {
  const form = new FormData();
  form.set("model", endpoints[provider].model);
  if (language !== "auto") form.set(provider === "openai" ? "languages[]" : "language", language);
  for (const term of speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
    provider === "openai" ? (term) => !/[<>\r\n]/.test(term) : undefined,
  )) {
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
  form.set("file", audio);
  return HttpClientRequest.bodyFormData(form);
}

function openRouterBody(model: string, audio: Uint8Array, language: string, format: "wav" | "m4a") {
  return HttpClientRequest.bodyJsonUnsafe({
    model,
    input_audio: {
      data: Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength).toString("base64"),
      format,
    },
    ...(language !== "auto" ? { language } : {}),
    provider: { zdr: true },
  });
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
      encoding?: SpeechRequestAudioEncoding,
    ) => Effect.Effect<string, CloudSpeechError | SpeechInvalidAudioError | ServerSettingsError>;
  }
>()("t3/speech/CloudSpeech") {}

export const layer = Layer.effect(
  CloudSpeech,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const resolver = yield* SecretResolver.SecretResolver;
    const http = yield* HttpClient.HttpClient;
    const voice = yield* VoiceService.VoiceService;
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
        encoding: SpeechRequestAudioEncoding = "float32",
      ) {
        const source = yield* credential(provider);
        if (!source) return yield* new CloudSpeechError({ provider, reason: "missing-key" });
        if (provider === "openrouter" && (!model || !isModelId(model)))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        // Ogg Opus goes to Gemini as it is and M4A to the others; the rest becomes WAV, which T3 One
        // makes itself for them. PCM16 goes straight into the WAV container without a Float32 round-trip.
        const recording = yield* Effect.try({
          try: (): { readonly audio: Uint8Array; readonly mime: string } => {
            if (encoding === "ogg") {
              if (provider !== "neon") throw new Error("Only Gemini takes Ogg audio.");
              if (pcm.byteLength === 0) throw new Error("Empty Ogg audio.");
              return { audio: pcm, mime: "audio/ogg" };
            }
            if (encoding === "m4a") {
              if (provider === "neon") throw new Error("Gemini takes Ogg or PCM audio.");
              if (pcm.byteLength === 0) throw new Error("Empty M4A audio.");
              return { audio: pcm, mime: "audio/mp4" };
            }
            if (encoding === "pcm16") {
              if (pcm.byteLength === 0 || pcm.byteLength % Int16Array.BYTES_PER_ELEMENT !== 0)
                throw new Error("Invalid PCM16 audio.");
              return { audio: encodeSpeechWav({ s16le: pcm }), mime: "audio/wav" };
            }
            return { audio: encodeSpeechWav(decodeSpeechPcm(pcm)), mime: "audio/wav" };
          },
          catch: (error) =>
            new SpeechInvalidAudioError({
              byteLength: pcm.byteLength,
              message: error instanceof Error ? error.message : "Invalid audio.",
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
        if (provider === "neon") {
          const current = yield* credential(provider);
          if (!current || !sameCredential(source, current))
            return yield* new CloudSpeechError({
              provider,
              reason: current ? "key-changed" : "missing-key",
            });
          // The service asks for clean verbatim, so T3's filler-word pass would only undo it.
          return yield* voice
            .transcribe({
              ...recording,
              geminiKey: key,
              ...neonRequest(language, options),
            })
            .pipe(
              Effect.tapError((error) => Effect.logWarning("Gemini transcription failed", error)),
              Effect.mapError(
                (error) => new CloudSpeechError({ provider, reason: neonReason(error.reason) }),
              ),
            );
        }
        const format = encoding === "m4a" ? "m4a" : "wav";
        const file = new File([recording.audio.slice()], `dictation.${format}`, {
          type: recording.mime,
        });
        const words = yield* voice.withDictionary(options.speechCustomWords);
        const shared = { ...options, speechCustomWords: words };
        const request = HttpClientRequest.post(endpoints[provider].url).pipe(
          HttpClientRequest.bearerToken(Redacted.make(key)),
          provider === "openrouter"
            ? openRouterBody(model!, recording.audio, language, format)
            : audioBody(provider, file, language, shared),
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
        if (response.status < 200 || response.status >= 300) return { rejected: response } as const;
        const { text } = yield* HttpClientResponse.schemaBodyJson(
          EnvironmentSpeechTranscriptionResult,
        )(response).pipe(Effect.mapError(unavailable));
        const corrected = applySpeechAliases(text, words);
        return (
          options.speechRemoveFillerWords
            ? removeSpeechFillerWords(corrected, language, options.speechCorrectionWord)
            : corrected
        ).trim();
      },
      (effect, provider) =>
        effect.pipe(
          Effect.timeoutOrElse({
            // A long recording takes Gemini a while (the service allows it up to 30 minutes a try),
            // and the service may hear one Gemini refused with its local model.
            duration: provider === "neon" ? "30 minutes" : "2 minutes",
            orElse: () => Effect.fail(new CloudSpeechError({ provider, reason: "unavailable" })),
          }),
          Effect.filterOrElse(
            (result) => typeof result === "string",
            ({ rejected }) =>
              Effect.fail(
                new CloudSpeechError({
                  provider,
                  reason: rejectionReason(provider, rejected.status),
                }),
              ),
          ),
        ),
    );
    return CloudSpeech.of({ configured, models, setKey, transcribe });
  }),
);
