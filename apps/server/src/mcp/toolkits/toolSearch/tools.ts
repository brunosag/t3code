import type { AgentFeature, DisabledAgentFeatures } from "@t3tools/contracts/agentFeatures";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";

const SEARCH_HINTS: ReadonlyArray<readonly [AgentFeature, string]> = [
  ["threads", "threads (t3_thread_*)"],
  ["projects", "projects (t3_project_*)"],
  ["worktrees", "worktrees"],
  ["browser", "preview_* browser"],
  ["devices", "device_*"],
  ["visuals", "html_preview/html_render"],
  ["schedules", "schedule_task"],
  ["pullRequests", "pull requests and guides"],
  ["threads", "attachments"],
  ["secrets", "request_secret"],
  ["linkedEnvironments", "environment links"],
];

/** Names only what Settings → T3 tools leaves on, so the hints never point at a hidden tool. */
export const toolSearchDescription = (disabled?: DisabledAgentFeatures): string => {
  const hints = SEARCH_HINTS.flatMap(([feature, hint]) =>
    disabled?.has(feature) === true ? [] : [hint],
  );
  return `Find T3 Code tools you do not have yet. If tool_call is available, pass it the returned tool's name and your arguments. Otherwise search loads the tools so you can call them by name.${hints.length === 0 ? "" : ` Search by name or purpose: ${hints.join(", ")}.`} Exact names work too.`;
};

const ToolSearchTool = Tool.make(McpToolExposure.TOOL_SEARCH, {
  description: toolSearchDescription(),
  parameters: Schema.Struct({ query: Schema.String.check(Schema.isMaxLength(500)) }),
  success: Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.String,
        inputSchema: Schema.optional(Schema.Unknown),
      }),
    ),
    notice: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, McpToolExposure.McpToolExposure],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ToolSearchToolkit = Toolkit.make(ToolSearchTool);
