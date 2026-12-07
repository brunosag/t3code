// Fork: Gemini voices for read aloud, spoken with the host's Gemini API key (`cloudSpeechCredentials.gemini`).
import {
  GEMINI_SPEECH_MODELS,
  SpeechSynthesisError,
  type GeminiLibraryVoice,
  type SpeechSynthesisCatalog,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Sse from "effect/encoding/Sse";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions?alt=sse";
export const GEMINI_VOICES_URL = "https://generativelanguage.googleapis.com/v1beta/voices";
export const GEMINI_SPEECH_RATE = 24_000;
/** Pieces stream over SSE, so large ones start as fast as small ones and spend fewer requests. */
export const GEMINI_SYNTHESIS_TEXT_LIMIT = 4000;
export const [GEMINI_FLASH_TTS, GEMINI_FLASH_LITE_TTS] = GEMINI_SPEECH_MODELS;
export const GEMINI_DEFAULT_VOICE = "Kore";
// Hundreds of voices in a few pages; a bound keeps a looping page token from running forever.
export const GEMINI_MAX_VOICE_PAGES = 10;
const RATE_LIMIT_RETRIES = 3;

/** Gemini's 30 studio voices, offered even when the voice library can't be listed. */
const STUDIO_VOICES = [
  "Zephyr",
  "Puck",
  "Charon",
  "Kore",
  "Fenrir",
  "Leda",
  "Orus",
  "Aoede",
  "Callirrhoe",
  "Autonoe",
  "Enceladus",
  "Iapetus",
  "Umbriel",
  "Algieba",
  "Despina",
  "Erinome",
  "Algenib",
  "Rasalgethi",
  "Laomedeia",
  "Achernar",
  "Alnilam",
  "Schedar",
  "Gacrux",
  "Pulcherrima",
  "Achird",
  "Zubenelgenubi",
  "Vindemiatrix",
  "Sadachbia",
  "Sadaltager",
  "Sulafat",
];

const VoicesPage = Schema.Struct({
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
export const decodeGeminiVoicesPage = Schema.decodeUnknownEffect(Schema.fromJsonString(VoicesPage));
export type GeminiListedVoice = NonNullable<typeof VoicesPage.Type.voices>[number];

const StreamEvent = Schema.Struct({
  event_type: Schema.optional(Schema.String),
  delta: Schema.optional(
    Schema.Struct({ type: Schema.optional(Schema.String), data: Schema.optional(Schema.String) }),
  ),
  error: Schema.optional(
    Schema.Struct({
      code: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
      status: Schema.optional(Schema.String),
    }),
  ),
});
const decodeStreamEvent = Schema.decodeUnknownOption(Schema.fromJsonString(StreamEvent));
const UnaryResponse = Schema.Struct({
  steps: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      content: Schema.optional(
        Schema.Array(Schema.Struct({ type: Schema.String, data: Schema.optional(Schema.String) })),
      ),
    }),
  ),
});
const ErrorBody = Schema.Struct({
  error: Schema.Struct({ message: Schema.optional(Schema.String) }),
});

const nonEmpty = (value: string | undefined) => value?.trim() || undefined;
const isOwnVoice = (voice: GeminiListedVoice) =>
  voice.type !== undefined && !/prebuilt/i.test(voice.type);
const isEnglish = (voice: GeminiListedVoice) => {
  const language = nonEmpty(voice.language_code);
  return language === undefined || /^en(-|$)/i.test(language);
};

/**
 * Read aloud's voices: the key's own voices, the studio voices, then the library's other English
 * voices by accent. Ids are Gemini's own, so studio voices keep their capitalized names.
 */
export function geminiSynthesisModels(
  listed: ReadonlyArray<GeminiListedVoice>,
): SpeechSynthesisCatalog["models"] {
  const studio = new Map(STUDIO_VOICES.map((voice) => [voice.toLowerCase(), voice]));
  const own: Array<[string, string]> = [];
  const accented: Array<[string, string, string]> = [];
  for (const voice of listed) {
    const id = nonEmpty(voice.id);
    if (!id || studio.has(id.toLowerCase())) continue;
    const name = nonEmpty(voice.display_name) ?? id;
    if (isOwnVoice(voice)) {
      own.push([id, `${name} (your voice)`]);
      continue;
    }
    if (!isEnglish(voice)) continue;
    const accent = nonEmpty(voice.accent);
    accented.push([id, accent ? `${name} (${accent})` : name, accent ?? ""]);
  }
  accented.sort((a, b) => a[2].localeCompare(b[2]) || a[1].localeCompare(b[1]));
  const voices = [...own, ...STUDIO_VOICES.map((voice) => [voice, voice] as const), ...accented];
  const entry = (id: string, name: string, description: string) => ({
    id,
    name,
    description,
    voices: voices.map(([voice]) => voice),
    voiceNames: Object.fromEntries(voices.map(([voice, label]) => [voice, label])),
    languages: ["en"],
  });
  return [
    {
      ...entry(GEMINI_FLASH_TTS, "Flash", "Switches to Flash-Lite while rate limited"),
      recommended: true,
    },
    entry(GEMINI_FLASH_LITE_TTS, "Flash-Lite", "Faster and cheaper, with higher rate limits"),
  ];
}

