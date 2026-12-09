import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type UsageLimitSourceAccount,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { resolveLowLimitSignal } from "../chat/ComposerUsageLimits";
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
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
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
              expiries: [at(9 * DAY)],
              refills: ["seven_day"],
            },
            {
              creditId: "fable",
              label: "Fable reset",
              description: "Clears the Fable limit.",
              availableCount: 1,
              expiries: [at(98 * DAY)],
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
    await expect.element(screen.getByText("Fable", { exact: true })).not.toBeInTheDocument();
    await expect.element(screen.getByText("Session", { exact: true })).not.toBeInTheDocument();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentationsWith(claude(95))} now={now} view="overview" />,
    );
    await expect.element(screen.getByText("Session", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("img", { name: /^Session: 5% left/ })).toBeVisible();
  });

  it("opens every limit and redeems a banked reset after confirming", async () => {
    state.run.mockReset().mockResolvedValue({ _tag: "Success", value: { outcome: "reset" } });
    await using screen = await render(
      <UsageLimitsPooled presentations={presentationsWith(claude(2))} now={now} view="overview" />,
    );
    await userEvent.click(screen.getByRole("button", { name: /^Claude: 14% left/ }));
    await expect.element(page.getByText("98% left")).toBeVisible();
    await expect.element(page.getByText("expires in 9d")).toBeVisible();
    await expect.element(page.getByText("expires in 98d")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Use", exact: true }).first());
    await expect.element(page.getByText("Use a full reset?")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Use reset" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("desk"),
      input: { instanceId: ProviderInstanceId.make("claude_team"), creditId: "full" },
    });
  });
});

describe("pooled composer usage warning", () => {
  it.each([
    { remaining: [0, 0, 0, 87], model: "claude-fable-5-2", expected: null },
    { remaining: [0, 0, 0, 0], model: "claude-fable-5-2", unknown: true, expected: null },
    { remaining: [0, 0, 0, 87], model: "claude-opus-5-5", expected: 22 },
    { remaining: [0, 0, 0, 0], model: "claude-opus-5-5", expected: 0 },
    { remaining: [0, 45], model: "claude-opus-5-5", expected: 23 },
    { remaining: [0, 0], model: "claude-opus-5-5", expired: true, expected: null },
    { remaining: [0, 87], model: "claude-fable-5-2", session: [0, 0], expected: 0 },
  ])("uses the governing pool for $model with $remaining weekly remaining", (scenario) => {
    const { remaining, model, expected } = scenario;
    const selected = {
      ...managedChatGpt("proxy", "Claude proxy"),
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: undefined,
    };
    const source = {
      id: UsageLimitSourceId.make("pool"),
      kind: "cliproxy" as const,
      label: "Pooled accounts",
      checkedAt,
      accounts: remaining.map((left, index) => ({
        id: `account-${index}`,
        driver: selected.driver,
        usageLimits: {
          checkedAt,
          ...("unknown" in scenario && index < 3
            ? { unavailable: { reason: "probeFailed" as const } }
            : {}),
          windows: [
            {
              id: "seven_day",
              kind: "weekly" as const,
              label: "Weekly",
              usedPercent: 100 - left,
              resetsAt: "expired" in scenario ? "2026-10-24T16:00:00.000Z" : undefined,
            },
            {
              id: "seven_day_fable",
              kind: "weekly" as const,
              label: "Weekly · Fable",
              usedPercent: 100 - [66, 83, 91, 97][index]!,
              resetsAt: "expired" in scenario ? "2026-10-24T16:00:00.000Z" : undefined,
            },
            ...("session" in scenario
              ? [
                  {
                    id: "five_hour",
                    kind: "session" as const,
                    label: "Session",
                    usedPercent: 100 - scenario.session[index]!,
                  },
                ]
              : []),
          ],
        },
      })),
    };
    const signal = resolveLowLimitSignal(
      selected,
      [selected],
      [source],
      EnvironmentId.make("desk"),
      model,
      Date.parse(checkedAt),
    );
    expect(signal ? 100 - signal.window.usedPercent : null).toBe(expected);
  });

  it("renders inline code and an empty state when only provider notices exist", async () => {
    const codexSignedOut: ServerProvider = {
      ...managedChatGpt("codex", "Codex"),
      status: "error",
      auth: { status: "unauthenticated" },
      message: "Codex CLI is not authenticated. Run `codex login` and try again.",
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message: "Codex CLI is not authenticated. Run `codex login` and try again.",
        },
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("local"),
        {
          entry: { target: { label: "local" } },
          serverConfig: {
            providers: [codexSignedOut],
            usageLimitSources: [],
          },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations as never} now={Date.parse(checkedAt)} />,
    );

    const code = screen.container.querySelector("code");
    expect(code?.textContent).toBe("codex login");
    expect(screen.container.textContent).not.toContain("`codex login`");
    await expect.element(screen.getByText("No limits to show")).toBeVisible();
  });
});
