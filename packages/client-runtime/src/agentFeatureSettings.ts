/**
 * Settings → T3 tools, shared by web and mobile: how the switchable agent features are grouped and
 * named, and how a switch edits the `disabledAgentFeatures` list of each selected machine.
 */
import { AGENT_FEATURES, type AgentFeature } from "@t3tools/contracts/agentFeatures";
import { msg, type Msg } from "gt-i18n";

export interface AgentFeatureCopy {
  readonly label: string | Msg;
  readonly description: string;
}

export const AGENT_FEATURE_COPY: Readonly<Record<AgentFeature, AgentFeatureCopy>> = {
  delegation: {
    label: msg("Delegation"),
    description: msg("Hand work to subagents on other providers and models, with its guidance."),
  },
  threads: {
    label: msg({ context: "agent tool group" })`Threads`,
    description: msg("Start, read, message and organize threads, queues and attachments."),
  },
  backgroundWait: {
    label: msg("Background waits"),
    description: msg("Hold the turn open until a background command finishes."),
  },
  schedules: {
    label: msg("Schedules"),
    description: msg("Create, run and delete scheduled tasks."),
  },
  workflows: {
    label: msg("Workflows"),
    description: msg("Run and stop workflows."),
  },
  messages: {
    label: msg("Mid-turn messages"),
    description: msg("Show you text you must read before the turn ends."),
  },
  secrets: {
    label: msg("Secret requests"),
    description: msg("Ask you for a token, password or code in a private card."),
  },
  visuals: {
    label: msg("Charts and visuals"),
    description: msg("Render HTML and charts inline in chat."),
  },
  runtimeInfo: {
    label: msg("Harness notes"),
    description: msg(
      "Tell agents they run in T3 Code, which model they are, and how to link files.",
    ),
  },
  projects: {
    label: msg({ context: "agent tool group" })`Projects`,
    description: msg("List, create, clone and edit projects."),
  },
  worktrees: {
    label: msg({ context: "agent tool group" })`Worktrees`,
    description: msg("Hand off and inspect worktrees."),
  },
  pullRequests: {
    label: msg({ context: "agent tool group" })`Pull requests`,
    description: msg(
      "Link, watch, review and merge pull requests and read CI logs, with the guidance for linking them.",
    ),
  },
  issues: {
    label: msg({ context: "agent tool group" })`Issues`,
    description: msg("Read, file and link issues."),
  },
  browser: {
    label: msg({ context: "agent tool group" })`Browser`,
    description: msg("Drive the shared browser preview, with its guidance."),
  },
  devices: {
    label: msg({ context: "agent tool group" })`Devices`,
    description: msg("Control the iOS Simulator and Android Emulator."),
  },
  linkedEnvironments: {
    label: msg("Other machines"),
    description: msg("Link machines and hand threads off to them."),
  },
  appSettings: {
    label: msg("App settings"),
    description: msg(
      "Read and change this machine's settings, theme, MCP servers and usage limits.",
    ),
  },
};

export interface AgentFeatureGroup {
  readonly id: string;
  readonly title: string | Msg;
  readonly features: ReadonlyArray<AgentFeature>;
}

/** The page's sections, in order. Every feature appears in exactly one. */
export const AGENT_FEATURE_GROUPS: ReadonlyArray<AgentFeatureGroup> = [
  {
    id: "orchestration",
    title: msg("Orchestration"),
    features: ["delegation", "threads", "backgroundWait", "schedules", "workflows"],
  },
  {
    id: "chat",
    title: msg({ context: "agent tool group" })`Chat`,
    features: ["messages", "secrets", "visuals", "runtimeInfo"],
  },
  {
    id: "code",
    title: msg({ context: "agent tool group" })`Code`,
    features: ["projects", "worktrees", "pullRequests", "issues"],
  },
  {
    id: "browser-devices",
    title: msg("Browser and devices"),
    features: ["browser", "devices"],
  },
  {
    id: "machines",
    title: msg("Machines"),
    features: ["linkedEnvironments", "appSettings"],
  },
];

/**
 * `disabled` with `features` turned on or off, in the contract's order so equal sets compare
 * equal. Unknown entries from a newer server are kept.
 */
export function setAgentFeaturesEnabled(
  disabled: ReadonlyArray<AgentFeature>,
  features: ReadonlyArray<AgentFeature>,
  enabled: boolean,
): AgentFeature[] {
  const next = new Set(disabled);
  for (const feature of features) {
    if (enabled) next.delete(feature);
    else next.add(feature);
  }
  const known = AGENT_FEATURES.filter((feature) => next.has(feature));
  const unknown = disabled.filter(
    (feature) => !(AGENT_FEATURES as ReadonlyArray<string>).includes(feature),
  );
  return [...known, ...unknown];
}

/**
 * Whether `features` are on across the selected machines' disabled lists: true when all are on
 * everywhere, false when all are off everywhere, null when mixed. No machines reads as the default.
 */
export function agentFeaturesEnabledState(
  disabledLists: ReadonlyArray<ReadonlyArray<AgentFeature> | undefined>,
  features: ReadonlyArray<AgentFeature> = AGENT_FEATURES,
): boolean | null {
  let anyOn = disabledLists.length === 0;
  let anyOff = false;
  for (const disabled of disabledLists) {
    for (const feature of features) {
      if (disabled?.includes(feature)) anyOff = true;
      else anyOn = true;
    }
  }
  return anyOn && anyOff ? null : !anyOff;
}
