import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceAccount } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const state = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      setUsageLimitSourceAccountDisabled: {
        ...actual.serverEnvironment.setUsageLimitSourceAccountDisabled,
        permissionAtom: () => allowed,
      },
    },
  };
});
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.run) as never,
}));

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText(/^T3 Code cannot show limits for ChatGPT connections\./))
      .toBeVisible();
  });
});

function hubLogin(
  id: string,
  options: { readonly name: string; readonly disabled?: boolean },
): UsageLimitSourceAccount {
  return {
    id,
    driver: ProviderDriverKind.make("claudeAgent"),
    name: options.name,
    plan: "Claude Max 5x",
    capacity: 5,
    priority: 0,
    ...(options.disabled ? { disabled: true } : {}),
    usageLimits: options.disabled
      ? { checkedAt, windows: [], unavailable: { reason: "unsupported" } }
      : {
          checkedAt,
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 40,
              resetsAt: "2026-10-25T18:00:00.000Z",
              windowDurationMins: 300,
            },
          ],
        },
  };
}

function hubPresentations(accounts: readonly UsageLimitSourceAccount[]) {
  return new Map([
    [
      EnvironmentId.make("desk"),
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [],
          usageLimitSources: [
            {
              id: UsageLimitSourceId.make("hub"),
              kind: "cliproxy" as const,
              label: "Hub",
              checkedAt,
              accounts,
            },
          ],
        },
      },
    ],
  ]);
}

describe("UsageLimitsPooled hub accounts", () => {
  it("keeps a provider whose hub logins are all off so one can be turned back on", async () => {
    state.run.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
    const presentations = hubPresentations([
      hubLogin("team.json", { name: "Team", disabled: true }),
    ]);
    await using screen = await render(
      <UsageLimitsPooled
        presentations={presentations}
        now={Date.parse(checkedAt)}
        onProviderOrderChange={() => {}}
        onHideProvider={() => {}}
        onHiddenLimitsChange={() => {}}
        onHiddenAccountRowsChange={() => {}}
      />,
    );

    await expect.element(screen.getByText("Every hub account is off.")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Claude limit actions" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Hub accounts" }));
    const team = page.getByRole("menuitemcheckbox", { name: "Team" });
    await expect.element(team).not.toBeChecked();
    await userEvent.click(team);
    expect(state.run).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("desk"),
      input: { sourceId: UsageLimitSourceId.make("hub"), accountId: "team.json", disabled: false },
    });
    await expect.element(team).toBeChecked();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("30m", { exact: true }).first()).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText("30m", { exact: true }).first()).not.toBeInTheDocument();
  });
});

describe("UsageLimitsPooled overview", () => {
  const now = Date.parse(checkedAt);
  const at = (ms: number) => new Date(now + ms).toISOString();
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;

  function claude(sessionUsed: number): ServerProvider {
    return {
      ...managedChatGpt("claude_team", "Team"),
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: sessionUsed,
            resetsAt: at(4 * HOUR),
            windowDurationMins: 300,
          },
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 86,
            resetsAt: at(100 * 60_000),
            windowDurationMins: 10_080,
          },
          {
            id: "seven_day_fable",
            kind: "weekly",
            label: "Weekly · Fable",
            usedPercent: 97,
            resetsAt: at(100 * 60_000),
            windowDurationMins: 10_080,
          },
        ],
        resetCredits: {
          availableCount: 2,
          options: [
            {
              creditId: "full",
              label: "Full reset",
              description: "Clears every limit.",
              availableCount: 1,
              expiresAt: at(9 * DAY),
              refills: ["seven_day"],
            },
            {
              creditId: "fable",
              label: "Fable reset",
              description: "Clears the Fable limit.",
              availableCount: 1,
              expiresAt: at(98 * DAY),
              refills: ["seven_day_fable"],
            },
          ],
        },
      },
    };
  }

  const presentationsWith = (provider: ServerProvider) =>
    new Map([
      [
        EnvironmentId.make("desk"),
        { entry: { target: { label: "Desk" } }, serverConfig: { providers: [provider] } },
      ],
    ]);

  it("lists only the lead limit, adding the session once it is the tight one", async () => {
    await using screen = await render(
      <UsageLimitsPooled presentations={presentationsWith(claude(2))} now={now} view="overview" />,
    );
    await expect
      .element(screen.getByRole("img", { name: /: 14% left, .*resets in 1h 40m$/ }))
      .toBeVisible();
    await expect.element(screen.getByRole("img", { name: /^Fable/ })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("img", { name: /^Session/ })).not.toBeInTheDocument();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentationsWith(claude(95))} now={now} view="overview" />,
    );
    await expect.element(screen.getByRole("img", { name: /^Session: 5% left/ })).toBeVisible();
  });

  it("opens every limit and redeems a banked reset after confirming", async () => {
    state.run.mockReset().mockResolvedValue({ _tag: "Success", value: { outcome: "reset" } });
    await using screen = await render(
      <UsageLimitsPooled presentations={presentationsWith(claude(2))} now={now} view="overview" />,
    );
    await userEvent.click(screen.getByRole("button", { name: /^Claude: 14% left/ }));
    await expect.element(page.getByText("98%", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Expires in 9d 0h")).toBeVisible();
    await expect.element(page.getByText("Expires in 98d 0h")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Use", exact: true }).first());
    await expect.element(page.getByText("Use a full reset?")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Use reset" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("desk"),
      input: { instanceId: ProviderInstanceId.make("claude_team"), creditId: "full" },
    });
  });
});
