import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";
import { GeminiVoice, ReadAloudModel, ReadAloudVoiceSetting } from "./settings.ts";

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
  /** Gemini speech model for Gemini voices; defaults to Flash-Lite when omitted. */
  model: Schema.optionalKey(ReadAloudModel),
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

/**
 * The user's voice settings, one set for all their apps (T3, Shin, Tutor), kept by the voice
 * service on the host: the voice replies are read in and the dictionary recordings are heard with.
 */
export const VoiceDictionaryEntry = Schema.Struct({
  term: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  /** What the term is, or what it may sound like, for the model hearing it. */
  hint: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(300))),
});
export type VoiceDictionaryEntry = typeof VoiceDictionaryEntry.Type;

/** A voice every app's picker offers; `id` is Gemini's. */
export const SharedVoice = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  accent: Schema.String,
  gender: Schema.String,
  detail: Schema.String,
});
export type SharedVoice = typeof SharedVoice.Type;

export const VoiceSettings = Schema.Struct({
  voice: Schema.String,
  dictionary: Schema.Array(VoiceDictionaryEntry),
  voices: Schema.Array(SharedVoice),
});
export type VoiceSettings = typeof VoiceSettings.Type;

/** Replaces what it names: the whole dictionary, or the voice. */
export const VoiceSettingsPatch = Schema.Struct({
  voice: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(81))),
  dictionary: Schema.optionalKey(Schema.Array(VoiceDictionaryEntry).check(Schema.isMaxLength(300))),
});
export type VoiceSettingsPatch = typeof VoiceSettingsPatch.Type;

export class VoiceSettingsError extends Schema.TaggedError<VoiceSettingsError>()(
  "VoiceSettingsError",
  { message: Schema.String },
) {}

/** A shared voice in the shape clients before the shared settings list (`speech.geminiVoices`). */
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
