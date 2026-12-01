import {
  AGENT_FEATURE_COPY,
  AGENT_FEATURE_GROUPS,
  agentFeaturesEnabledState,
  setAgentFeaturesEnabled,
} from "@t3tools/client-runtime/agent-feature-settings";
import { AGENT_FEATURES, type AgentFeature } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { Switch } from "../ui/switch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { agentFeatureSearchId, useSearchableSetting } from "./settingsSearch";
import { useUpdateEachScopedEnvironment } from "./useScopedSettings";

// An administrator locks the whole list; no row can be locked alone.
const MANAGED_PATHS = ["disabledAgentFeatures"] as const;

/** Each selected machine's own list, so one switch never copies another machine's choices. */
function useSetAgentFeatures() {
  const update = useUpdateEachScopedEnvironment();
  return (features: ReadonlyArray<AgentFeature>, enabled: boolean) =>
    update((settings) => ({
      disabledAgentFeatures: setAgentFeaturesEnabled(
        settings.disabledAgentFeatures ?? [],
        features,
        enabled,
      ),
    }));
}

function useAgentFeaturesEnabled(features?: ReadonlyArray<AgentFeature>) {
  const { targets } = useSettingsScope();
  return agentFeaturesEnabledState(
    targets.map((target) => target.settings.disabledAgentFeatures),
    features,
  );
}

/** What T3 Code adds to agent threads, switchable per machine. */
export function T3ToolsSettingsPanel() {
  const gt = useGT();
  const m = useMessages();
  const { scope } = useSettingsScope();
  if (scope.kind === "project" || scope.kind === "checkout") {
    return (
      <SettingsScopeNotice target="all">
        {gt(
          "T3 tools apply to whole machines, not single projects. Open all environments to change them.",
        )}
      </SettingsScopeNotice>
    );
  }
  return (
    <SettingsPageContainer>
      <SettingsSection id="t3-tools" title={gt("T3 tools")} hideTitle>
        <AllAgentFeaturesRow />
      </SettingsSection>
      {AGENT_FEATURE_GROUPS.map((group) => (
        <SettingsSection key={group.id} id={`t3-tools-${group.id}`} title={m(group.title)}>
          {group.features.map((feature) => (
            <AgentFeatureRow key={feature} feature={feature} />
          ))}
        </SettingsSection>
      ))}
    </SettingsPageContainer>
  );
}

function AllAgentFeaturesRow() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const enabled = useAgentFeaturesEnabled();
  const setFeatures = useSetAgentFeatures();
  return (
    <SettingsRow
      {...searchableSetting("t3-tools-all")}
      serverScoped
      managedPaths={MANAGED_PATHS}
      description={
        <T>
          T3 Code&apos;s own tools for agents, and the instructions written for them. Your MCP
          servers and the t3 CLI stay. Running threads pick up changes once idle. Agent feedback is
          in{" "}
          <Link to="/settings/labs" hash="agent-feedback" className="underline underline-offset-2">
            Labs
          </Link>
          .
        </T>
      }
      control={
        <Switch
          mixed={enabled === null}
          checked={enabled === true}
          onCheckedChange={(checked) => setFeatures(AGENT_FEATURES, Boolean(checked))}
          aria-label={gt("All T3 tools")}
        />
      }
    />
  );
}

function AgentFeatureRow({ feature }: { readonly feature: AgentFeature }) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const enabled = useAgentFeaturesEnabled([feature]);
  const setFeatures = useSetAgentFeatures();
  const { label, description } = AGENT_FEATURE_COPY[feature];
  const title = m(label);
  return (
    <SettingsRow
      {...searchableSetting(agentFeatureSearchId(feature))}
      serverScoped
      managedPaths={MANAGED_PATHS}
      description={
        <>
          {m(description)}
          {AGENT_FEATURE_REQUIREMENTS[feature]}
        </>
      }
      resetAction={
        enabled === true ? null : (
          <SettingResetButton
            ariaLabel={gt("Reset {title} to default", { title })}
            onClick={() => setFeatures([feature], true)}
          />
        )
      }
      control={
        <Switch
          mixed={enabled === null}
          checked={enabled === true}
          onCheckedChange={(checked) => setFeatures([feature], Boolean(checked))}
          aria-label={title}
        />
      }
    />
  );
}

// Features another setting also gates.
const AGENT_FEATURE_REQUIREMENTS: Partial<Record<AgentFeature, ReactNode>> = {
  browser: (
    <T>
      {" "}
      Also needs{" "}
      <Link
        to="/settings/browser"
        hash="agent-browser-access"
        className="underline underline-offset-2"
      >
        Agent browser access
      </Link>
      .
    </T>
  ),
  devices: (
    <T>
      {" "}
      Also needs{" "}
      <Link to="/settings/devices" hash="devices" className="underline underline-offset-2">
        Agents can use devices
      </Link>
      .
    </T>
  ),
};
