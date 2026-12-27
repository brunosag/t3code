import { page, userEvent } from "vite-plus/test/browser";
import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { Sidebar, SidebarProvider, SidebarTrigger, useSidebar } from "./sidebar";

function SidebarLayoutProbe() {
  return <p>{useSidebar().isMobile ? "Narrow layout" : "Wide layout"}</p>;
}

it("restores collapsed and expanded desktop state after remounting", async () => {
  await page.viewport(1280, 800);
  const storageKey = "sidebar_persistence_test";
  localStorage.removeItem(storageKey);
  const layout = () => (
    <SidebarProvider storageKey={storageKey}>
      <SidebarTrigger />
    </SidebarProvider>
  );
  {
    await using screen = await render(layout(), { router: false /* no routes involved */ });
    const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(trigger);
    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
  }
  {
    await using screen = await render(layout(), { router: false /* no routes involved */ });
    const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
    await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(trigger);
  }
  await using screen = await render(layout(), { router: false /* no routes involved */ });
  await expect
    .element(screen.getByRole("button", { name: "Toggle Sidebar" }))
    .toHaveAttribute("aria-pressed", "true");
  localStorage.removeItem(storageKey);
});

// Fork: a collapsed sidebar peeks while the pointer rests on the window's left edge (FORK.md).
it("peeks a collapsed sidebar from the left edge until the pointer moves onto the page", async () => {
  await page.viewport(1280, 800);
  await using screen = await render(
    <SidebarProvider defaultOpen={false}>
      <Sidebar collapsible="offcanvas" side="left">
        <button type="button">Thread</button>
      </Sidebar>
      <main className="h-svh flex-1" />
      {/* Like the app's toggle, it stays above a peeking sidebar. */}
      <SidebarTrigger className="fixed top-2 left-4 z-50" />
    </SidebarProvider>,
    { router: false /* no routes involved */ },
  );
  const sidebar = () => document.querySelector<HTMLElement>('[data-slot="sidebar"]')!;
  const edge = () => document.querySelector<HTMLElement>('[data-slot="sidebar-peek-edge"]')!;
  expect(sidebar().inert).toBe(true);

  await userEvent.hover(page.elementLocator(edge()));
  await expect.element(page.elementLocator(sidebar())).toHaveAttribute("data-peeking");
  expect(sidebar().inert).toBe(false);
  // The floating card leaves a gap at the edge, so the edge keeps it out while the pointer rests there.
  expect(edge()).not.toBeNull();
  await userEvent.hover(screen.getByRole("button", { name: "Thread" }));
  await expect.element(page.elementLocator(sidebar())).toHaveAttribute("data-peeking");

  await userEvent.hover(page.elementLocator(document.querySelector("main")!), {
    position: { x: 900, y: 400 },
  });
  await expect.element(page.elementLocator(sidebar())).not.toHaveAttribute("data-peeking");
  expect(sidebar().inert).toBe(true);

  // Pinning from a peek expands it and stops the peek.
  await userEvent.hover(page.elementLocator(edge()));
  await expect.element(page.elementLocator(sidebar())).toHaveAttribute("data-peeking");
  await userEvent.click(screen.getByRole("button", { name: "Toggle Sidebar" }));
  await expect.element(page.elementLocator(sidebar())).toHaveAttribute("data-state", "expanded");
  await expect.element(page.elementLocator(sidebar())).not.toHaveAttribute("data-peeking");
  expect(edge()).toBeNull();
});

it("does not reopen the narrow sidebar after the window was widened", async () => {
  await page.viewport(504, 892);
  await using screen = await render(
    <SidebarProvider>
      <SidebarTrigger />
      <SidebarLayoutProbe />
    </SidebarProvider>,
    { router: false /* no routes involved */ },
  );
  const trigger = screen.getByRole("button", { name: "Toggle Sidebar" });
  await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
  await userEvent.click(trigger);
  await expect.element(trigger).toHaveAttribute("aria-pressed", "true");

  await page.viewport(1440, 900);
  await expect.element(screen.getByText("Wide layout")).toBeVisible();
  await page.viewport(504, 892);
  await expect.element(screen.getByText("Narrow layout")).toBeVisible();
  await expect.element(trigger).toHaveAttribute("aria-pressed", "false");
});
