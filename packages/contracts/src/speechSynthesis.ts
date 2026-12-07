// Fork: the streaming read aloud the user's t3-one Android app uses (`speech.synthesize`,
// `speech.geminiVoices`), spoken by Gemini voices. Web and the fork's Android app use upstream's
// read aloud instead.
import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";

const SPEECH_SYNTHESIS_MAX_TEXT_LENGTH = 200_000;

export const SpeechSynthesisInput = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(SPEECH_SYNTHESIS_MAX_TEXT_LENGTH)),
  /** Older clients send the reply itself too, for a rewrite this environment no longer does. */
  markdown: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(SPEECH_SYNTHESIS_MAX_TEXT_LENGTH)),
  ),
  /** A `geminiVoices` voice; any other voice speaks with Gemini's default one. */
  voice: Schema.String.check(Schema.isMaxLength(200)),
});
export type SpeechSynthesisInput = typeof SpeechSynthesisInput.Type;

export const SpeechSynthesisEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("progress"),
    stage: Schema.Literals(["wording", "downloading-model", "starting", "generating"]),
    completed: NonNegativeInt,
    total: Schema.NullOr(NonNegativeInt),
    estimatedDurationSeconds: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("chunk"),
    /** A complete 24 kHz 16-bit mono WAV file. */
    audio: Schema.Uint8Array,
    durationSeconds: Schema.Number,
    notice: Schema.optionalKey(Schema.String),
  }),
]);
export type SpeechSynthesisEvent = typeof SpeechSynthesisEvent.Type;

export class SpeechStreamError extends Schema.TaggedError<SpeechStreamError>()(
  "SpeechStreamError",
  { message: Schema.String },
) {}

/** A voice from Gemini's voice library; studio voices are `gemini-` and their lowercase name. */
export const GeminiLibraryVoice = Schema.Struct({
  voice: Schema.String,
  name: Schema.String,
  accent: Schema.NullOr(Schema.String),
  languageCode: Schema.NullOr(Schema.String),
  gender: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  /** A voice the key's own project designed or replicated. */
  custom: Schema.Boolean,
});
export type GeminiLibraryVoice = typeof GeminiLibraryVoice.Type;

export const GeminiVoiceLibrary = Schema.Struct({ voices: Schema.Array(GeminiLibraryVoice) });

export const GEMINI_SPEECH_MODELS = ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"] as const;
export const GeminiSpeechModel = Schema.Literals(GEMINI_SPEECH_MODELS);
export type GeminiSpeechModel = typeof GeminiSpeechModel.Type;
