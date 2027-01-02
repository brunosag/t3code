import { describe, expect, it } from "vite-plus/test";
import type { ModelCapabilities } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

import {
  applyClaudePromptEffortPrefix,
  buildExplicitProviderOptionSelectionsFromDescriptors,
  compatibleProviderOptionSelections,
  createModelCapabilities,
  createModelSelection,
  getProviderOptionDescriptors,
  readCustomModelEntries,
  modelSelectionsEqual,
  pickModelSelection,
  replaceHiddenModel,
  withoutFastModeProviders,
  withoutFastModeSelection,
  withoutMaxEffortProviders,
  withoutMaxEffortSelection,
  withImplicitFastModeDefault,
  DEFAULT_VARIANT_CHOICE_ID,
  getProviderOptionCurrentValue,
} from "./model.ts";

const codexCaps: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "xhigh", label: "Extra High" },
        { id: "high", label: "High", isDefault: true },
      ],
      currentValue: "high",
    },
    {
      id: "fastMode",
      label: "Fast Mode",
      type: "boolean",
    },
  ],
});

describe("descriptor helpers", () => {
  it("builds dispatch options only from explicit selections", () => {
    const descriptors = getProviderOptionDescriptors({
      caps: codexCaps,
      selections: [{ id: "fastMode", value: true }],
    });

    expect(buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, undefined)).toBe(
      undefined,
    );
    expect(
      buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, [
        { id: "fastMode", value: true },
      ]),
    ).toEqual([{ id: "fastMode", value: true }]);
  });

  it("moves an option that cannot run with the picked one to its nearest value", () => {
    const thinkingOff = [{ id: "thinking", value: false }];
    const descriptors = [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        options: [
          { id: "low", label: "Low", isDefault: true },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra High", conflictsWith: thinkingOff },
          { id: "max", label: "Max", conflictsWith: thinkingOff },
        ],
      },
      { id: "thinking", label: "Thinking", type: "boolean" as const, currentValue: true },
    ];
    const max = { id: "effort", value: "max" };
    const both = [max, ...thinkingOff];
    expect(compatibleProviderOptionSelections(descriptors, both, [max])).toEqual([
      max,
      { id: "thinking", value: true },
    ]);
    expect(compatibleProviderOptionSelections(descriptors, both, thinkingOff)).toEqual([
      { id: "effort", value: "high" },
      ...thinkingOff,
    ]);
    expect(
      getProviderOptionDescriptors({
        caps: { optionDescriptors: descriptors },
        selections: both,
      }).map((descriptor) => descriptor.currentValue),
    ).toEqual(["max", true]);
  });

  it("dispatches an old Ultracode effort as Extra High with the Ultracode toggle", () => {
    const legacy = [{ id: "effort", value: "ultracode" }];
    const descriptors = getProviderOptionDescriptors({
      caps: createModelCapabilities({
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "high", label: "High", isDefault: true },
              { id: "xhigh", label: "Extra High" },
            ],
          },
          { id: "ultracode", label: "Ultracode", type: "boolean" },
        ],
      }),
      selections: legacy,
    });

    expect(buildExplicitProviderOptionSelectionsFromDescriptors(descriptors, legacy)).toEqual([
      { id: "effort", value: "xhigh" },
      { id: "ultracode", value: true },
    ]);
  });

  it("compares complete model selections independent of option ordering", () => {
    const left = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);
    const reordered = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
      { id: "fastMode", value: true },
      { id: "reasoningEffort", value: "high" },
    ]);

    expect(modelSelectionsEqual(left, reordered)).toBe(true);
    expect(
      modelSelectionsEqual(left, {
        ...reordered,
        options: [
          { id: "fastMode", value: true },
          { id: "reasoningEffort", value: "medium" },
        ],
      }),
    ).toBe(false);
    expect(modelSelectionsEqual(left, { ...reordered, model: "gpt-5.5" })).toBe(false);
  });

  it("keeps the options when the current model is picked again", () => {
    const codex = ProviderInstanceId.make("codex");
    const current = createModelSelection(codex, "gpt-5.4", [
      { id: "reasoningEffort", value: "high" },
    ]);

    expect(pickModelSelection(current, codex, "gpt-5.4")).toBe(current);
    expect(pickModelSelection(current, codex, "gpt-5.5")).toEqual({
      instanceId: "codex",
      model: "gpt-5.5",
    });
    expect(pickModelSelection(current, ProviderInstanceId.make("codex_work"), "gpt-5.4")).toEqual({
      instanceId: "codex_work",
      model: "gpt-5.4",
    });
    expect(pickModelSelection(null, codex, "gpt-5.4")).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
    });
  });
});

describe("getProviderOptionCurrentValue", () => {
  it("selects the catalog's Default choice when OpenCode reports its default variant", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("opencode"),
      model: "opencode/deepseek-v4.1-flash-free",
    };
    expect(
      getProviderOptionCurrentValue(
        {
          id: "variant",
          label: "Reasoning",
          type: "select",
          options: [
            { id: DEFAULT_VARIANT_CHOICE_ID, label: "Default" },
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
          currentValue: DEFAULT_VARIANT_CHOICE_ID,
        },
        selection,
        { ...selection, options: [{ id: "variant", value: "default" }] },
      ),
    ).toBe(DEFAULT_VARIANT_CHOICE_ID);
  });
});

