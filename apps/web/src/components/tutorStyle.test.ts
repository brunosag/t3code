import { describe, expect, it } from "vite-plus/test";

import { shouldShowComposerContextStrip } from "./BranchToolbar.logic";
import { getComposerModelName } from "./chat/providerIconUtils";

// The fork's Tutor-style main screen (FORK.md, "Tutor style").
describe("Tutor style", () => {
  it("names the composer's model without its version", () => {
    const name = (shortName: string) =>
      getComposerModelName({ slug: "m", name: "M", shortName }, null);
    expect(name("Opus 5.5")).toBe("Opus");
    expect(name("6 Astra")).toBe("Astra");
    expect(name("4 Neon v2")).toBe("Neon");
    expect(name("GPT-5.2-Codex")).toBe("GPT-5.2-Codex");
    // A name that is only a version keeps it.
    expect(name("4.5")).toBe("4.5");
  });

  it("keeps the strip under the composer away unless Settings asks for it", () => {
    const thread = {
      hasActiveProject: true,
      workspaceModesOffered: true,
      showEnvironmentIndicator: true,
    };
    expect(shouldShowComposerContextStrip({ ...thread, persistInActiveThreads: false })).toBe(
      false,
    );
    expect(shouldShowComposerContextStrip({ ...thread, persistInActiveThreads: true })).toBe(true);
  });
});
