import { createFileRoute } from "@tanstack/react-router";
import { T3ToolsSettingsPanel } from "../components/settings/T3ToolsSettings";

export const Route = createFileRoute("/_chat/settings/t3-tools")({
  component: T3ToolsSettingsPanel,
});
