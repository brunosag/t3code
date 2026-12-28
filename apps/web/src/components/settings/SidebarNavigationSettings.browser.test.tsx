import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarNavigationSettings } from "./SidebarNavigationSettings";

const STORAGE_KEY = "t3code.hiddenNavigationEntries";

function withCleanHiddenEntries(): Disposable {
  localStorage.removeItem(STORAGE_KEY);
  return {
    [Symbol.dispose]() {
      localStorage.removeItem(STORAGE_KEY);
    },
  };
}

describe("SidebarNavigationSettings", () => {
  it("hides the sidebar's one optional link and resets it", async () => {
    using _cleanup = withCleanHiddenEntries();
    await using screen = await render(<SidebarNavigationSettings />);

    const usage = screen.getByRole("switch", { name: "Show Usage in navigation" });
    await expect.element(usage).toHaveAttribute("aria-checked", "true");
    await userEvent.click(usage);
    await expect.element(usage).toHaveAttribute("aria-checked", "false");

    const resetButton = screen.getByRole("button", { name: "Show all navigation entries" });
    await userEvent.click(resetButton);
    await expect.element(usage).toHaveAttribute("aria-checked", "true");
    await expect.element(resetButton).not.toBeInTheDocument();
  });
});
