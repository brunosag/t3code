// Text preparation for Phonon, which spells out numbers, amounts and symbols itself.
export const SPEECH_SAMPLE_RATE = 24_000;
/**
 * Each chunk plays as its own clip, so a boundary is a cut the listener can hear. Phonon splits
 * longer text at sentences itself and joins the audio seamlessly, so chunks hold whole sentences.
 */
const MAX_CHUNK_CHARS = 1000;
/** Gemini streams audio back, so one request can hold several minutes without delaying start. */
const GEMINI_MAX_SEGMENT_CHARS = 4000;
/** A first sentence longer than this is cut at a clause, so playback starts sooner. */
const FIRST_CHUNK_CHARS = 120;
/** Phonon's speaking rate in English, for an estimate before any audio exists. */
const CHARACTERS_PER_SECOND = 15;

/**
 * Phonon reads underscores aloud and runs hyphenated words together ("read-aloud" becomes
 * one word), so both become spaces. Hyphens between digits stay: Phonon reads ranges.
 */
export function prepareSpeechText(text: string): string {
  return text
    .replace(/(?<=[\p{L}\p{N}])_+(?=[\p{L}\p{N}])/gu, " ")
    .replace(/(?<=\p{L})-(?=\p{L})/gu, " ");
}

function splitFirstClause(sentence: string): string[] {
  if (sentence.length <= FIRST_CHUNK_CHARS) return [sentence];
  const clause = /[,;:]\s/g;
  for (const match of sentence.matchAll(clause)) {
    if (match.index < 20) continue;
    if (match.index >= MAX_CHUNK_CHARS) break;
    return [sentence.slice(0, match.index + 1), sentence.slice(match.index + 2)];
  }
  return [sentence];
}

/** Cuts a sentence too long for one chunk at its last clause or word before the limit. */
function splitLongSentence(sentence: string, maxChars: number): string[] {
  const pieces: string[] = [];
  let remaining = sentence;
  while (remaining.length > maxChars) {
    const head = remaining.slice(0, maxChars);
    const clause = Math.max(...[", ", "; ", ": "].map((mark) => head.lastIndexOf(mark)));
    const end = clause > maxChars / 2 ? clause + 1 : head.lastIndexOf(" ");
    const cut = end > 0 ? end : maxChars;
    pieces.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) pieces.push(remaining);
  return pieces;
}

