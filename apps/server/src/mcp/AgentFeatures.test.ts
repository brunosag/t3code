import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AGENT_FEATURE_TOOLS,
  AGENT_FEATURES,
  AGENT_TOOL_FEATURES,
  type AgentFeature,
  agentFeatureOfTool,
} from "@t3tools/contracts/agentFeatures";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ServerSettingsType } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import { buildCodexAdditionalContext } from "../provider/CodexDeveloperInstructions.ts";
import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import { DeviceToolkit } from "./toolkits/device/tools.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { HomeWidgetToolkit } from "./toolkits/homeWidgets/tools.ts";
import { HtmlToolkit } from "./toolkits/html/tools.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";
import { WorkflowToolkit } from "./toolkits/workflow/tools.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";

const TOOLKITS: Record<string, Toolkit.Any> = {
  attachment: AttachmentToolkit,
  device: DeviceToolkit,
  environment: EnvironmentToolkit,
  feedback: FeedbackToolkit,
  homeWidgets: HomeWidgetToolkit,
  html: HtmlToolkit,
  issues: IssuesToolkit,
  message: MessageToolkit,
  orchestrator: OrchestratorToolkit,
  preview: PreviewToolkit,
  previewControls: PreviewControlsToolkit,
  project: ProjectToolkit,
  pullRequests: PullRequestsToolkit,
  theme: ThemeToolkit,
  thread: ThreadToolkit,
  toolSearch: ToolSearchToolkit,
  workflow: WorkflowToolkit,
  worktree: WorktreeToolkit,
};

// Switched elsewhere: Labs → Agent feedback and captains (their own tools, and the claims a
// captain on a linked machine makes), and by every tool feature being off.
const UNSWITCHED = new Set([
  "t3_feedback",
  "tool_search",
  "message_user",
  "user_status_update",
  "t3_captain_thread",
  "t3_thread_delegation_claims",
  "t3_thread_captain_claim",
]);

