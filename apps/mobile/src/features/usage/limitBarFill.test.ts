import { expect, it } from "vite-plus/test";

import { limitBarFill } from "./limitBarFill";

it("gives a colorless fill the shared bar lightness", () => {
  // Checked against culori's oklch conversion of web's `limitBarFill` formula.
  expect(limitBarFill("#3c3c43", "light")).toBe("#909098");
  expect(limitBarFill("#000000", "dark")).toBe("#bebebe");
});

it("dims warm colors more than cool ones and keeps their hue", () => {
  expect(limitBarFill("#d97757", "light")).toBe("#b95a3b");
  expect(limitBarFill("#3186f0", "light")).toBe("#378bf6");
  expect(limitBarFill("#F9AB00", "dark")).toBe("#e99c00");
});

it("passes colors it can't parse through", () => {
  expect(limitBarFill("rgb(1, 2, 3)", "dark")).toBe("rgb(1, 2, 3)");
});
