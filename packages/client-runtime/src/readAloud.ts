import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { unified } from "unified";
import { remarkCodexDirectives } from "@t3tools/shared/codexMarkdownDirectives";
import {
  GEMINI_STUDIO_VOICES,
  isGeminiVoice,
  PHONON_VOICES,
  type GeminiLibraryVoice,
  type GeminiStudioVoice,
  type PhononVoice,
  type ReadAloudVoice,
} from "@t3tools/contracts";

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

/** Gemini's studio voices and how Gemini describes them; they speak American English. */
const GEMINI_STUDIO_VOICE_INFO: Record<GeminiStudioVoice, readonly [Gender, string]> = {
  "gemini-zephyr": ["Female", "Bright"],
  "gemini-puck": ["Male", "Upbeat"],
  "gemini-charon": ["Male", "Informative"],
  "gemini-kore": ["Female", "Firm"],
  "gemini-fenrir": ["Male", "Excitable"],
  "gemini-leda": ["Female", "Youthful"],
  "gemini-orus": ["Male", "Firm"],
  "gemini-aoede": ["Female", "Breezy"],
  "gemini-callirrhoe": ["Female", "Easy-going"],
  "gemini-autonoe": ["Female", "Bright"],
  "gemini-enceladus": ["Male", "Breathy"],
  "gemini-iapetus": ["Male", "Clear"],
  "gemini-umbriel": ["Male", "Easy-going"],
  "gemini-algieba": ["Male", "Smooth"],
  "gemini-despina": ["Female", "Smooth"],
  "gemini-erinome": ["Female", "Clear"],
  "gemini-algenib": ["Male", "Gravelly"],
  "gemini-rasalgethi": ["Male", "Informative"],
  "gemini-laomedeia": ["Female", "Upbeat"],
  "gemini-achernar": ["Female", "Soft"],
  "gemini-alnilam": ["Male", "Firm"],
  "gemini-schedar": ["Male", "Even"],
  "gemini-gacrux": ["Female", "Mature"],
  "gemini-pulcherrima": ["Female", "Forward"],
  "gemini-achird": ["Male", "Friendly"],
  "gemini-zubenelgenubi": ["Male", "Casual"],
  "gemini-vindemiatrix": ["Female", "Gentle"],
  "gemini-sadachbia": ["Male", "Lively"],
  "gemini-sadaltager": ["Male", "Knowledgeable"],
  "gemini-sulafat": ["Female", "Warm"],
};

export interface ReadAloudVoiceOption {
  readonly voice: ReadAloudVoice;
  readonly name: string;
  readonly engine: "local" | "gemini";
  /** "American", "British", …; null for the local model's own voice, which is undescribed. */
  readonly country: string | null;
  /** Gemini's regional accent within the country, such as "Glasgow". */
  readonly accent: string | null;
  readonly gender: Gender | null;
  /** How Gemini describes the voice, such as "Bright". */
  readonly style: string | null;
  /** A Gemini voice the host key's project designed or replicated. */
  readonly own: boolean;
}

export interface ReadAloudVoiceSection {
  /** Null when the group is not split by accent. */
  readonly label: string | null;
  readonly voices: ReadonlyArray<ReadAloudVoiceOption>;
}

export interface ReadAloudVoiceGroup {
  readonly id: string;
  readonly label: string;
  readonly sections: ReadonlyArray<ReadAloudVoiceSection>;
}

const COUNTRIES: Record<string, string> = {
  US: "American",
  GB: "British",
  AU: "Australian",
  CA: "Canadian",
  IE: "Irish",
  IN: "Indian",
  NZ: "New Zealand",
  ZA: "South African",
  PH: "Filipino",
  KE: "Kenyan",
  NG: "Nigerian",
  SG: "Singaporean",
};
const countryOf = (languageCode: string | null) => {
  const region = languageCode?.split("-")[1]?.toUpperCase();
  return region === undefined ? null : (COUNTRIES[region] ?? region);
};
// Gemini names accents like "Glasgow English"; within an English voice list the word adds nothing.
const accentOf = (accent: string | null) => accent?.replace(/\s+English$/i, "").trim() || null;

const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const genderOf = (value: string | null): Gender | null =>
  value === "female" ? "Female" : value === "male" ? "Male" : null;
// Library descriptions open with who speaks ("48-year-old Lawyer from Glasgow"); a menu row
// keeps that phrase without the place, which the voice's accent section already names.
const shortStyle = (value: string | null) => {
  const phrase = value
    ?.split(/[.;,\n]/)[0]
    ?.replace(/\s+from\s.*$/i, "")
    .trim();
  return phrase && phrase.length <= 40 ? capitalize(phrase) : null;
};

const studioOption = (voice: GeminiStudioVoice): ReadAloudVoiceOption => {
  const [gender, style] = GEMINI_STUDIO_VOICE_INFO[voice];
  return {
    voice,
    name: capitalize(voice.slice("gemini-".length)),
    engine: "gemini",
    country: "American",
    accent: "General American",
    gender,
    style,
    own: false,
  };
};

