import { describe, expect, it } from "vite-plus/test";

import {
  resolveThreadSidebarMaximumWidth,
  resolveThreadSidebarMinimumWidth,
} from "./threadSidebarWidth";

// The fork's "Sidebar in split windows" (FORK.md).
describe("thread sidebar width", () => {
  it("leaves a half-screen window room to widen the sidebar", () => {
    const minimum = resolveThreadSidebarMinimumWidth(16);
    // Half of a 1920px screen at 125% zoom: the narrowest window that still docks the sidebar.
    expect(resolveThreadSidebarMaximumWidth(768, minimum)).toBeGreaterThanOrEqual(minimum + 128);
  });
});
