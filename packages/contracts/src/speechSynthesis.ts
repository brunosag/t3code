import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";
import { GeminiVoice, ReadAloudVoiceSetting } from "./settings.ts";

/** Upper bound on one request; a long agent response is a few tens of thousands of characters. */
const SPEECH_SYNTHESIS_MAX_TEXT_LENGTH = 200_000;

export const SpeechSynthesisInput = Schema.Struct({
  /** Spoken as is unless the host rewrites `markdown`; empty when only that rewrite has words. */
  text: Schema.String.check(Schema.isMaxLength(SPEECH_SYNTHESIS_MAX_TEXT_LENGTH)),
  /** The reply itself, which a host with a read aloud model rewrites for speech instead of `text`. */
  markdown: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(SPEECH_SYNTHESIS_MAX_TEXT_LENGTH)),
  ),
  voice: ReadAloudVoiceSetting,
});
export type SpeechSynthesisInput = typeof SpeechSynthesisInput.Type;

/**
 * Speech is generated on the environment's host and streamed one sentence-sized
 * chunk at a time, so playback can start before the rest is generated.
 */
export const SpeechSynthesisEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("progress"),
    stage: Schema.Literals(["wording", "downloading-model", "starting", "generating"]),
    completed: NonNegativeInt,
    /** Null when the size of the stage is unknown. */
    total: Schema.NullOr(NonNegativeInt),
    /** Length of the whole response's audio, refined as each sentence is generated. */
    estimatedDurationSeconds: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("chunk"),
    /** A complete 16-bit mono WAV file. */
    audio: Schema.Uint8Array,
    durationSeconds: Schema.Number,
    /** Why this chunk, and the rest of the response, use the local voice instead of Gemini. */
    notice: Schema.optionalKey(Schema.String),
  }),
]);
export type SpeechSynthesisEvent = typeof SpeechSynthesisEvent.Type;

export class SpeechSynthesisError extends Schema.TaggedError<SpeechSynthesisError>()(
  "SpeechSynthesisError",
  {
    reason: Schema.Literals(["wording", "model-download", "engine"]),
    message: Schema.String,
  },
) {}

/** A voice from Gemini's voice library, as the host's Gemini API key lists it. */
export const GeminiLibraryVoice = Schema.Struct({
  voice: GeminiVoice,
  name: Schema.String,
  /** Gemini's regional accent, such as "Glasgow English". */
  accent: Schema.NullOr(Schema.String),
  /** BCP-47 tag, such as "en-GB". */
  languageCode: Schema.NullOr(Schema.String),
  gender: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  /** A voice the key's own project designed or replicated. */
  custom: Schema.Boolean,
});
export type GeminiLibraryVoice = typeof GeminiLibraryVoice.Type;

export const GeminiVoiceLibrary = Schema.Struct({ voices: Schema.Array(GeminiLibraryVoice) });
export type GeminiVoiceLibrary = typeof GeminiVoiceLibrary.Type;

export class GeminiVoiceLibraryError extends Schema.TaggedError<GeminiVoiceLibraryError>()(
  "GeminiVoiceLibraryError",
  { message: Schema.String },
) {}
