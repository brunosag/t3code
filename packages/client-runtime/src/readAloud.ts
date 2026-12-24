import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { unified } from "unified";
import { remarkCodexDirectives } from "@t3tools/shared/codexMarkdownDirectives";
import {
  isGeminiVoice,
  PHONON_VOICES,
  type PhononVoice,
  type ReadAloudModel,
  type ReadAloudVoice,
} from "@t3tools/contracts/settings";
import type { SharedVoice } from "@t3tools/contracts/speechSynthesis";

interface SpeechNode {
  readonly type: string;
  readonly value?: string;
  readonly url?: string;
  readonly data?:
    | {
        readonly codexArtifactTemplate?: unknown;
        readonly codexFileCitationMarkdown?: string;
      }
    | undefined;
  readonly children?: readonly SpeechNode[];
}

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkCodexDirectives);

/**
 * Turns an inline code span or file name into words: paths become their last segment,
 * line suffixes and URLs are dropped, identifiers split at case changes, and dots
 * before a name are read as "dot". `src/lib/readAloud.ts:12` reads "read Aloud dot ts".
 */
function speakableCode(code: string): string {
  return code
    .split(/\s+/)
    .map((token) =>
      /^[a-z][a-z\d+.-]*:\/\//i.test(token)
        ? ""
        : token
            .replace(/(?<=[./][^/]*)(?::\d+(?:[-:]\d+)*|#L\d+(?:-L?\d+)?)$/, "")
            .replace(/\/+$/, "")
            .replace(/^.*\//, ""),
    )
    .join(" ")
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/\.(?=[\p{L}\p{N}])/gu, " dot ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ");
}

function inlineText(node: SpeechNode): string {
  if (node.data?.codexFileCitationMarkdown) return " ";
  const children = node.children ?? [];
  if (node.type === "link" && children.every((child) => child.value === node.url)) {
    return " ";
  }
  switch (node.type) {
    case "text":
      return node.value ?? "";
    case "inlineCode":
      return ` ${speakableCode(node.value ?? "")} `;
    case "break":
      return " ";
    case "link":
    case "linkReference": {
      const label = children.map(inlineText).join("");
      // A one-word label such as `readAloud.ts:12` is usually a file name.
      return /^\S+$/.test(label.trim()) ? ` ${speakableCode(label.trim())} ` : label;
    }
    case "emphasis":
    case "strong":
      return children.map(inlineText).join("");
    default:
      return " ";
  }
}

function inlineContent(nodes: readonly SpeechNode[]): string {
  return nodes
    .map(inlineText)
    .join("")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.!?;:])/g, "$1")
    .replace(/([,;:])\1+/g, "$1")
    .trim();
}

const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text);

/**
 * Reads each body row as one sentence of "Header: value" pairs, so a row of
 * | File | Status | reads "File: main dot ts; Status: done."
 */
function tableRowSentences(table: SpeechNode): string[] {
  const [headerRow, ...bodyRows] = (table.children ?? []).map((row) =>
    (row.children ?? []).map((cell) => inlineContent(cell.children ?? []).replace(/[.,;:]+$/, "")),
  );
  return bodyRows.map((cells) =>
    cells
      .flatMap((cell, index) => {
        if (!hasWords(cell)) return [];
        const header = headerRow?.[index] ?? "";
        return [hasWords(header) ? `${header}: ${cell}` : cell];
      })
      .join("; "),
  );
}

