import * as Schema from "effect/Schema";

/**
 * What T3 Code adds to agent sessions, in the switchable groups of Settings → T3 tools. A disabled
 * feature's tools are neither listed, searchable nor callable from agent threads, and the
 * instructions written for them are left out of every provider's prompt.
 */
export const AGENT_FEATURES = [
  "delegation",
  "threads",
  "backgroundWait",
  "messages",
  "secrets",
  "schedules",
  "workflows",
  "projects",
  "worktrees",
  "pullRequests",
  "issues",
  "browser",
  "visuals",
  "devices",
  "linkedEnvironments",
  "appSettings",
  "runtimeInfo",
] as const;

export const AgentFeature = Schema.Literals(AGENT_FEATURES);
export type AgentFeature = typeof AgentFeature.Type;

export type DisabledAgentFeatures = ReadonlySet<AgentFeature>;

/**
 * Each T3 MCP tool an agent thread can see, by the feature that switches it. `t3_feedback` is
 * left out: Labs → Agent feedback already switches it.
 */
export const AGENT_FEATURE_TOOLS = {
  delegation: ["orchestrator_capabilities", "delegate_task", "task_status", "task_cancel"],
  threads: [
    "create_threads",
    "t3_thread_launch",
    "t3_thread_list",
    "t3_thread_read",
    "t3_thread_search",
    "t3_thread_update",
    "t3_thread_send",
    "t3_thread_wait",
    "t3_thread_interrupt",
    "t3_thread_force_stop",
    "t3_thread_organize",
    "t3_thread_group",
    "t3_thread_configure",
    "t3_thread_transfer",
    "t3_queue",
    "t3_pending_request",
    "t3_submit_output",
    "t3_attachment_prepare_upload",
    "t3_attachment_discard",
    "t3_thread_send_attachments",
  ],
  backgroundWait: ["t3_background_wait"],
  messages: ["send_to_user"],
  secrets: ["request_secret"],
  schedules: [
    "schedule_task",
    "list_scheduled_tasks",
    "delete_scheduled_task",
    "run_scheduled_task_now",
  ],
  workflows: ["t3_workflow", "t3_workflow_stop"],
  projects: [
    "t3_project_list",
    "t3_project_read",
    "t3_project_create",
    "t3_project_update",
    "t3_project_delete",
    "t3_project_clone",
  ],
  worktrees: ["t3_worktree_handoff", "t3_worktree_status", "t3_worktree_list"],
  pullRequests: [
    "link_pull_request",
    "link_pull_requests",
    "unlink_pull_request",
    "unlink_pull_requests",
    "list_thread_pull_requests",
    "watch_pull_request",
    "unwatch_pull_request",
    "write_pull_request_guides",
    "read_pull_request_guide",
    "pull_request_read",
    "pull_request_list",
    "pull_request_create",
    "pull_request_update",
    "pull_request_respond",
    "pull_request_review",
    "pull_request_merge",
    "ci_logs",
    "ci_rerun",
  ],
  issues: [
    "list_issues",
    "read_issue",
    "create_issue",
    "comment_on_issue",
    "set_issue_state",
    "link_issue",
    "unlink_issue",
    "list_thread_issues",
  ],
  browser: [
    "preview_status",
    "preview_open",
    "preview_dialog",
    "preview_navigate",
    "preview_resize",
    "preview_set_appearance",
    "preview_snapshot",
    "preview_act",
    "preview_evaluate",
    "preview_wait_for",
    "preview_recording_start",
    "preview_recording_stop",
    "t3_preview_list",
    "t3_preview_close",
  ],
  visuals: ["html_preview", "html_render"],
  devices: ["device_list", "device_open", "device_screenshot", "device_close"],
  linkedEnvironments: [
    "t3_environment_links",
    "t3_environment_link",
    "t3_environment_unlink",
    "t3_thread_handoff",
    "t3_thread_import",
  ],
  appSettings: [
    "t3_environment_read",
    "t3_environment_preferences_update",
    "t3_usage_limits",
    "t3_mcp_servers_read",
    "t3_mcp_server_update",
    "t3_theme_read",
    "t3_theme_set",
    "t3_widget_set",
    "t3_widget_list",
    "t3_widget_delete",
  ],
  runtimeInfo: [],
} as const satisfies Record<AgentFeature, ReadonlyArray<string>>;

const featureByTool: ReadonlyMap<string, AgentFeature> = new Map(
  AGENT_FEATURES.flatMap((feature) =>
    AGENT_FEATURE_TOOLS[feature].map((tool) => [tool, feature] as const),
  ),
);

/** The feature that switches a T3 MCP tool; undefined for tools no feature switches. */
export const agentFeatureOfTool = (tool: string): AgentFeature | undefined =>
  featureByTool.get(tool);

/** Features that bring tools, as opposed to prompt text alone. */
export const AGENT_TOOL_FEATURES: ReadonlyArray<AgentFeature> = AGENT_FEATURES.filter(
  (feature) => AGENT_FEATURE_TOOLS[feature].length > 0,
);

/** True when no feature with tools is left on, so `tool_search` and `tool_call` go too. */
export const allAgentToolFeaturesDisabled = (disabled: DisabledAgentFeatures): boolean =>
  AGENT_TOOL_FEATURES.every((feature) => disabled.has(feature));

export const disabledAgentFeatureSet = (
  disabled: ReadonlyArray<AgentFeature> | undefined,
): DisabledAgentFeatures => new Set(disabled ?? []);

/** Equal for two sets with the same features, so a change of setting can be told apart. */
export const agentFeaturesKey = (disabled: DisabledAgentFeatures | undefined): string =>
  disabled === undefined ? "" : [...disabled].sort().join(",");