const LOCAL_VOICES: ReadonlyArray<ReadAloudVoiceOption> = PHONON_VOICES.map((voice) => {
  const base = { voice, engine: "local", accent: null, style: null, own: false } as const;
  if (voice === "default") return { ...base, name: "Default", country: null, gender: null };
  const { name, accent, gender } = PHONON_VOICE_INFO[voice];
  return { ...base, name, country: accent, gender };
});

/**
 * Every voice to offer: the local ones, Gemini's studio voices, and the host's Gemini voice
 * library, whose details win over the studio ones it also lists.
 */
export function readAloudVoiceOptions(
  library: ReadonlyArray<GeminiLibraryVoice> = [],
): ReadonlyArray<ReadAloudVoiceOption> {
  const gemini = new Map<string, ReadAloudVoiceOption>(
    GEMINI_STUDIO_VOICES.map((voice) => [voice, studioOption(voice)]),
  );
  for (const listed of library) {
    const studio = gemini.get(listed.voice);
    gemini.set(listed.voice, {
      voice: listed.voice,
      name: listed.name,
      engine: "gemini",
      country: countryOf(listed.languageCode) ?? studio?.country ?? null,
      accent: accentOf(listed.accent) ?? studio?.accent ?? null,
      gender: genderOf(listed.gender) ?? studio?.gender ?? null,
      style: studio?.style ?? shortStyle(listed.description),
      own: listed.custom,
    });
  }
  return [...LOCAL_VOICES, ...gemini.values()];
}

/** The voice's details, or its id's own name for a library voice the host has not listed. */
export function readAloudVoiceOption(
  voice: ReadAloudVoice,
  options: ReadonlyArray<ReadAloudVoiceOption> = readAloudVoiceOptions(),
): ReadAloudVoiceOption {
  return (
    options.find((option) => option.voice === voice) ?? {
      voice,
      name: isGeminiVoice(voice) ? voice.slice("gemini-".length) : voice,
      engine: isGeminiVoice(voice) ? "gemini" : "local",
      country: null,
      accent: null,
      gender: null,
      style: null,
      own: false,
    }
  );
}

/** What sets a voice apart within its section: "Female · Bright". */
export function readAloudVoiceDetail(option: ReadAloudVoiceOption): string | null {
  return [option.gender, option.style].filter(Boolean).join(" · ") || null;
}

/** A selected voice in one line: "Hugh · British", "Kore · Gemini", "Tutor 3 · Gemini Glasgow". */
export function readAloudVoiceLabel(option: ReadAloudVoiceOption): string {
  if (option.engine === "local") {
    return option.country === null ? option.name : `${option.name} · ${option.country}`;
  }
  const where =
    option.accent === "General American" ? null : (option.accent ?? option.country ?? null);
  return `${option.name} · Gemini${where ? ` ${where}` : ""}`;
}

export function readAloudVoicePreviewText(option: ReadAloudVoiceOption): string {
  const greeting = option.voice === "default" ? "" : `Hi, I'm ${option.name}. `;
  return `${greeting}This is how responses will sound when read aloud.`;
}

const COUNTRY_ORDER = ["American", "British"];
const countryRank = (country: string) => {
  const index = COUNTRY_ORDER.indexOf(country);
  return index === -1 ? COUNTRY_ORDER.length : index;
};
const genderRank = (gender: Gender | null) => (gender === "Female" ? 0 : gender === "Male" ? 1 : 2);
const byName = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

/**
 * The model's own voice, local voices by country, then Gemini's by country with the project's
 * own voices last. Gemini countries split by regional accent, studio voices first; female
 * voices come before male ones, each by name.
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
          : [`local-${country}`, country, 1 + countryRank(country)]
        : option.own
          ? ["gemini-own", "Gemini · Your voices", 1000]
          : country === null
            ? ["gemini-other", "Gemini · Other", 999]
            : [`gemini-${country}`, `Gemini · ${country}`, 100 + countryRank(country)];
    const group = groups.get(id) ?? { label, rank, voices: [] };
    group.voices.push(option);
    groups.set(id, group);
  }
  return [...groups.entries()]
    .sort(([, a], [, b]) => a.rank - b.rank || byName(a.label, b.label))
    .map(([id, group]) => {
      const sections = new Map<string | null, ReadAloudVoiceOption[]>();
      for (const option of group.voices) {
        const key = option.engine === "gemini" ? option.accent : null;
        sections.set(key, [...(sections.get(key) ?? []), option]);
      }
      return {
        id,
        label: group.label,
        sections: [...sections.entries()]
          .sort(
            ([a], [b]) =>
              Number(b === "General American") - Number(a === "General American") ||
              byName(a ?? "~", b ?? "~"),
          )
          .map(([accent, voices]) => ({
            label: sections.size > 1 ? (accent ?? "Other") : null,
            voices: voices.sort(
              (a, b) =>
                genderRank(a.gender) - genderRank(b.gender) ||
                (a.engine === "local" ? 0 : byName(a.name, b.name)),
            ),
          })),
      };
    });
}