/** `speech.geminiVoices`: the key's own voices and English ones, as t3-one lists them. */
export function geminiLibraryVoices(
  listed: ReadonlyArray<GeminiListedVoice>,
): ReadonlyArray<GeminiLibraryVoice> {
  const voices = new Map<string, GeminiLibraryVoice>();
  for (const voice of listed) {
    const id = nonEmpty(voice.id);
    const custom = isOwnVoice(voice);
    if (!id || (!custom && !isEnglish(voice))) continue;
    const studio = STUDIO_VOICES.some((name) => name.toLowerCase() === id.toLowerCase());
    const saved = `gemini-${studio ? id.toLowerCase() : id}`;
    if (voices.has(saved)) continue;
    voices.set(saved, {
      voice: saved,
      name: nonEmpty(voice.display_name) ?? id,
      accent: nonEmpty(voice.accent) ?? null,
      languageCode: nonEmpty(voice.language_code) ?? null,
      gender: nonEmpty(voice.gender)?.toLowerCase() ?? null,
      description: nonEmpty(voice.description) ?? null,
      custom,
    });
  }
  return [...voices.values()];
}

/** Gemini's id for a `speech.geminiVoices` voice; anything else speaks with the default one. */
export function geminiVoiceId(voice: string) {
  if (!voice.startsWith("gemini-")) return GEMINI_DEFAULT_VOICE;
  const id = voice.slice("gemini-".length);
  return STUDIO_VOICES.find((name) => name.toLowerCase() === id.toLowerCase()) ?? id;
}

export function geminiSpeechRequest(input: {
  readonly text: string;
  readonly model: string;
  readonly voice: string;
}) {
  return HttpClientRequest.post(INTERACTIONS_URL).pipe(
    HttpClientRequest.setHeader("accept", "text/event-stream"),
    HttpClientRequest.bodyJsonUnsafe({
      model: input.model || GEMINI_FLASH_TTS,
      input: [
        {
          type: "user_input",
          // Gemini reads `<…>` as vocal tags and `|…|` as listener reactions. Same length, so
          // word offsets still match the request text.
          content: [{ type: "text", text: input.text.replace(/[<>|]/g, " ") }],
        },
      ],
      response_format: { type: "audio", mime_type: "audio/l16", sample_rate: GEMINI_SPEECH_RATE },
      generation_config: { speech_config: [{ voice: input.voice || GEMINI_DEFAULT_VOICE }] },
      stream: true,
    }),
  );
}

const streamErrorReason = (
  error: NonNullable<typeof StreamEvent.Type.error>,
): SpeechSynthesisError["reason"] => {
  const code = String(error.code ?? "").toLowerCase();
  const status = (error.status ?? "").toLowerCase();
  if (code === "429" || /rate_limit|resource_exhausted/.test(`${code} ${status}`))
    return "rate-limit";
  if (/^40[13]$/.test(code) || status.includes("permission") || status.includes("unauthenticated"))
    return "rejected-key";
  return "unavailable";
};

/** Raw 24 kHz mono 16-bit PCM from Gemini's SSE deltas, or from a unary JSON reply. */
export function geminiPcm(
  response: HttpClientResponse.HttpClientResponse,
): Stream.Stream<Uint8Array, unknown> {
  const fail = (reason: SpeechSynthesisError["reason"]) =>
    new SpeechSynthesisError({ provider: "neon", reason });
  if ((response.headers["content-type"] ?? "").toLowerCase().includes("application/json"))
    return Stream.fromEffect(
      HttpClientResponse.schemaBodyJson(UnaryResponse)(response).pipe(
        Effect.map(({ steps }) => {
          // Like the SDKs' `output_audio`, the last audio block is the answer.
          const audio = steps
            .filter((step) => step.type === "model_output")
            .flatMap((step) => step.content ?? [])
            .findLast((part) => part.type === "audio" && part.data);
          const pcm = Base64.decode(audio?.data ?? "");
          return Result.isSuccess(pcm) ? pcm.success : new Uint8Array(0);
        }),
      ),
    );
  return response.stream.pipe(
    Stream.decodeText(),
    Stream.pipeThroughChannel(Sse.decode()),
    Stream.mapEffect((event) => {
      const parsed = decodeStreamEvent(event.data.trim());
      if (parsed._tag === "None") return Effect.succeed(new Uint8Array(0));
      if (parsed.value.event_type === "error" || event.event === "error" || parsed.value.error)
        return Effect.fail(fail(streamErrorReason(parsed.value.error ?? {})));
      if (parsed.value.delta?.type !== "audio" || !parsed.value.delta.data)
        return Effect.succeed(new Uint8Array(0));
      const decoded = Base64.decode(parsed.value.delta.data);
      return Effect.succeed(Result.isSuccess(decoded) ? decoded.success : new Uint8Array(0));
    }),
    Stream.filter((chunk) => chunk.byteLength > 0),
  );
}

const retryAfterMs = (value: string | undefined, nowMs: number) => {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(trimmed);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : undefined;
};

/**
 * What to do about a 429 for `model`: wait and retry (honoring `Retry-After`, never for a daily
 * quota), then move Flash to Flash-Lite, or give up with null.
 */
export const geminiRateLimit = Effect.fn("GeminiSpeech.rateLimit")(function* (
  response: HttpClientResponse.HttpClientResponse,
  attempt: number,
  model: string,
) {
  const now = yield* Clock.currentTimeMillis;
  const wait = retryAfterMs(response.headers["retry-after"], now);
  const detail = yield* HttpClientResponse.schemaBodyJson(ErrorBody)(response).pipe(
    Effect.map((body) => body.error.message ?? ""),
    Effect.orElseSucceed(() => ""),
  );
  if (attempt < RATE_LIMIT_RETRIES && !/per day|daily|\brpd\b|requestsperday/i.test(detail))
    return {
      wait: Duration.millis(Math.min(15_000, Math.max(500, wait ?? 1500 * 2 ** attempt))),
    } as const;
  if ((model || GEMINI_FLASH_TTS) === GEMINI_FLASH_TTS)
    return { model: GEMINI_FLASH_LITE_TTS } as const;
  return null;
});