function sentencesOf(text: string, maxChars = MAX_CHUNK_CHARS): string[] {
  const sentences: string[] = [];
  for (const line of text.split(/\n+/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Lines run together within a chunk, so a heading or list item keeps its pause.
    const closed = /[\p{L}\p{N}]$/u.test(trimmed) ? `${trimmed}.` : trimmed;
    for (const sentence of closed.split(/(?<=[.!?])\s+/)) {
      if (sentence) sentences.push(...splitLongSentence(sentence, maxChars));
    }
  }
  return sentences;
}

/**
 * Packs text into large sentence-aligned segments for Gemini streaming, so most replies take
 * one API request instead of a burst of short ones.
 */
export function splitGeminiSpeechText(text: string, maxChars = GEMINI_MAX_SEGMENT_CHARS): string[] {
  const segments: string[] = [];
  let current = "";
  for (const sentence of sentencesOf(text, maxChars)) {
    if (current && current.length + 1 + sentence.length > maxChars) {
      segments.push(current);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) segments.push(current);
  return segments;
}

/**
 * Splits text into chunks so playback can start before the whole text is ready: the first
 * sentence alone, then whole sentences in growing chunks.
 */
export function splitSpeechText(text: string): string[] {
  const [first, ...rest] = sentencesOf(text);
  if (first === undefined) return [];
  const [opening, remainder] = splitFirstClause(first);
  const chunks = [opening!];
  let before = opening!.length;
  let current = remainder ?? "";
  for (const sentence of rest) {
    // No longer than the speech before it, which plays while it generates at twice real time.
    const limit = Math.min(MAX_CHUNK_CHARS, Math.max(FIRST_CHUNK_CHARS, before));
    if (current && current.length + 1 + sentence.length > limit) {
      chunks.push(current);
      before += current.length;
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/** Seconds of speech for `remaining`, at the rate generated so far once there is some. */
export function estimateRemainingSeconds(
  remaining: ReadonlyArray<string>,
  generated: { readonly characters: number; readonly seconds: number },
): number {
  const rate =
    generated.seconds > 0 ? generated.characters / generated.seconds : CHARACTERS_PER_SECOND;
  return remaining.reduce((total, chunk) => total + chunk.length, 0) / rate;
}

/** Encodes mono samples as a 16-bit PCM WAV file, half the size of the model's float output. */
export function encodeWav(samples: Float32Array): Uint8Array {
  const pcm = new Uint8Array(samples.length * 2);
  const view = new DataView(pcm.buffer);
  for (let index = 0; index < samples.length; index++) {
    const sample = Math.max(-1, Math.min(1, samples[index]!));
    view.setInt16(index * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return wavFromPcm16(pcm);
}

/** Wraps mono 16-bit little-endian PCM at the speech sample rate in a WAV header. */
export function wavFromPcm16(pcm: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(44 + pcm.byteLength);
  const view = new DataView(bytes.buffer);
  const writeAscii = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index++) {
      view.setUint8(offset + index, value.charCodeAt(index));
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SPEECH_SAMPLE_RATE, true);
  view.setUint32(28, SPEECH_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  bytes.set(pcm, 44);
  return bytes;
}

/** Seconds of audio in a WAV file from `encodeWav`, or null when it isn't a whole one. */
export function wavDurationSeconds(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dataBytes = view.getUint32(40, true);
  return bytes.byteLength === 44 + dataBytes ? dataBytes / 2 / SPEECH_SAMPLE_RATE : null;
}

export function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  if (parts.length === 0) return new Uint8Array();
  if (parts.length === 1) return parts[0]!;
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}

const BYTES_PER_SECOND = SPEECH_SAMPLE_RATE * 2;
const WINDOW_MS = 10;
const WINDOW_SAMPLES = (SPEECH_SAMPLE_RATE * WINDOW_MS) / 1000;
const WINDOW_BYTES = WINDOW_SAMPLES * 2;
const SILENCE_MEAN_AMPLITUDE = 250;

function windowMeanAmplitude(pcm: Uint8Array, byteOffset: number): number {
  const view = new DataView(pcm.buffer, pcm.byteOffset + byteOffset, WINDOW_BYTES);
  let sum = 0;
  for (let sample = 0; sample < WINDOW_SAMPLES; sample++) {
    sum += Math.abs(view.getInt16(sample * 2, true));
  }
  return sum / WINDOW_SAMPLES;
}

function findSplitByte(
  pcm: Uint8Array,
  minBytes: number,
  maxBytes: number,
  minQuietWindows: number,
): number | null {
  const startWindow = Math.floor(minBytes / WINDOW_BYTES);
  const availableWindows = Math.floor(Math.min(pcm.byteLength, maxBytes) / WINDOW_BYTES);
  let quietStart = -1;
  let quietestWindow = startWindow;
  let quietestLevel = Number.POSITIVE_INFINITY;
  for (let window = startWindow; window < availableWindows; window++) {
    const level = windowMeanAmplitude(pcm, window * WINDOW_BYTES);
    if (level < quietestLevel) {
      quietestLevel = level;
      quietestWindow = window;
    }
    if (level < SILENCE_MEAN_AMPLITUDE) {
      if (quietStart === -1) quietStart = window;
      if (window - quietStart + 1 >= minQuietWindows) {
        const midpoint = Math.floor((quietStart + window + 1) / 2);
        return midpoint * WINDOW_BYTES;
      }
    } else {
      quietStart = -1;
    }
  }
  if (pcm.byteLength >= maxBytes) {
    return (quietestWindow + 1) * WINDOW_BYTES;
  }
  return null;
}

/**
 * Slices a continuous 24 kHz 16-bit mono PCM stream into playable clips at natural pauses, so
 * playback starts quickly without mid-word cuts or oversized WebSocket frames.
 */
export function createPcmChunkSlicer(options?: {
  readonly firstMinSeconds?: number;
  readonly firstMaxSeconds?: number;
  readonly nextMinSeconds?: number;
  readonly nextMaxSeconds?: number;
}) {
  const firstMinBytes = Math.round((options?.firstMinSeconds ?? 2) * BYTES_PER_SECOND);
  const firstMaxBytes = Math.round((options?.firstMaxSeconds ?? 6) * BYTES_PER_SECOND);
  const nextMinBytes = Math.round((options?.nextMinSeconds ?? 12) * BYTES_PER_SECOND);
  const nextMaxBytes = Math.round((options?.nextMaxSeconds ?? 25) * BYTES_PER_SECOND);
  let buffer: Uint8Array = new Uint8Array();
  let emittedFirst = false;

  const push = (pcm: Uint8Array): Uint8Array[] => {
    if (pcm.byteLength === 0) return [];
    buffer = buffer.byteLength === 0 ? pcm : concatBytes([buffer, pcm]);
    const slices: Uint8Array[] = [];
    for (;;) {
      const minBytes = emittedFirst ? nextMinBytes : firstMinBytes;
      const maxBytes = emittedFirst ? nextMaxBytes : firstMaxBytes;
      const minQuietWindows = emittedFirst ? 10 : 8;
      if (buffer.byteLength < minBytes) break;
      const cut = findSplitByte(buffer, minBytes, maxBytes, minQuietWindows);
      if (cut === null) break;
      slices.push(buffer.subarray(0, cut));
      buffer = buffer.subarray(cut);
      emittedFirst = true;
    }
    return slices;
  };

  const flush = (): Uint8Array | null => {
    if (buffer.byteLength < 2) {
      buffer = new Uint8Array();
      return null;
    }
    const even = buffer.byteLength - (buffer.byteLength % 2);
    const tail = buffer.subarray(0, even);
    buffer = new Uint8Array();
    emittedFirst = true;
    return tail;
  };

  return { push, flush };
}