/** The reply without what is never read aloud: artifact templates, collapsed details, citations. */
function speechMarkdown(markdown: string): string {
  return markdown
    .replace(/^::artifact-template\b.*$/gm, "")
    .replace(/<(details|script|style|oai-mem-citation)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .trim();
}

/** What to send to read `markdown` aloud: rule-based text, and the reply for a rewriting host. */
export function speechInputFromMarkdown(markdown: string): {
  readonly text: string;
  readonly markdown: string;
} {
  return { text: speechTextFromMarkdown(markdown), markdown: speechMarkdown(markdown) };
}

/** Extracts assistant prose only; callers must never pass work-log or tool output. */
export function speechTextFromMarkdown(markdown: string): string {
  const blocks: string[] = [];
  function pushSentence(text: string): void {
    if (hasWords(text)) blocks.push(/[.!?:;]$/.test(text) ? text : `${text}.`);
  }
  function visit(node: SpeechNode): void {
    switch (node.type) {
      case "paragraph":
      case "heading":
        pushSentence(inlineContent(node.children ?? []));
        break;
      case "table":
        for (const sentence of tableRowSentences(node)) pushSentence(sentence);
        break;
      case "root":
      case "blockquote":
      case "list":
      case "listItem":
        for (const child of node.children ?? []) visit(child);
        break;
    }
  }
  const source = speechMarkdown(markdown).replace(/\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g, " ");
  visit(parser.runSync(parser.parse(source)));
  return blocks.join("\n\n");
}

type Gender = "Female" | "Male";

/** Local voices from the gradium/phonon-voices catalog; the checkpoint's own voice is undescribed. */
const PHONON_VOICE_INFO: Record<
  Exclude<PhononVoice, "default">,
  { readonly name: string; readonly accent: "American" | "British"; readonly gender: Gender }
> = {
  zoey: { name: "Zoey", accent: "American", gender: "Female" },
  juniper: { name: "Juniper", accent: "American", gender: "Female" },
  everly: { name: "Everly", accent: "American", gender: "Female" },
  harper: { name: "Harper", accent: "American", gender: "Female" },
  hadley: { name: "Hadley", accent: "American", gender: "Female" },
  delia: { name: "Delia", accent: "American", gender: "Female" },
  easton: { name: "Easton", accent: "American", gender: "Male" },
  micah: { name: "Micah", accent: "American", gender: "Male" },
  trevor: { name: "Trevor", accent: "American", gender: "Male" },
  russell: { name: "Russell", accent: "American", gender: "Male" },
  preston: { name: "Preston", accent: "American", gender: "Male" },
  miles: { name: "Miles", accent: "American", gender: "Male" },
  maeve: { name: "Maeve", accent: "British", gender: "Female" },
  freya: { name: "Freya", accent: "British", gender: "Female" },
  pippa: { name: "Pippa", accent: "British", gender: "Female" },
  "elodie-rose": { name: "Elodie-Rose", accent: "British", gender: "Female" },
  imogen: { name: "Imogen", accent: "British", gender: "Female" },
  lottie: { name: "Lottie", accent: "British", gender: "Female" },
  bryony: { name: "Bryony", accent: "British", gender: "Female" },
  alfie: { name: "Alfie", accent: "British", gender: "Male" },
  hugh: { name: "Hugh", accent: "British", gender: "Male" },
  edwin: { name: "Edwin", accent: "British", gender: "Male" },
  spencer: { name: "Spencer", accent: "British", gender: "Male" },
  toby: { name: "Toby", accent: "British", gender: "Male" },
  teddy: { name: "Teddy", accent: "British", gender: "Male" },
};

export interface ReadAloudVoiceOption {
  /** A local voice, or `gemini-` and a shared voice's id. */
  readonly voice: ReadAloudVoice;
  readonly name: string;
  readonly engine: "local" | "gemini";
  /** "American" or "British"; null for the local model's own voice, which is undescribed. */
  readonly country: string | null;
  readonly gender: Gender | null;
  /** How a shared voice sounds, such as "30s, clear and warm". */
  readonly style: string | null;
}

export interface ReadAloudVoiceGroup {
  readonly id: string;
  readonly label: string;
  readonly voices: ReadonlyArray<ReadAloudVoiceOption>;
}

const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const genderOf = (value: string | null): Gender | null =>
  value === "female" ? "Female" : value === "male" ? "Male" : null;

const LOCAL_VOICES: ReadonlyArray<ReadAloudVoiceOption> = PHONON_VOICES.map((voice) => {
  const base = { voice, engine: "local", style: null } as const;
  if (voice === "default") return { ...base, name: "Default", country: null, gender: null };
  const { name, accent, gender } = PHONON_VOICE_INFO[voice];
  return { ...base, name, country: accent, gender };
});

/** The local voices, then the voices every one of the user's apps offers, in the service's order. */
export function readAloudVoiceOptions(
  shared: ReadonlyArray<SharedVoice> = [],
): ReadonlyArray<ReadAloudVoiceOption> {
  return [
    ...LOCAL_VOICES,
    ...shared.map((voice) => ({
      voice: `gemini-${voice.id}` as const,
      name: voice.name,
      engine: "gemini" as const,
      country: capitalize(voice.accent),
      gender: genderOf(voice.gender),
      style: voice.detail || null,
    })),
  ];
}

/**
 * The voice a saved choice reads in. Any Gemini choice reads in the shared voice, `sharedVoice`
 * once the host has said which it is.
 */
export function readAloudVoiceOption(
  voice: ReadAloudVoice,
  options: ReadonlyArray<ReadAloudVoiceOption> = readAloudVoiceOptions(),
  sharedVoice?: string | null,
): ReadAloudVoiceOption {
  const chosen: ReadAloudVoice =
    isGeminiVoice(voice) && sharedVoice ? `gemini-${sharedVoice}` : voice;
  return (
    options.find((option) => option.voice === chosen) ?? {
      voice: chosen,
      name: isGeminiVoice(chosen) ? capitalize(chosen.slice("gemini-".length)) : chosen,
      engine: isGeminiVoice(chosen) ? "gemini" : "local",
      country: null,
      gender: null,
      style: null,
    }
  );
}

/** What sets a voice apart within its group: how a shared voice sounds, or a local one's gender. */
export function readAloudVoiceDetail(option: ReadAloudVoiceOption): string | null {
  return option.engine === "gemini" ? option.style : option.gender;
}

/** A selected voice in a few words: "Iapetus, Gemini", "Hugh, local". */
export function readAloudVoiceLabel(option: ReadAloudVoiceOption): string {
  return `${option.name}, ${option.engine === "gemini" ? "Gemini" : "local"}`;
}

export function readAloudVoicePreviewText(option: ReadAloudVoiceOption): string {
  const greeting = option.voice === "default" ? "" : `Hi, I'm ${option.name}. `;
  return `${greeting}This is how responses will sound when read aloud.`;
}

export const READ_ALOUD_MODEL_OPTIONS: ReadonlyArray<{
  readonly model: ReadAloudModel;
  readonly name: string;
}> = [
  { model: "lite", name: "Gemini Flash-Lite" },
  { model: "flash", name: "Gemini Flash" },
];

export function readAloudModelLabel(model: ReadAloudModel): string {
  return READ_ALOUD_MODEL_OPTIONS.find((option) => option.model === model)?.name ?? model;
}

const COUNTRY_ORDER = ["American", "British"];
const countryRank = (country: string) => {
  const index = COUNTRY_ORDER.indexOf(country);
  return index === -1 ? COUNTRY_ORDER.length : index;
};
const genderRank = (gender: Gender | null) => (gender === "Female" ? 0 : gender === "Male" ? 1 : 2);

/**
 * The local model's own voice, local voices by country (female first), then the shared Gemini
 * voices by country, each in the order every app lists them.
 */
export function readAloudVoiceGroups(
  options: ReadonlyArray<ReadAloudVoiceOption>,
): ReadonlyArray<ReadAloudVoiceGroup> {
  const groups = new Map<string, { label: string; rank: number; voices: ReadAloudVoiceOption[] }>();
  for (const option of options) {
    const country = option.country;
    const [id, label, rank] =
      option.engine === "local"
        ? country === null
          ? ["local", "Default", 0]
          : [`local-${country}`, `${country}, local`, 1 + countryRank(country)]
        : [`gemini-${country}`, `${country ?? "Other"}, Gemini`, 100 + countryRank(country ?? "")];
    const group = groups.get(id) ?? { label, rank, voices: [] };
    group.voices.push(option);
    groups.set(id, group);
  }
  return [...groups.entries()]
    .sort(([, a], [, b]) => a.rank - b.rank)
    .map(([id, group]) => ({
      id,
      label: group.label,
      voices: id.startsWith("local")
        ? [...group.voices].sort((a, b) => genderRank(a.gender) - genderRank(b.gender))
        : group.voices,
    }));
}
