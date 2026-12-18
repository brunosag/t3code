import { describe, expect, it } from "vite-plus/test";

import { PANEL_ANIMATION_DURATION_MS } from "../../panelAnimations";

const sources = import.meta.glob("./*.{ts,tsx}", {
  eager: true,
  import: "default",
  query: "?raw",
}) as Record<string, string>;
const read = (path: string) => sources[path] ?? "";

// The fork moves and floats like Tutor (FORK.md, "Tutor motion and floating glass");
// fork-check.sh guards the tokens in index.css.
describe("Tutor motion and floating glass", () => {
  it("gives every floating primitive the shared glass, shadow and motion", () => {
    for (const file of [
      "./popover.tsx",
      "./menu.tsx",
      "./select.tsx",
      "./combobox.tsx",
      "./autocomplete.tsx",
      "./preview-card.tsx",
      "./tooltip.tsx",
      "./toast.tsx",
      "./sheet.tsx",
      "./sidebar.tsx",
    ]) {
      const source = read(file);
      expect(source, file).toContain("floating-glass");
      expect(source, file).toMatch(/--float-shadow|motion-surface/);
      expect(source, file).not.toMatch(/scale-98|duration-200|ease-in-out|shadow-black\/25/);
    }
    expect(read("./dialog-styles.ts")).toContain("motion-reveal");
  });

  it("always glides panels at Tutor's surface speed", () => {
    expect(PANEL_ANIMATION_DURATION_MS).toBe(280);
  });
});
