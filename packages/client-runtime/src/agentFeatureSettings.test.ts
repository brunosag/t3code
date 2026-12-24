import { AGENT_FEATURES, type AgentFeature } from "@t3tools/contracts/agentFeatures";
import { describe, expect, it } from "vite-plus/test";

import {
  AGENT_FEATURE_GROUPS,
  agentFeaturesEnabledState,
  setAgentFeaturesEnabled,
} from "./agentFeatureSettings.ts";

describe("AGENT_FEATURE_GROUPS", () => {
  it("lists every feature exactly once", () => {
    const listed = AGENT_FEATURE_GROUPS.flatMap((group) => group.features);
    expect(listed.toSorted()).toEqual([...AGENT_FEATURES].toSorted());
  });
});

describe("setAgentFeaturesEnabled", () => {
  it("adds and removes features in contract order", () => {
    expect(setAgentFeaturesEnabled(["visuals"], ["delegation"], false)).toEqual([
      "delegation",
      "visuals",
    ]);
    expect(setAgentFeaturesEnabled(["delegation", "visuals"], ["visuals"], true)).toEqual([
      "delegation",
    ]);
  });

  it("turns everything off and back on", () => {
    expect(setAgentFeaturesEnabled([], AGENT_FEATURES, false)).toEqual([...AGENT_FEATURES]);
    expect(setAgentFeaturesEnabled(AGENT_FEATURES, AGENT_FEATURES, true)).toEqual([]);
  });

  it("keeps entries a newer server knows", () => {
    const future = "futureFeature" as AgentFeature;
    expect(setAgentFeaturesEnabled([future], ["issues"], false)).toEqual(["issues", future]);
  });
});

describe("agentFeaturesEnabledState", () => {
  it("reads one feature across machines", () => {
    expect(agentFeaturesEnabledState([[], []], ["threads"])).toBe(true);
    expect(agentFeaturesEnabledState([["threads"], ["threads"]], ["threads"])).toBe(false);
    expect(agentFeaturesEnabledState([["threads"], []], ["threads"])).toBeNull();
  });

  it("reads all features", () => {
    expect(agentFeaturesEnabledState([[]])).toBe(true);
    expect(agentFeaturesEnabledState([AGENT_FEATURES])).toBe(false);
    expect(agentFeaturesEnabledState([["visuals"]])).toBeNull();
  });

  it("treats no machines and missing lists as the default", () => {
    expect(agentFeaturesEnabledState([])).toBe(true);
    expect(agentFeaturesEnabledState([undefined])).toBe(true);
  });
});
