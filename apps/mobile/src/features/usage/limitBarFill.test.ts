import { expect, it } from "vite-plus/test";

import { limitBarFill, paceBarColors } from "./limitBarFill";

it("gives a colorless fill the shared bar lightness", () => {
  // Dark checked against culori's oklch conversion of web's `limitBarFill` formula.
  expect(limitBarFill("#3c3c43", "light")).toBe("#a3a3ac");
  expect(limitBarFill("#000000", "dark")).toBe("#bebebe");
});

it("dims warm colors more than cool ones and keeps their hue", () => {
  expect(limitBarFill("#d97757", "light")).toBe("#e1704b");
  expect(limitBarFill("#3186f0", "light")).toBe("#399fff");
  expect(limitBarFill("#F9AB00", "dark")).toBe("#e99c00");
});

it("passes colors it can't parse through", () => {
  expect(limitBarFill("rgb(1, 2, 3)", "dark")).toBe("rgb(1, 2, 3)");
});

it("darkens the fill and brightens what's to spare, lifting dim fills instead", () => {
  const lightness = (hex: string) => Number.parseInt(hex.slice(1, 3), 16);
  const claude = paceBarColors("#d97757", "dark");
  expect(claude.fill).toBe(limitBarFill("#d97757", "dark"));
  expect(lightness(claude.base)).toBeLessThan(lightness(claude.fill));
  expect(lightness(claude.spare)).toBeGreaterThan(lightness(claude.fill));
  const codex = paceBarColors("#e6e6e6", "dark", true);
  expect(lightness(codex.base)).toBeGreaterThan(lightness(codex.fill));
});