it.effect("puts every T3 MCP tool an agent can see under a feature", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const toolkitsDirectory = new URL("./toolkits/", import.meta.url).pathname;
    const toolkitDirectories: Array<string> = [];
    for (const name of yield* fileSystem.readDirectory(toolkitsDirectory)) {
      if (name.includes(".")) continue;
      if (yield* fileSystem.exists(`${toolkitsDirectory}${name}/tools.ts`))
        toolkitDirectories.push(name);
    }
    toolkitDirectories.sort();
    // A new toolkit fails here until its tools get a feature in AGENT_FEATURE_TOOLS.
    expect(Object.keys(TOOLKITS).toSorted()).toEqual(toolkitDirectories);

    const registered = Object.values(TOOLKITS).flatMap((toolkit) => Object.keys(toolkit.tools));
    const unmapped = registered.filter(
      (name) => !UNSWITCHED.has(name) && agentFeatureOfTool(name) === undefined,
    );
    expect(unmapped).toEqual([]);
    const stale = AGENT_FEATURES.flatMap((feature) =>
      AGENT_FEATURE_TOOLS[feature].filter((name) => !registered.includes(name)),
    );
    expect(stale).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const environmentId = EnvironmentId.make("environment-agent-features");

const fakeTool = (name: string) =>
  Tool.make(name, {
    description: `Fake ${name}.`,
    success: Schema.Struct({ ran: Schema.String }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  });

// Real names, so the features switch them; trivial handlers, so no services are needed.
const FakeToolkit = Toolkit.make(
  fakeTool("link_pull_request"),
  fakeTool("link_issue"),
  fakeTool("delegate_task"),
);

const ran = (name: string) => McpToolAccess.reads(() => Effect.succeed({ ran: name }));

interface RpcBody {
  readonly result?: {
    readonly tools?: ReadonlyArray<{ readonly name: string; readonly description?: string }>;
    readonly structuredContent?: {
      readonly ran?: string;
      readonly tools?: ReadonlyArray<{ readonly name: string }>;
    };
  };
  readonly error?: { readonly message: string };
}

it.effect(
  "withholds a switched-off feature's tools from agent threads in lists, search and calls",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const agentScope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: "agentToken",
          thread: {
            threadId: ThreadId.make("thread-agent-features"),
            providerSessionId: "agentToken",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const cliScope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "cliToken",
          thread: undefined,
          client: { sessionId: "cli", label: "t3", access: "full-access" },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        // The test settings never announce a change; `tool_search`'s hints follow announcements.
        const base = Context.get(
          yield* Layer.build(ServerSettings.layerTest()),
          ServerSettings.ServerSettingsService,
        );
        const changes = yield* PubSub.unbounded<ServerSettingsType>();
        const settings = ServerSettings.ServerSettingsService.of({
          ...base,
          updateSettings: (patch) =>
            base.updateSettings(patch).pipe(Effect.tap((next) => PubSub.publish(changes, next))),
          subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
        });
        const settingsContext = Context.make(ServerSettings.ServerSettingsService, settings);
        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.toolkitRegistration(
              FakeToolkit,
              McpToolAccess.toLayer(FakeToolkit, {
                link_pull_request: ran("link_pull_request"),
                link_issue: ran("link_issue"),
                delegate_task: ran("delegate_task"),
              }),
            ),
            McpHttpServer.layerToolSearch,
          ),
        ).pipe(
          Layer.provide(Layer.succeedContext(settingsContext)),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(token === "agentToken" ? agentScope : undefined),
            }),
          ),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator)({
              authenticate: (request) =>
                Effect.succeed(
                  request.headers.authorization === "Bearer cliToken" ? cliScope : undefined,
                ),
            }),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const rpc = (
          token: string,
          method: string,
          params: object,
          extraHeaders: Record<string, string> = {},
        ) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
              ...extraHeaders,
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const response = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                "application/json",
              ),
            });
            const text = yield* response.text;
            const messages = text.startsWith("data:")
              ? text
                  .split("\n")
                  .filter((line) => line.startsWith("data:"))
                  .map((line) => JSON.parse(line.slice(5)) as RpcBody & { readonly id?: number })
              : [JSON.parse(text) as RpcBody & { readonly id?: number }];
            return messages.find((message) => message.id === 2)!;
          });
        // Deferring clients list tool_search; Antigravity's proxy mode adds tool_call.
        const proxy = { "t3-tool-exposure": "deferred-proxy" };
        const listed = (token: string, headers?: Record<string, string>) =>
          rpc(token, "tools/list", {}, headers).pipe(
            Effect.map((body) => body.result?.tools?.map((tool) => tool.name).toSorted()),
          );
        const searched = (query: string) =>
          rpc("agentToken", "tools/call", { name: "tool_search", arguments: { query } }).pipe(
            Effect.map((body) =>
              body.result?.structuredContent?.tools?.map((tool) => tool.name).toSorted(),
            ),
          );
        const called = (token: string, name: string) =>
          rpc(token, "tools/call", { name, arguments: {} });
        const proxied = (name: string) =>
          rpc("agentToken", "tools/call", { name: "tool_call", arguments: { name } }, proxy);
        const disable = (disabledAgentFeatures: ReadonlyArray<AgentFeature>) =>
          settings.updateSettings({ disabledAgentFeatures });
        const toolSearchDescription = listed("agentToken", proxy).pipe(
          Effect.andThen(rpc("agentToken", "tools/list", {}, proxy)),
          Effect.map(
            (body) => body.result?.tools?.find((tool) => tool.name === "tool_search")?.description,
          ),
        );

        expect(yield* listed("agentToken")).toEqual([
          "delegate_task",
          "link_issue",
          "link_pull_request",
        ]);
        expect(yield* listed("agentToken", proxy)).toEqual([
          "delegate_task",
          "tool_call",
          "tool_search",
        ]);
        expect(yield* searched("link")).toEqual(["link_issue", "link_pull_request"]);
        expect(yield* toolSearchDescription).toContain("pull requests and guides");

        yield* disable(["pullRequests"]);
        expect(yield* listed("agentToken")).toEqual(["delegate_task", "link_issue"]);
        expect(yield* searched("link")).toEqual(["link_issue"]);
        expect(yield* called("agentToken", "link_pull_request")).toMatchObject({
          error: { message: "Tool 'link_pull_request' not found" },
        });
        expect(yield* proxied("link_pull_request")).toMatchObject({
          error: { message: "Tool 'link_pull_request' not found" },
        });
        expect((yield* proxied("link_issue")).result?.structuredContent).toEqual({
          ran: "link_issue",
        });
        expect(yield* toolSearchDescription).not.toContain("pull requests");
        // The `t3` CLI and other outside clients keep every tool.
        expect(yield* listed("cliToken")).toEqual([
          "delegate_task",
          "link_issue",
          "link_pull_request",
        ]);
        expect((yield* called("cliToken", "link_pull_request")).result?.structuredContent).toEqual({
          ran: "link_pull_request",
        });

        // Delegation's direct tools leave the core set of deferring clients too.
        yield* disable(["pullRequests", "delegation"]);
        expect(yield* listed("agentToken", proxy)).toEqual(["tool_call", "tool_search"]);

        yield* disable([...AGENT_TOOL_FEATURES]);
        expect(yield* listed("agentToken")).toEqual([]);
        expect(yield* listed("agentToken", proxy)).toEqual([]);
        expect(yield* called("agentToken", "tool_search")).toMatchObject({
          error: { message: "Tool 'tool_search' not found" },
        });
        expect(yield* proxied("link_issue")).toMatchObject({
          error: { message: "Tool 'tool_call' not found" },
        });

        yield* disable([]);
        expect(yield* listed("agentToken")).toEqual([
          "delegate_task",
          "link_issue",
          "link_pull_request",
        ]);
        expect(yield* toolSearchDescription).toContain("pull requests and guides");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const claudeAppend = (disabledAgentFeatures?: ReadonlySet<AgentFeature>) => {
  const { systemPrompt, hooks } = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
    },
    nativeThreadId: "agent-features",
    resume: false,
    cwd: null,
    deviceToolsAvailable: true,
    mcpServers: { "t3-code": { type: "http", url: "http://127.0.0.1/mcp" } },
    ...(disabledAgentFeatures === undefined ? {} : { disabledAgentFeatures }),
  });
  return {
    append: typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : "",
    subagentHook: hooks?.SubagentStart !== undefined,
  };
};

