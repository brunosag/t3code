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
  const options = readAloudVoiceOptions([
    { id: "iapetus", name: "Iapetus", accent: "american", gender: "male", detail: "30s, warm" },
    { id: "erinome", name: "Erinome", accent: "american", gender: "female", detail: "precise" },
    { id: "en-gb-tutor-4", name: "Eleanor", accent: "british", gender: "female", detail: "" },
  ]);

  it("groups local voices by country, then the shared voices in the order every app lists them", () => {
    expect(
      readAloudVoiceGroups(options).map((group) => [
        group.label,
        group.voices.length,
        group.voices[0]?.name,
      ]),
    ).toEqual([
      ["Default", 1, "Default"],
      ["American, local", 12, "Zoey"],
      ["British, local", 13, "Maeve"],
      ["American, Gemini", 2, "Iapetus"],
      ["British, Gemini", 1, "Eleanor"],
    ]);
    expect(options.map(readAloudVoiceDetail).slice(-3)).toEqual(["30s, warm", "precise", null]);
  });

  it("labels a Gemini choice as the shared voice, even one the host has not listed", () => {
    expect(readAloudVoiceLabel(readAloudVoiceOption("gemini-kore", options, "iapetus"))).toBe(
      "Iapetus, Gemini",
    );
    expect(readAloudVoiceLabel(readAloudVoiceOption("gemini-kore", options))).toBe("Kore, Gemini");
    expect(readAloudVoiceLabel(readAloudVoiceOption("hugh"))).toBe("Hugh, local");
  });
});
