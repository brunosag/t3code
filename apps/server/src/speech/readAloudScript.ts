// Fork: rewrites replies for listening with the environment's read aloud rewrite model.
import { SpeechScriptError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as SpeechCache from "./SpeechCache.ts";

/** Markdown, code or TeX the voice would read out or stumble on. */
const UNSPOKEN = /[`*|\\{}_$^<>#[\]]/;
const MARKER = /<<(\d+)>>/g;

const SCRIPT_INSTRUCTIONS = `You turn a coding agent's reply into the script a text-to-speech voice reads aloud to the developer who asked for it. They are listening, not looking at the screen, and should come away knowing everything the reply says. While they listen, the reply's words are highlighted as they are spoken, so keep the reply's own words wherever a voice reads them well.

The reply comes as numbered blocks: its paragraphs, headings, list items, table rows and code blocks, in order. Rewrite each block on its own: say in it what that block says, nothing from other blocks, so the highlight stays in the right place.

Keep the reply's content, order and tone. Don't summarise, shorten, comment on or answer it; keep every point, caveat and number. Change only what a voice would read badly or what only works on the page:
- Say code the way a developer says it to a colleague: an identifier as its words ("use thread shell", "max chunk chars"), a command as you would read it out ("N P M run dev"), a flag by its name ("the hidden flag"), an expression or operator by what it does.
- Say a file path or file link by its file name, adding a folder only when the reply needs it to tell files apart, and a line number only when the reply relies on it.
- Say a URL by the site or page it points to. Leave out a commit hash, ID or long number, or name what it identifies, unless the reply depends on its value; then say its first few characters.
- Read maths the way a good teacher says it aloud: a subscript follows its letter without "sub" ("v 1", "x i"), with only the grouping needed for it to be heard right.
- Say symbols, arrows and shorthand as what they mean there: "to" or "becomes" for an arrow, "at least" for a greater-or-equal sign, "for example" for "e.g.", "versus" for "vs.".
- Spell out with spaces the letters said one by one ("P R", "C I", "U I", "S S H"); keep a name said as a word as one word ("JSON", "Tailscale").
- Write a number the way it is said when its reading isn't obvious: versions ("version 2 point 0 point 63"), units and sizes ("4 gigabytes", "180 milliseconds"), ranges, times and percentages.
- Don't read a code block line by line: say in a sentence what it is or does, unless it is a short command or line the listener needs, which you read out. Mention a long log, diff or output only as far as the reply relies on it.
- Read a table row as a sentence that names its columns where that helps.
- Drop emphasis, emoji and decoration, or say them as a word when they carry meaning ("done" for a check mark).
- Write in the reply's own language.

Write each block's script as plain sentences using only words, digits and ordinary punctuation: no markdown, code, backticks, asterisks, pound signs, pipes, slashes, underscores, brackets, braces, backslashes or other symbols. Start each block's script with its number marker on its own line, exactly as the block is numbered, such as <<1>>, and give every block. Return the scripts as the "transcription" value.`;

export function buildReadAloudScriptPrompt(blocks: ReadonlyArray<string>) {
  const numbered = blocks.map((block, index) => `<<${index + 1}>>\n${block}`).join("\n\n");
  return `${SCRIPT_INSTRUCTIONS}\n\nThe reply:\n<reply>\n${numbered}\n</reply>`;
}

/** Each block's script from the model's answer; null for a block it left out or garbled. */
export function parseReadAloudScript(answer: string, count: number) {
  const scripts: Array<string | null> = Array.from({ length: count }, () => null);
  const markers = [...answer.matchAll(MARKER)];
  markers.forEach((marker, index) => {
    const block = Number(marker[1]) - 1;
    const script = answer
      .slice(marker.index + marker[0].length, markers[index + 1]?.index ?? answer.length)
      .replace(/\s+/g, " ")
      .trim();
    if (block >= 0 && block < count && script && !UNSPOKEN.test(script)) scripts[block] = script;
  });
  return scripts;
}

export class ReadAloudScript extends Context.Service<
  ReadAloudScript,
  {
    /** Each block rewritten for listening, or null when no rewrite model is set. */
    readonly write: (
      blocks: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string | null> | null, SpeechScriptError>;
    readonly enabled: Effect.Effect<boolean>;
  }
>()("t3/speech/readAloudScript") {}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const cache = yield* SpeechCache.SpeechCache;
  const failed = (detail: string) => new SpeechScriptError({ detail });
  const modelSelection = settingsService.getSettings.pipe(
    Effect.map((settings) => settings.readAloudRewriteModelSelection),
  );
  return ReadAloudScript.of({
    enabled: modelSelection.pipe(
      Effect.map((selection) => selection !== null),
      Effect.orElseSucceed(() => false),
    ),
    write: Effect.fn("ReadAloudScript.write")(function* (blocks) {
      const selection = yield* modelSelection.pipe(
        Effect.mapError(() => failed("Couldn't read the read aloud settings.")),
      );
      if (selection === null) return null;
      if (!blocks.some((block) => block.trim())) return blocks.map(() => null);
      const prompt = buildReadAloudScriptPrompt(blocks);
      const key = ["read-aloud-script", selection, prompt];
      const cached = yield* cache.get(key);
      if (cached !== null)
        return parseReadAloudScript(new TextDecoder().decode(cached), blocks.length);
      // Providers run in a working directory; rewriting must not read a checkout.
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-read-aloud-" })
        .pipe(Effect.mapError(() => failed("Couldn't create a working directory.")));
      let best: { answer: string; scripts: Array<string | null> } | null = null;
      // The voice-cleanup operation is a plain prompt-to-text call on every provider.
      for (let attempt = 0; attempt < 2; attempt++) {
        const { transcription } = yield* textGeneration
          .generateTranscriptionPostProcessing({ cwd, prompt, modelSelection: selection })
          .pipe(Effect.mapError((cause) => failed(`The rewrite model failed: ${cause.detail}`)));
        const scripts = parseReadAloudScript(transcription, blocks.length);
        const written = scripts.filter((script) => script !== null).length;
        if (!best || written > best.scripts.filter((script) => script !== null).length)
          best = { answer: transcription, scripts };
        if (written === blocks.filter((block) => block.trim()).length) break;
      }
      if (!best || best.scripts.every((script) => script === null))
        return yield* failed("The rewrite model's answer had no usable script.");
      yield* cache.set(key, new TextEncoder().encode(best.answer));
      return best.scripts;
    }, Effect.scoped),
  });
});

export const layer = Layer.effect(ReadAloudScript, make);