it("leaves switched-off features out of Claude's system prompt", () => {
  const all = claudeAppend();
  for (const text of [
    "<runtime_info>",
    "<pull_request_linking>",
    "## T3 Code orchestration",
    "t3_background_wait",
    "send_to_user",
    "## T3 Code devices",
  ]) {
    expect(all.append).toContain(text);
  }
  expect(all.subagentHook).toBe(true);

  const trimmed = claudeAppend(
    new Set(["runtimeInfo", "pullRequests", "backgroundWait", "messages", "devices"]),
  );
  expect(trimmed.append).not.toContain("<runtime_info>");
  expect(trimmed.append).not.toContain("link_pull_request");
  expect(trimmed.append).toContain("link_issue");
  expect(trimmed.append).not.toContain("t3_background_wait");
  expect(trimmed.append).not.toContain("send_to_user");
  expect(trimmed.append).not.toContain("## T3 Code devices");
  expect(trimmed.subagentHook).toBe(false);

  const none = claudeAppend(new Set(AGENT_FEATURES));
  expect(none.append).not.toContain("T3");
  expect(none.append).not.toContain("<");
});

it("leaves switched-off features out of Codex's additional context", () => {
  const context = (disabledAgentFeatures?: ReadonlySet<AgentFeature>) =>
    buildCodexAdditionalContext(
      { model: "gpt-6.1-sol" },
      { browser: true, device: true, ...(disabledAgentFeatures ? { disabledAgentFeatures } : {}) },
    );
  const all = context();
  expect(Object.keys(all)).toEqual([
    "t3_code_orchestration_01",
    "t3_code_orchestration_02",
    "t3_code_orchestration_03",
    "t3_code_runtime",
    "t3_code_tools",
  ]);

  const trimmed = context(new Set(["delegation", "browser", "visuals", "devices"]));
  const text = Object.values(trimmed)
    .map((entry) => entry.value)
    .join("\n");
  expect(text).not.toContain("delegate_task");
  expect(text).not.toContain("preview_");
  expect(text).not.toContain("html_render");
  expect(text).not.toContain("## T3 Code devices");
  expect(text).toContain("## T3 Code orchestration");
  expect(text).toContain("t3_thread_read");
  expect(trimmed.t3_code_tools).toBeUndefined();

  expect(context(new Set(AGENT_FEATURES))).toEqual({});
});
