import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";

import {
  getTextGenerationModelOptionsByInstance,
  resolveAppModelSelectionState,
} from "../../modelSelection";
import { useTextGenerationTargets } from "../../textGenerators";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { toastManager } from "../ui/toast";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

/** The model text generation retries on when its own is out of usage; none picks one automatically. */
export function TextGenerationFallbackRow() {
  const setting = useSearchableSetting();
  const { environment, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["textGenerationFallbackModelSelection"]);
  const providersByEnvironment = useEnvironmentProviders();
  const providers =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;
  const chosen = settings.textGenerationFallbackModelSelection;
  const targets = useTextGenerationTargets({
    environmentId: environment?.environmentId ?? null,
    settings,
    providers: providers.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: null,
    selections: [chosen ?? settings.textGenerationModelSelection],
  });
  const entries = targets.entries;
  // Automatic opens the picker on the text generation model.
  const selection = resolveAppModelSelectionState(
    { ...settings, textGenerationModelSelection: chosen ?? settings.textGenerationModelSelection },
    targets.providers,
    entries,
  );
  const entry = entries.find((candidate) => candidate.instanceId === selection.instanceId);
  const modelOptionsByInstance = getTextGenerationModelOptionsByInstance(
    settings,
    targets.providers,
    selection.instanceId,
    selection.model,
  );
  const modelDisabledReason = useScopedModelDisabledReason(
    "textGenerationFallbackModelSelection",
    settings,
    entries,
  );
  const setModel = (next: ReturnType<typeof createModelSelection>) => {
    const reason = modelDisabledReason(next.instanceId, next.model);
    if (reason) {
      toastManager.add({ type: "error", title: "Fallback model not saved", description: reason });
      return;
    }
    updateSettings({ textGenerationFallbackModelSelection: next });
  };
  const hasProvider = entries.some((candidate) => candidate.enabled && candidate.isAvailable);
  return (
    <SettingsRow
      serverScoped
      settingKeys={["textGenerationFallbackModelSelection"]}
      mixed={mixed}
      {...setting("text-generation-fallback-model")}
      description="Used when the text generation model is out of usage. Automatic picks another provider that has usage left."
      resetAction={
        mixed || chosen !== null ? (
          <SettingResetButton
            ariaLabel="Reset fallback model to automatic"
            onClick={() => updateSettings({ textGenerationFallbackModelSelection: null })}
          />
        ) : null
      }
      control={
        connectedEnvironments.length === 0 ? (
          <span className="text-sm text-muted-foreground">Connect an environment first.</span>
        ) : !hasProvider ? (
          <span className="text-sm text-muted-foreground">
            No text generation providers available.
          </span>
        ) : (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={environment?.environmentId ?? null}
              activeInstanceId={selection.instanceId}
              model={selection.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={modelOptionsByInstance}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              settingLabel="Text generation fallback model"
              {...(mixed
                ? { triggerLabel: "Mixed" }
                : chosen === null
                  ? { triggerLabel: "Automatic" }
                  : {})}
              getModelDisabledReason={modelDisabledReason}
              onInstanceModelChange={(instanceId, model) =>
                setModel(pickModelSelection(chosen, instanceId, model, entries))
              }
            />
            {chosen !== null && !mixed && entry ? (
              <TraitsPicker
                provider={entry.driverKind}
                models={entry.models}
                model={selection.model}
                modelOptions={selection.options ?? []}
                allowPromptInjectedEffort={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  setModel(createModelSelection(selection.instanceId, selection.model, options))
                }
              />
            ) : null}
          </div>
        )
      }
    />
  );
}
