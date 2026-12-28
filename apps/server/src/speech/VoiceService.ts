import * as NodeOS from "node:os";

import { DEFAULT_READ_ALOUD_MODEL, type ReadAloudModel } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { CloudSpeechApiKey, type SpeechCustomWords } from "@t3tools/contracts/speech";
import {
  SharedVoice,
  VoiceDictionaryEntry,
  type VoiceSettings,
  type VoiceSettingsPatch,
} from "@t3tools/contracts/speechSynthesis";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSettings from "../serverSettings.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";

/**
 * The user's voice service (`~/src/voice`): one implementation of transcription, read aloud
 * scripts and speech for all their apps, and one voice and dictionary for all of them. It runs
 * beside this server and holds no keys: each call brings this host's Gemini key and, for
 * scripts, the Claude pool key its `claude-pool` provider uses, so the bills stay T3's.
 */
/**
 * Beside this server on the VPS; from anywhere else on the tailnet (the laptop's desktop app)
 * through the VPS's tailnet port for it, as the Claude pool is reached.
 */
const DEFAULT_URL =
  NodeOS.hostname() === "vps" ? "http://127.0.0.1:8750" : "https://vps.tailcf3a8a.ts.net:8751";
/** What a reading says about the reply it scripts; the service keeps the rest of the prompt. */
const SCRIPT_ABOUT = "a reply from the user's coding agent";
/** Longest quiet stretch of a reading: the service may wait on Gemini's per-minute limit. */
const SPEAK_IDLE_TIMEOUT = Duration.minutes(3);
/** T3 dictates with Gemini 4 Helium at low thinking, not the service's Neon: the user's choice on 2026-12-18. */
const TRANSCRIBE_MODEL = "helium";

