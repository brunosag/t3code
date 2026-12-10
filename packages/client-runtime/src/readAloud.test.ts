import { describe, expect, it } from "vite-plus/test";

import {
  readAloudVoiceDetail,
  readAloudVoiceGroups,
  readAloudVoiceLabel,
  readAloudVoiceOption,
  readAloudVoiceOptions,
  speechTextFromMarkdown,
} from "./readAloud.ts";

describe("speechTextFromMarkdown", () => {
  it("reads prose, headings, lists, and link labels without speaking Markdown or code", () => {
    expect(
      speechTextFromMarkdown(`
# Result

The **repair** works. See [the guide](https://example.com/guide).

- First step
- Second step

\`\`\`sh
rm -rf /tmp/example
\`\`\`

    console.log("also code")

Done.
`),
    ).toBe("Result.\n\nThe repair works. See the guide.\n\nFirst step.\n\nSecond step.\n\nDone.");
  });

  it("omits technical content, hidden metadata, and bare URLs while preserving surrounding prose", () => {
    expect(
      speechTextFromMarkdown(`
Read this, \`npm install\`, and ~~obsolete advice~~. ![diagram](image.png)

The formula is $x^2 + y^2$.

$$
\\int_0^1 x dx
$$

See https://example.com/long/path and [the docs](https://example.com/docs).[^1]

[^1]: Reference metadata

<details>
<summary>Raw tool output</summary>

Hidden logs

</details>

<oai-mem-citation>
MEMORY.md:1-4|note=[private metadata]
</oai-mem-citation>

:codex-file-citation{path="src/main.ts" line_start=1 line_end=4}

::artifact-template{displayName="Template" skillDirectory="/tmp/skill"}

Finished.
`),
    ).toBe("Read this, npm install, and.\n\nThe formula is.\n\nSee and the docs.\n\nFinished.");
  });

  it("reads each table row as header and value pairs", () => {
    expect(
      speechTextFromMarkdown(`
| File | Status | Notes |
| --- | --- | --- |
| \`main.ts\` | **Done.** | |
| ![chart](chart.png) | Pending | Needs review |

|  | Before |
| --- | --- |
| Speed | 2 s |
`),
    ).toBe(
      "File: main dot ts; Status: Done.\n\nStatus: Pending; Notes: Needs review.\n\nSpeed; Before: 2 s.",
    );
  });

  it("reads inline code and file names as words", () => {
    expect(
      speechTextFromMarkdown(
        "Edit `apps/web/src/readAloud.ts:12` and [SpeechSynthesis.ts:40](/repo/SpeechSynthesis.ts#L40), then set `.env` from `HTTPServer` at `https://example.com/x`.",
      ),
    ).toBe(
      "Edit read Aloud dot ts and Speech Synthesis dot ts, then set dot env from HTTP Server at.",
    );
  });
});

describe("read aloud voices", () => {
  const voice = (
    id: `gemini-${string}`,
    name: string,
    accent: string | null,
    languageCode: string | null,
    gender: string | null,
    description: string | null = null,
    custom = false,
  ) => ({ voice: id, name, accent, languageCode, gender, description, custom });
  const options = readAloudVoiceOptions([
    voice("gemini-kore", "Kore", "General American", "en-US", "female"),
    voice(
      "gemini-gb-1",
      "Tutor 10",
      "Glasgow English",
      "en-GB",
      "male",
      "50-year-old Lawyer from Glasgow. Calm and measured.",
    ),
    voice("gemini-gb-2", "Tutor 2", "Glasgow English", "en-GB", "male"),
    voice("gemini-gb-3", "Podcaster 1", "Bristol English", "en-GB", "female"),
    voice("gemini-gb-4", "Concierge 4", "Glasgow English", "en-GB", "female"),
    voice("gemini-au-1", "Tutor 1", "Sydney English", "en-AU", "female"),
    voice("gemini-voice_abc", "Mine", null, "pt-BR", null, null, true),
  ]);

  it("groups by engine and country, then by regional accent", () => {
    const groups = readAloudVoiceGroups(options);
    expect(
      groups.map((group) => [
        group.label,
        group.sections.map((section) => [section.label, section.voices.length]),
      ]),
    ).toEqual([
      ["Default", [[null, 1]]],
      ["American", [[null, 12]]],
      ["British", [[null, 13]]],
      ["Gemini · American", [[null, 30]]],
      [
        "Gemini · British",
        [
          ["Bristol", 1],
          ["Glasgow", 3],
        ],
      ],
      ["Gemini · Australian", [[null, 1]]],
      ["Gemini · Your voices", [[null, 1]]],
    ]);
    expect(
      groups[4]!.sections[1]!.voices.map((option) => [option.name, readAloudVoiceDetail(option)]),
    ).toEqual([
      ["Concierge 4", "Female"],
      ["Tutor 2", "Male"],
      ["Tutor 10", "Male · 50-year-old Lawyer"],
    ]);
    const studio = groups[3]!.sections[0]!.voices;
    expect(studio.findIndex((option) => option.gender === "Male")).toBe(
      studio.filter((option) => option.gender === "Female").length,
    );
  });

  it("labels the selected voice, even one the host has not listed", () => {
    expect(readAloudVoiceLabel(readAloudVoiceOption("gemini-zubenelgenubi"))).toBe(
      "Zubenelgenubi · Gemini",
    );
    expect(readAloudVoiceLabel(readAloudVoiceOption("gemini-gb-1", options))).toBe(
      "Tutor 10 · Gemini Glasgow",
    );
    expect(readAloudVoiceLabel(readAloudVoiceOption("gemini-en-GB-Gone"))).toBe(
      "en-GB-Gone · Gemini",
    );
    expect(readAloudVoiceLabel(readAloudVoiceOption("hugh"))).toBe("Hugh · British");
  });
});