describe("applyClaudePromptEffortPrefix", () => {
  it("keeps slash commands intact when ultrathink is selected", () => {
    expect(applyClaudePromptEffortPrefix("/compact", "ultrathink")).toBe("/compact");
    expect(applyClaudePromptEffortPrefix(" /compact keep recent errors ", "ultrathink")).toBe(
      "/compact keep recent errors",
    );
    expect(applyClaudePromptEffortPrefix(" /review src/model.ts ", "ultrathink")).toBe(
      "/review src/model.ts",
    );
    expect(applyClaudePromptEffortPrefix("/security-review", "ultrathink")).toBe(
      "/security-review",
    );
    expect(applyClaudePromptEffortPrefix("/plugin:skill run", "ultrathink")).toBe(
      "/plugin:skill run",
    );
    expect(applyClaudePromptEffortPrefix("/deploy.prod to staging", "ultrathink")).toBe(
      "/deploy.prod to staging",
    );
  });

  it("keeps the first line's indentation when more lines follow", () => {
    const fragment = '    if ready:\n        print("go")';
    expect(applyClaudePromptEffortPrefix(`\n${fragment}\n\n`, null)).toBe(fragment);
    expect(applyClaudePromptEffortPrefix(fragment, "ultrathink")).toBe(`Ultrathink:\n${fragment}`);
    expect(applyClaudePromptEffortPrefix("  /compact\n  keep errors", "ultrathink")).toBe(
      "/compact\n  keep errors",
    );
    expect(applyClaudePromptEffortPrefix("\r\n  a:\r\n    b\r\n", null)).toBe("  a:\r\n    b");
    expect(applyClaudePromptEffortPrefix("  one line  ", null)).toBe("one line");
  });

  it("still adds the ultrathink prefix to ordinary prompts", () => {
    expect(applyClaudePromptEffortPrefix("Investigate this failure", "ultrathink")).toBe(
      "Ultrathink:\nInvestigate this failure",
    );
    expect(applyClaudePromptEffortPrefix("/home/theo/app.ts crashed on load", "ultrathink")).toBe(
      "Ultrathink:\n/home/theo/app.ts crashed on load",
    );
  });
});

describe("readCustomModelEntries", () => {
  const capabilities: ModelCapabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
        currentValue: "high",
      },
    ],
  };

  it("resolves bare slugs and entries, trimming and deduplicating on slug", () => {
    expect(
      readCustomModelEntries([
        " bare ",
        { slug: "named", name: " Named ", capabilities },
        "bare",
        { slug: "named", name: "Second" },
        "",
        { name: "no slug" },
        42,
      ]),
    ).toEqual([
      { slug: "bare", name: "bare", capabilities: null },
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("disabled Fast Mode", () => {
  const instanceId = ProviderInstanceId.make("codex");

  it("drops fast service tiers and falls back to Standard", () => {
    const provider = {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-06-10T00:00:00.000Z",
      version: null,
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "gpt-5.5",
          name: "GPT-5.5",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "serviceTier",
                label: "Service Tier",
                type: "select",
                currentValue: "priority",
                options: [
                  { id: "default", label: "Standard" },
                  { id: "priority", label: "Fast", isDefault: true },
                  { id: "ultrafast", label: "Ultrafast" },
                  { id: "flex", label: "Flex" },
                ],
              },
            ],
          }),
        },
        {
          slug: "gpt-5.5-mini",
          name: "GPT-5.5 Mini",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "serviceTier",
                label: "Service Tier",
                type: "select",
                options: [
                  { id: "default", label: "Standard", isDefault: true },
                  { id: "priority", label: "Fast" },
                ],
              },
            ],
          }),
        },
      ],
    } as const satisfies ServerProvider;

    const [stripped] = withoutFastModeProviders([provider]);
    expect(stripped?.models[0]?.capabilities?.optionDescriptors).toEqual([
      {
        id: "serviceTier",
        label: "Service Tier",
        type: "select",
        currentValue: "default",
        options: [
          { id: "default", label: "Standard", isDefault: true },
          { id: "flex", label: "Flex" },
        ],
      },
    ]);
    expect(stripped?.models[1]?.capabilities?.optionDescriptors).toEqual([]);
  });

  it("removes Fast Mode from a selection and pins Codex to Standard", () => {
    const selection = createModelSelection(instanceId, "gpt-5.5", [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ]);
    expect(withoutFastModeSelection(selection, { pinServiceTier: true }).options).toEqual([
      { id: "reasoningEffort", value: "high" },
      { id: "serviceTier", value: "default" },
    ]);
    expect(
      withoutFastModeSelection(
        createModelSelection(instanceId, "gpt-5.5", [{ id: "serviceTier", value: "ultrafast" }]),
        { pinServiceTier: false },
      ).options,
    ).toEqual([{ id: "serviceTier", value: "default" }]);
  });

  it("returns an untouched selection as the same object", () => {
    const selection = createModelSelection(instanceId, "claude-opus-5-5", [
      { id: "effort", value: "max" },
    ]);
    expect(withoutFastModeSelection(selection, { pinServiceTier: false })).toBe(selection);
  });
});

