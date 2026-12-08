import { expect, it } from "vite-plus/test";

import { buildReadAloudScriptPrompt, parseReadAloudScript } from "./readAloudScript.ts";

it("numbers each block for the model and reads its script back per block", () => {
  expect(buildReadAloudScriptPrompt(["Run `vp i`.", "Done."])).toContain(
    "<<1>>\nRun `vp i`.\n\n<<2>>\nDone.",
  );
  // A block left out, or written with markup a voice would read, keeps its own words.
  expect(
    parseReadAloudScript(
      "<<1>>\nRun V P install.\n\n<<3>> Call `it` now.\n<<4>>\nAnd   then\nstop.\n<<9>> Extra.",
      4,
    ),
  ).toEqual(["Run V P install.", null, null, "And then stop."]);
});
