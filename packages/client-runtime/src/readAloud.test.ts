import { describe, expect, it } from "vite-plus/test";

import {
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
  const options = readAloudVoiceOptions([
    {
      voice: "gemini-kore",
      name: "Kore",
      accent: "American",
      gender: "female",
      description: null,
      custom: false,
    },
    {
      voice: "gemini-en-GB-Oliver",
      name: "Oliver",
      accent: "British",
      gender: "male",
      description: "Calm narrator. Warm and measured.",
      custom: false,
    },
    {
      voice: "gemini-en-GB-Ada",
      name: "Ada",
      accent: "British",
      gender: "female",
      description: "A bright, quick voice with a long description that runs on and on",
      custom: false,
    },
    {
      voice: "gemini-en-AU-Mia",
      name: "Mia",
      accent: "Australian",
      gender: "female",
      description: null,
      custom: false,
    },
    {
      voice: "gemini-voice_abc",
      name: "Mine",
      accent: null,
      gender: null,
      description: null,
      custom: true,
    },
  ]);

  it("groups by engine and accent, women before men", () => {
    const groups = readAloudVoiceGroups(options);
    expect(groups.map((group) => [group.label, group.voices.length])).toEqual([
      ["Default", 1],
      ["American", 12],
      ["British", 13],
      ["Gemini · American", 30],
      ["Gemini · British", 2],
      ["Gemini · Australian", 1],
      ["Gemini · Your voices", 1],
    ]);
    expect(groups[4]!.voices.map((option) => [option.name, option.style])).toEqual([
      ["Ada", "A bright"],
      ["Oliver", "Calm narrator"],
    ]);
    const studio = groups[3]!.voices;
    expect(studio.findIndex((option) => option.gender === "Male")).toBe(
      studio.filter((option) => option.gender === "Female").length,
    );
  });

  it("labels a voice the host has not listed by its id", () => {
    expect(readAloudVoiceLabel(readAloudVoiceOption("gemini-zubenelgenubi"))).toBe(
      "Zubenelgenubi · Gemini",
    );
    expect(readAloudVoiceLabel(readAloudVoiceOption("gemini-en-GB-Oliver", options))).toBe(
      "Oliver · Gemini British",
    );
    expect(readAloudVoiceLabel(readAloudVoiceOption("gemini-en-GB-Gone"))).toBe(
      "en-GB-Gone · Gemini",
    );
    expect(readAloudVoiceLabel(readAloudVoiceOption("hugh"))).toBe("Hugh · British");
  });
});