describe("disabled Max effort", () => {
  const instanceId = ProviderInstanceId.make("claudeAgent");
  const effortProvider = (
    options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
    currentValue?: string,
  ) =>
    ({
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      status: "ready",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      checkedAt: "2026-06-10T00:00:00.000Z",
      version: null,
      slashCommands: [],
      skills: [],
      models: [
        {
          slug: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select",
                options,
                ...(currentValue === undefined ? {} : { currentValue }),
              },
              { id: "fastMode", label: "Fast Mode", type: "boolean" },
            ],
          }),
        },
      ],
    }) as const satisfies ServerProvider;

  it("drops Max and moves its default and current value to the level below", () => {
    const [stripped] = withoutMaxEffortProviders([
      effortProvider(
        [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra High" },
          { id: "max", label: "Max", isDefault: true },
        ],
        "max",
      ),
    ]);
    expect(stripped?.models[0]?.capabilities?.optionDescriptors).toEqual([
      {
        id: "effort",
        label: "Effort",
        type: "select",
        currentValue: "xhigh",
        options: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra High", isDefault: true },
        ],
      },
      { id: "fastMode", label: "Fast Mode", type: "boolean" },
    ]);
  });

  it("steps a selected Max down by rank, whatever order the levels are listed in", () => {
    const descriptors = [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        options: [
          { id: "max", label: "Max" },
          { id: "high", label: "High" },
          { id: "low", label: "Low" },
        ],
      },
    ];
    const selection = createModelSelection(instanceId, "claude-opus-5-5", [
      { id: "effort", value: "max" },
      { id: "fastMode", value: true },
    ]);
    expect(withoutMaxEffortSelection(selection, descriptors).options).toEqual([
      { id: "effort", value: "high" },
      { id: "fastMode", value: true },
    ]);
    expect(withoutMaxEffortSelection(selection, undefined).options).toEqual([
      { id: "effort", value: "high" },
      { id: "fastMode", value: true },
    ]);
  });

  it("returns an untouched selection as the same object", () => {
    const selection = createModelSelection(instanceId, "claude-opus-5-5", [
      { id: "effort", value: "xhigh" },
    ]);
    expect(withoutMaxEffortSelection(selection, undefined)).toBe(selection);
  });
});

describe("withImplicitFastModeDefault", () => {
  // regression: #2981 a remembered Fast mode choice must survive the implicit default on new chats
  it("injects fastMode false only when the model exposes fastMode and no selection exists", () => {
    const caps = createModelCapabilities({
      optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean", currentValue: true }],
    });

    expect(withImplicitFastModeDefault(caps, undefined)).toEqual([
      { id: "fastMode", value: false },
    ]);
    expect(withImplicitFastModeDefault(caps, [{ id: "fastMode", value: true }])).toEqual([
      { id: "fastMode", value: true },
    ]);
  });
});

describe("replaceHiddenModel", () => {
  const instanceId = ProviderInstanceId.make("claude");
  const model = (slug: string, extra: Partial<ServerProvider["models"][number]> = {}) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          options: [
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ],
    }),
    ...extra,
  });
  const provider = {
    driver: ProviderDriverKind.make("claudeAgent"),
    models: [
      model("claude-sonnet-5-6", { isDefault: true }),
      model("claude-opus-5"),
      model("claude-opus-5-5"),
      model("claude-opus-5-6"),
      model("claude-fable-5-2"),
      model("mine", { isCustom: true }),
    ],
  };
  const opus = createModelSelection(instanceId, "claude-opus-5-5", [
    { id: "effort", value: "high" },
  ]);

  it("keeps a listed model, and a custom one even when hidden", () => {
    expect(replaceHiddenModel(opus, { provider, hiddenModels: ["claude-opus-5"] })).toBe(opus);
    const custom = createModelSelection(instanceId, "mine");
    expect(replaceHiddenModel(custom, { provider, hiddenModels: ["mine"] })).toBe(custom);
  });

  it("moves to the family's newest listed model and keeps the effort", () => {
    expect(replaceHiddenModel(opus, { provider, hiddenModels: ["claude-opus-5-5"] })).toEqual({
      ...opus,
      model: "claude-opus-5-6",
    });
  });

  it("falls back to the user's default, then the provider's, when the family is hidden", () => {
    const hiddenModels = ["claude-opus-5", "claude-opus-5-5", "claude-opus-5-6"];
    const defaultSelection = createModelSelection(instanceId, "claude-fable-5-2");
    expect(replaceHiddenModel(opus, { provider, hiddenModels, defaultSelection })?.model).toBe(
      "claude-fable-5-2",
    );
    expect(replaceHiddenModel(opus, { provider, hiddenModels })?.model).toBe("claude-sonnet-5-6");
  });

  it("has no replacement when nothing is listed", () => {
    expect(
      replaceHiddenModel(opus, { provider: undefined, hiddenModels: ["claude-opus-5-5"] }),
    ).toBeNull();
  });
});
