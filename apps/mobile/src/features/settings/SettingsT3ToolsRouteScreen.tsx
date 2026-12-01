import {
  AGENT_FEATURE_COPY,
  AGENT_FEATURE_GROUPS,
  agentFeaturesEnabledState,
  setAgentFeaturesEnabled,
} from "@t3tools/client-runtime/agent-feature-settings";
import {
  AGENT_FEATURES,
  type AgentFeature,
  AuthSettingsWriteScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useRef, useState, type ComponentProps } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentsWithScope } from "../../state/session";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { managedSettingReason, resolveMobileSettingsTargets } from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

type RowIcon = ComponentProps<typeof SettingsSwitchRow>["icon"];

const FEATURE_ICONS: Record<AgentFeature, RowIcon> = {
  delegation: "robot",
  threads: "bubble.left.and.bubble.right",
  backgroundWait: "timer",
  schedules: "calendar.badge.clock",
  workflows: "flowchart",
  messages: "text.bubble",
  secrets: { ios: "lock", android: "lock" },
  visuals: "chart.bar.xaxis",
  runtimeInfo: "info.circle",
  projects: "folder",
  worktrees: "square.on.square",
  pullRequests: PullRequestGlyph.pullRequest,
  issues: "git.issue",
  browser: "globe",
  devices: "iphone",
  linkedEnvironments: "link",
  appSettings: "gearshape",
};

// Features another setting also gates.
const FEATURE_REQUIREMENTS: Partial<Record<AgentFeature, string>> = {
  browser: msg("Also needs Agent browser access, in Threads."),
  devices: msg("Also needs device access, set in Settings on web."),
};

const pendingOr = (
  pending: ReadonlyMap<EnvironmentId, ReadonlyArray<AgentFeature>>,
  environmentId: EnvironmentId,
  saved: ReadonlyArray<AgentFeature> | undefined,
) => pending.get(environmentId) ?? saved ?? [];

/** Settings → T3 tools: what T3 Code adds to agent threads, switched per machine. */
export function SettingsT3ToolsRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, selectedProjectKey } = useSettingsEnvironmentFilter();
  const writable = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const writeSettings = useSettingsWriter();
  const targets = resolveMobileSettingsTargets(selectedTargets, null);

  // Lists saved here but not yet pushed back, so the switches follow taps at once.
  const [pendingLists, setPendingLists] = useState<
    ReadonlyMap<EnvironmentId, ReadonlyArray<AgentFeature>>
  >(new Map());
  const pendingRef = useRef(pendingLists);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const inFlight = useRef(0);
  const lists = targets.map((target) =>
    pendingOr(
      pendingLists,
      target.environment.environmentId,
      target.settings.disabledAgentFeatures,
    ),
  );

  const projectSelected = selectedProjectKey !== null;
  const managed = managedSettingReason(targets, ["disabledAgentFeatures"], m);
  const disabled =
    targets.length === 0 ||
    projectSelected ||
    managed !== undefined ||
    !targets.every((target) => writable.has(target.environment.environmentId));

  /** Edits each machine's own list, in order, so quick taps never undo each other. */
  const setFeatures = (features: ReadonlyArray<AgentFeature>, enabled: boolean) => {
    if (disabled) return;
    const writes = targets.map((target) => {
      const environmentId = target.environment.environmentId;
      const disabledAgentFeatures = setAgentFeaturesEnabled(
        pendingOr(pendingRef.current, environmentId, target.settings.disabledAgentFeatures),
        features,
        enabled,
      );
      return { environmentId, patch: { disabledAgentFeatures } };
    });
    const next = new Map(pendingRef.current);
    for (const write of writes) next.set(write.environmentId, write.patch.disabledAgentFeatures);
    pendingRef.current = next;
    setPendingLists(next);
    inFlight.current += 1;
    queue.current = queue.current
      .then(() => writeSettings(targets, writes))
      .catch(() => undefined)
      .then(() => {
        inFlight.current -= 1;
        if (inFlight.current > 0) return;
        pendingRef.current = new Map();
        setPendingLists(pendingRef.current);
      });
  };

  return (
    <SettingsScreen title={gt("T3 tools")} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {targets.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {gt("Use the filter above to select a connected environment.")}
          </Text>
        ) : (
          <>
            {projectSelected || managed !== undefined ? (
              <Text className="px-2 text-sm text-foreground-muted android:px-4">
                {managed ??
                  gt("T3 tools apply to whole machines. Select All projects to change them.")}
              </Text>
            ) : null}
            <SettingsSection
              footer={gt(
                "T3 Code's own tools for agents, and the instructions written for them. Your MCP servers and the t3 CLI stay. Running threads pick up changes once idle. Agent feedback is in Labs.",
              )}
            >
              <SettingsSwitchRow
                icon="wrench.and.screwdriver"
                label={gt("All T3 tools")}
                value={agentFeaturesEnabledState(lists)}
                disabled={disabled}
                onValueChange={(value) => setFeatures(AGENT_FEATURES, value)}
              />
            </SettingsSection>
            {AGENT_FEATURE_GROUPS.map((group) => (
              <SettingsSection key={group.id} title={m(group.title)}>
                {group.features.map((feature, index) => {
                  const { label, description } = AGENT_FEATURE_COPY[feature];
                  const requirement = FEATURE_REQUIREMENTS[feature];
                  return (
                    <View
                      key={feature}
                      className={index > 0 ? "border-t border-border-subtle" : undefined}
                    >
                      <SettingsSwitchRow
                        icon={FEATURE_ICONS[feature]}
                        label={m(label)}
                        subtitle={
                          requirement === undefined
                            ? m(description)
                            : `${m(description)} ${m(requirement)}`
                        }
                        value={agentFeaturesEnabledState(lists, [feature])}
                        disabled={disabled}
                        onValueChange={(value) => setFeatures([feature], value)}
                      />
                    </View>
                  );
                })}
              </SettingsSection>
            ))}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
