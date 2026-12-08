// Fork: the read aloud environment's model for rewriting replies for listening.
import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ModelSelection,
} from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useMergedSettings } from "../../hooks/useSettings";
import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../../modelSelection";
import { useEnvironment, useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Switch } from "../ui/switch";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsRow } from "./settingsLayout";

export function ReadAloudRewriteRow({ environmentId }: { environmentId: EnvironmentId }) {
  const environment = useEnvironment(environmentId);
  const serverSettings = environment?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
  const settings = useMergedSettings(serverSettings);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const persist = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const rewrite = serverSettings.readAloudRewriteModelSelection;
  const targets = useTextGenerationTargets({
    environmentId,
    settings,
    providers: providers.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: null,
    selections: [rewrite, settings.textGenerationModelSelection],
  });
  const selection = resolveAppModelSelectionState(
    { ...settings, textGenerationModelSelection: rewrite ?? settings.textGenerationModelSelection },
    targets.providers,
  );
  const entry = targets.entries.find((candidate) => candidate.instanceId === selection.instanceId);
  const hasProvider = targets.entries.some(
    (candidate) => candidate.enabled && candidate.isAvailable,
  );
  const save = (next: ModelSelection | null) =>
    void persist({ environmentId, input: { patch: { readAloudRewriteModelSelection: next } } });
  return (
    <SettingsRow
      title="Rewrite for listening"
      description={`A model on ${environment?.label ?? "the read aloud environment"} rewrites each reply the way it is said aloud first, such as code and paths as words. The highlight follows the words it keeps and marks the phrases it rewrites.`}
      control={
        <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
          {rewrite && entry ? (
            <>
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={selection.instanceId}
                model={selection.model}
                lockedProvider={null}
                instanceEntries={targets.entries}
                modelOptionsByInstance={getTextGenerationModelOptionsByInstance(
                  settings,
                  targets.providers,
                  selection.instanceId,
                  selection.model,
                )}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                disabled={!canWrite}
                onInstanceModelChange={(instanceId, model) =>
                  save(pickModelSelection(selection, instanceId, model))
                }
              />
              <TraitsPicker
                provider={entry.driverKind}
                models={entry.models}
                model={selection.model}
                modelOptions={selection.options ?? []}
                allowPromptInjectedEffort={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  save(createModelSelection(selection.instanceId, selection.model, options))
                }
              />
            </>
          ) : null}
          <Switch
            checked={rewrite !== null}
            disabled={!canWrite || (rewrite === null && !hasProvider)}
            onCheckedChange={(checked) =>
              save(
                checked
                  ? createModelSelection(
                      settings.textGenerationModelSelection.instanceId,
                      settings.textGenerationModelSelection.model,
                      settings.textGenerationModelSelection.options,
                    )
                  : null,
              )
            }
            aria-label="Rewrite replies for listening"
          />
        </div>
      }
    />
  );
}
