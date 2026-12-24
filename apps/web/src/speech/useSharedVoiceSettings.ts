import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VoiceSettingsPatch } from "@t3tools/contracts/speechSynthesis";

import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

/**
 * The voice and dictionary the user's apps share, through `environmentId`'s host, which keeps
 * none of its own: every app's settings screen reads and changes the same ones.
 */
export function useSharedVoiceSettings(environmentId: EnvironmentId | null) {
  const query = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.voiceSettings({ environmentId, input: {} }),
  );
  const canSave = useAtomValue(serverEnvironment.updateVoiceSettings.permissionAtom(environmentId));
  const update = useAtomCommand(serverEnvironment.updateVoiceSettings, "Save voice settings");
  const save = async (patch: VoiceSettingsPatch) => {
    if (environmentId === null) return false;
    const result = await update({ environmentId, input: patch });
    if (result._tag !== "Success") return false;
    query.refresh();
    return true;
  };
  return { settings: query.data, error: query.error, canSave, save };
}
