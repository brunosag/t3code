import { assert, describe, it } from "@effect/vitest";
import {
  AGENT_FEATURES,
  AGENT_TOOL_FEATURES,
  type AgentFeature,
} from "@t3tools/contracts/agentFeatures";

import {
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationSections,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import {
  buildRuntimeInstructions,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
  pullRequestLinkingInstructions,
} from "./runtimeInstructions.ts";

const off = (...features: ReadonlyArray<AgentFeature>) => new Set(features);
const ALL_OFF = off(...AGENT_FEATURES);
const TOOLS_OFF = off(...AGENT_TOOL_FEATURES);

describe("Settings → T3 tools in runtime instructions", () => {
  it("keeps the linking block whole by default and trims it per feature", () => {
    assert.equal(pullRequestLinkingInstructions(off()), PULL_REQUEST_LINKING_INSTRUCTIONS);

    const issuesOnly = pullRequestLinkingInstructions(off("pullRequests"));
    assert.include(issuesOnly, "<pull_request_linking>");
    assert.include(issuesOnly, "link_issue");
    assert.notInclude(issuesOnly, "link_pull_request");
    assert.notInclude(issuesOnly, "watch_pull_request");

    const pullRequestsOnly = pullRequestLinkingInstructions(off("issues"));
    assert.include(pullRequestsOnly, "link_pull_request");
    assert.notInclude(pullRequestsOnly, "link_issue");

    assert.equal(pullRequestLinkingInstructions(off("pullRequests", "issues")), "");
  });

  it("drops runtime_info and leaves nothing when every feature is off", () => {
    const harness = { harness: "Codex", model: "gpt-6.1-sol" };
    const withoutInfo = buildRuntimeInstructions({
      ...harness,
      disabledAgentFeatures: off("runtimeInfo"),
    });
    assert.notInclude(withoutInfo, "<runtime_info>");
    assert.isTrue(withoutInfo.startsWith("<pull_request_linking>"));

    assert.equal(buildRuntimeInstructions({ ...harness, disabledAgentFeatures: ALL_OFF }), "");
    // Feedback and workspace folders have switches of their own.
    const kept = buildRuntimeInstructions({
      ...harness,
      agentFeedback: "on-request",
      disabledAgentFeatures: ALL_OFF,
      runtimePolicy: {
        cwd: "/repo/app",
        workspace: {
          extraRoots: ["/repo/api"],
          folders: [{ name: "api", path: "/repo/api", isGitRepository: true }],
        },
      },
    });
    assert.isTrue(kept.startsWith("Use `t3_feedback`"));
    assert.include(kept, "<workspace_folders>");
  });
});

describe("Settings → T3 tools in orchestration instructions", () => {
  it("drops the guidance of each switched-off feature", () => {
    const cases: ReadonlyArray<readonly [AgentFeature, ReadonlyArray<string>]> = [
      ["delegation", ["`delegate_task`", "`orchestrator_capabilities`", "`task_cancel`"]],
      ["threads", ["`t3_thread_launch`", "`t3_thread_read`"]],
      ["linkedEnvironments", ["`t3_environment_links`", "`t3_environment_link`"]],
      ["secrets", ["`request_secret`"]],
      ["schedules", ["`schedule_task`"]],
      ["appSettings", ["`t3_mcp_server_update`"]],
      ["visuals", ["`html_preview`", "`html_render`"]],
      ["browser", ["`preview_*`"]],
    ];
    for (const [feature, names] of cases) {
      const text = t3CodeOrchestrationSections(true, off(feature)).join("\n\n");
      for (const name of names) {
        assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, name);
        assert.notInclude(text, name, `${feature} still names ${name}`);
      }
      assert.include(text, "## T3 Code orchestration");
    }
    const visualsAndBrowserOff = t3CodeOrchestrationSections(true, off("visuals", "browser"));
    assert.notInclude(visualsAndBrowserOff.join(""), "### Visuals and preview");
  });

  it("leaves no T3 guidance once every tool is off", () => {
    assert.deepEqual(t3CodeOrchestrationSections(true, TOOLS_OFF), []);
    assert.isUndefined(t3OrchestrationSystemPrompt(true, true, true, TOOLS_OFF));
    assert.equal(
      t3OrchestrationPrompt({
        prompt: "Fix the build.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        hasBrowserTools: true,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        disabledAgentFeatures: TOOLS_OFF,
      }),
      "Fix the build.",
    );
  });

  it("drops device and browser guidance with their features", () => {
    const all = t3OrchestrationSystemPrompt(true, true, true)!;
    assert.include(all, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.include(all, "## T3 Code browser");
    const trimmed = t3OrchestrationSystemPrompt(true, true, true, off("devices", "browser"))!;
    assert.notInclude(trimmed, "## T3 Code devices");
    assert.notInclude(trimmed, "## T3 Code browser");
  });

  it("re-sends ACP instructions when the setting changes, without what it turned off", () => {
    const state = {
      interactionMode: "default" as const,
      hasT3Mcp: true,
      hasDeviceTools: true,
      hasBrowserTools: true,
      toolExposure: "deferred-proxy" as const,
    };
    const first = t3AcpPromptWithInstructions({ prompt: "Go.", state });
    for (const text of [
      "## T3 Code browser",
      "## T3 Code devices",
      "`preview_*`",
      "acp-mcp-call",
    ]) {
      assert.include(first, text);
    }
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "Go.",
        state: { ...state, disabledAgentFeatures: off() },
        previousState: state,
      }),
      "Go.",
    );

    const trimmedState = {
      ...state,
      disabledAgentFeatures: off("browser", "devices", "delegation", "pullRequests"),
    };
    const trimmed = t3AcpPromptWithInstructions({
      prompt: "Go.",
      state: trimmedState,
      previousState: state,
    });
    assert.notInclude(trimmed, "## T3 Code browser");
    assert.notInclude(trimmed, "## T3 Code devices");
    assert.notInclude(trimmed, "`preview_*`");
    assert.notInclude(trimmed, "`device_*`");
    assert.notInclude(trimmed, "delegate_task");
    assert.notInclude(trimmed, "pull requests,");
    assert.notInclude(trimmed, "acp-mcp-call");
    assert.include(trimmed, "`t3_thread_*`");

    const none = t3AcpPromptWithInstructions({
      prompt: "Go.",
      state: { ...state, disabledAgentFeatures: TOOLS_OFF },
      previousState: trimmedState,
    });
    assert.include(none, "## T3 Code interaction mode: Default");
    assert.notInclude(none, "tool_search");
    assert.notInclude(none, "## T3 Code orchestration");
  });
});