export class VoiceServiceError extends Schema.TaggedError<VoiceServiceError>()(
  "VoiceServiceError",
  {
    reason: Schema.Literals([
      "missing-key",
      "bad-request",
      "rejected-key",
      "rate-limit",
      "model-unavailable",
      "unavailable",
    ]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const ErrorBody = Schema.Struct({ error: Schema.String, reason: Schema.String });
const SettingsBody = Schema.Struct({
  voice: Schema.String,
  dictionary: Schema.Array(VoiceDictionaryEntry),
});
const VoicesBody = Schema.Struct({ voices: Schema.Array(SharedVoice) });
const TranscriptBody = Schema.Struct({ text: Schema.String });
const ScriptBody = Schema.Struct({ parts: Schema.Array(Schema.String) });
const SpeakLine = Schema.Struct({
  audio: Schema.optionalKey(Schema.String),
  done: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});
const decodeSpeakLine = Schema.decodeUnknownOption(Schema.fromJsonString(SpeakLine));
const isApiKey = Schema.is(CloudSpeechApiKey);
const REASONS = ["bad-request", "rejected-key", "rate-limit", "model-unavailable"] as const;
const reasonOf = (reason: string): VoiceServiceError["reason"] =>
  REASONS.find((known) => known === reason) ?? "unavailable";

const unreachable = (cause?: unknown) =>
  new VoiceServiceError({
    reason: "unavailable",
    detail: "The voice service on this host couldn't be reached.",
    cause,
  });

export interface TranscribeInput {
  /** The recording, WAV or Ogg Opus, as `mime` says. */
  readonly audio: Uint8Array;
  readonly mime: string;
  readonly geminiKey: string;
  /** Words beyond the shared dictionary, such as the project's name. */
  readonly terms: ReadonlyArray<VoiceDictionaryEntry>;
  /** Lines about this recording only an option the user turned on needs. */
  readonly context: ReadonlyArray<string>;
  /** Omitted when the language is detected. */
  readonly language?: string | undefined;
}

export class VoiceService extends Context.Service<
  VoiceService,
  {
    /** The shared voice and dictionary, and the voices every app offers. */
    readonly settings: Effect.Effect<VoiceSettings, VoiceServiceError>;
    readonly updateSettings: (
      patch: VoiceSettingsPatch,
    ) => Effect.Effect<VoiceSettings, VoiceServiceError>;
    /** The shared voice's Gemini id. */
    readonly voice: Effect.Effect<string, VoiceServiceError>;
    /** The words of one recording, heard with the shared dictionary. */
    readonly transcribe: (input: TranscribeInput) => Effect.Effect<string, VoiceServiceError>;
    /** A reply in Markdown as the paragraphs a voice reads. */
    readonly script: (markdown: string) => Effect.Effect<ReadonlyArray<string>, VoiceServiceError>;
    /** 24 kHz mono 16-bit little-endian PCM saying `parts` in `voice` as it is spoken: with `model`, or the other one while only that has free readings left. */
    readonly speak: (
      parts: ReadonlyArray<string>,
      voice: string,
      model?: ReadAloudModel,
    ) => Stream.Stream<Uint8Array, VoiceServiceError>;
    /**
     * `words` with the shared dictionary's terms after them, for the transcription paths the
     * service doesn't serve (local models, other cloud providers, cleanup). Unchanged when the
     * service can't be reached.
     */
    readonly withDictionary: (words: SpeechCustomWords) => Effect.Effect<SpeechCustomWords>;
  }
>()("t3/speech/VoiceService") {}

/** The pool on this host, or the VPS's pool over the tailnet: the one the voice service calls. */
const POOL_URL =
  /^(https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?|https:\/\/vps\.[\w-]+\.ts\.net:8318)(\/|$)/i;

export const layer = Layer.effect(
  VoiceService,
  Effect.gen(function* () {
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const resolver = yield* SecretResolver.SecretResolver;
    const http = yield* HttpClient.HttpClient;
    const baseUrl = (yield* Config.String("T3CODE_VOICE_URL").pipe(Config.withDefault(DEFAULT_URL)))
      .trim()
      .replace(/\/+$/, "");

    const execute = (request: HttpClientRequest.HttpClientRequest) =>
      http
        .execute(request)
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.mapError(unreachable),
        );

    /** The service's answer as `schema`, or the reason and message it refused with. */
    const call = <S extends Schema.Top>(
      request: HttpClientRequest.HttpClientRequest,
      schema: S,
    ): Effect.Effect<S["Type"], VoiceServiceError, S["DecodingServices"]> =>
      execute(request).pipe(
        Effect.flatMap((response) =>
          response.status >= 200 && response.status < 300
            ? HttpClientResponse.schemaBodyJson(schema)(response).pipe(Effect.mapError(unreachable))
            : refusal(response),
        ),
      );

    const refusal = (response: HttpClientResponse.HttpClientResponse) =>
      HttpClientResponse.schemaBodyJson(ErrorBody)(response).pipe(
        Effect.option,
        Effect.flatMap((body) =>
          Effect.fail(
            Option.match(body, {
              onNone: () => unreachable(),
              onSome: ({ error, reason }) =>
                new VoiceServiceError({ reason: reasonOf(reason), detail: error }),
            }),
          ),
        ),
      );

    const readSettings = Effect.fn("VoiceService.readSettings")(function* () {
      return yield* settingsService.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new VoiceServiceError({
              reason: "unavailable",
              detail: "Couldn't read this host's settings.",
              cause,
            }),
        ),
      );
    });

    const geminiKey = Effect.fn("VoiceService.geminiKey")(function* () {
      const source = (yield* readSettings()).cloudSpeechCredentials.gemini;
      const missing = new VoiceServiceError({
        reason: "missing-key",
        detail: "Add a Gemini API key in Settings → Chat → Read aloud.",
      });
      if (!source) return yield* missing;
      if (isSecretReference(source)) yield* resolver.invalidate([source]);
      const key = yield* requireSettingsSecret(resolver, source).pipe(
        Effect.mapError(
          (cause) =>
            new VoiceServiceError({
              reason: "missing-key",
              detail: "Couldn't read this host's Gemini API key.",
              cause,
            }),
        ),
      );
      return isApiKey(key) ? key : yield* missing;
    });

    // The pool is the CLIProxy hub the `claude-pool` instance talks to; without its
    // key the service scripts with Gemini instead.
    const poolKey = Effect.fn("VoiceService.poolKey")(function* () {
      const settings = yield* readSettings();
      for (const instance of Object.values(settings.providerInstances)) {
        if (instance.enabled === false || instance.driver !== "claudeAgent") continue;
        const variables = instance.environment ?? [];
        const base = variables.find(({ name }) => name === "ANTHROPIC_BASE_URL")?.value;
        if (typeof base !== "string" || !POOL_URL.test(base)) continue;
        for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
          const value = variables.find((variable) => variable.name === name)?.value;
          if (!value) continue;
          const key = yield* requireSettingsSecret(resolver, value).pipe(Effect.option);
          if (Option.isSome(key) && key.value.trim()) return key.value.trim();
        }
      }
      return undefined;
    });

    const voices = call(HttpClientRequest.get(`${baseUrl}/voices`), VoicesBody);
    const withVoices = (current: typeof SettingsBody.Type) =>
      voices.pipe(Effect.map(({ voices: list }): VoiceSettings => ({ ...current, voices: list })));

    const settings = call(HttpClientRequest.get(`${baseUrl}/settings`), SettingsBody).pipe(
      Effect.flatMap(withVoices),
      Effect.withSpan("VoiceService.settings"),
    );

    const updateSettings = Effect.fn("VoiceService.updateSettings")(function* (
      patch: VoiceSettingsPatch,
    ) {
      const saved = yield* call(
        HttpClientRequest.patch(`${baseUrl}/settings`).pipe(
          HttpClientRequest.bodyJsonUnsafe(patch),
        ),
        SettingsBody,
      );
      return yield* withVoices(saved);
    });

    const voice = call(HttpClientRequest.get(`${baseUrl}/settings`), SettingsBody).pipe(
      Effect.map((current) => current.voice),
    );

    const transcribe = Effect.fn("VoiceService.transcribe")(function* (input: TranscribeInput) {
      const { text } = yield* call(
        HttpClientRequest.post(`${baseUrl}/transcribe`).pipe(
          HttpClientRequest.setHeader("x-goog-api-key", input.geminiKey),
          HttpClientRequest.bodyJsonUnsafe({
            audio: Buffer.from(input.audio).toString("base64"),
            mime: input.mime,
            model: TRANSCRIBE_MODEL,
            free: true,
            ...(input.terms.length > 0 ? { terms: input.terms } : {}),
            ...(input.context.length > 0 ? { context: input.context } : {}),
            ...(input.language ? { language: input.language } : {}),
          }),
        ),
        TranscriptBody,
      );
      return text.trim();
    });

    const script = Effect.fn("VoiceService.script")(function* (markdown: string) {
      const gemini = yield* geminiKey().pipe(Effect.option);
      const pool = yield* poolKey();
      const { parts } = yield* call(
        HttpClientRequest.post(`${baseUrl}/script`).pipe(
          Option.isSome(gemini)
            ? HttpClientRequest.setHeader("x-goog-api-key", gemini.value)
            : (request) => request,
          pool ? HttpClientRequest.setHeader("x-pool-key", pool) : (request) => request,
          HttpClientRequest.bodyJsonUnsafe({ markdown, about: SCRIPT_ABOUT }),
        ),
        ScriptBody,
      );
      return parts;
    });

    const speak: VoiceService["Service"]["speak"] = (
      parts,
      chosen,
      model = DEFAULT_READ_ALOUD_MODEL,
    ) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const key = yield* geminiKey();
          const response = yield* execute(
            HttpClientRequest.post(`${baseUrl}/speak`).pipe(
              HttpClientRequest.setHeader("x-goog-api-key", key),
              // `free`: the service's shared free-tier key first, this host's key once that runs out.
              HttpClientRequest.bodyJsonUnsafe({ parts, voice: chosen, model, free: true }),
            ),
          );
          if (response.status < 200 || response.status >= 300) return yield* refusal(response);
          let finished = false;
          return response.stream.pipe(
            Stream.mapError(unreachable),
            Stream.timeoutOrElse({
              duration: SPEAK_IDLE_TIMEOUT,
              orElse: () =>
                Stream.fail(
                  new VoiceServiceError({ reason: "unavailable", detail: "Speech stalled." }),
                ),
            }),
            Stream.decodeText,
            Stream.splitLines,
            Stream.mapEffect((line): Effect.Effect<Uint8Array | null, VoiceServiceError> => {
              const event = decodeSpeakLine(line);
              if (Option.isNone(event)) return Effect.succeed(null);
              const { audio, done, error } = event.value;
              if (audio !== undefined) {
                const pcm = Base64.decode(audio);
                return Effect.succeed(Result.isSuccess(pcm) ? pcm.success : null);
              }
              if (done === undefined) return Effect.succeed(null);
              finished = true;
              return done === "ok"
                ? Effect.succeed(null)
                : Effect.fail(
                    new VoiceServiceError({
                      reason: done === "limit" ? "rate-limit" : "unavailable",
                      detail:
                        error ??
                        (done === "limit"
                          ? "Gemini's speech limit was reached."
                          : "Gemini couldn't say this reply."),
                    }),
                  );
            }),
            Stream.filter((pcm): pcm is Uint8Array => pcm !== null && pcm.byteLength > 0),
            Stream.concat(
              Stream.suspend(() => (finished ? Stream.empty : Stream.fail(unreachable()))),
            ),
          );
        }),
      ).pipe(Stream.withSpan("VoiceService.speak"));

    const withDictionary = Effect.fn("VoiceService.withDictionary")(function* (
      words: SpeechCustomWords,
    ) {
      const current = yield* call(HttpClientRequest.get(`${baseUrl}/settings`), SettingsBody).pipe(
        Effect.option,
      );
      if (Option.isNone(current)) return words;
      const known = new Set(
        words.flatMap(({ term, aliases }) => [term, ...aliases].map((word) => word.toLowerCase())),
      );
      const added = current.value.dictionary.flatMap(({ term }) => {
        if (term.length > 50 || known.has(term.toLowerCase())) return [];
        known.add(term.toLowerCase());
        return [{ term, aliases: [] }];
      });
      return [...words, ...added].slice(0, 100);
    });

    return VoiceService.of({
      settings,
      updateSettings,
      voice,
      transcribe,
      script,
      speak,
      withDictionary,
    });
  }),
);
