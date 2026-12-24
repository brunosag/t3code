import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelSelection, normalizeSelectionOptions } from "@t3tools/shared/model";
import * as Equal from "effect/Equal";
import { useState } from "react";

import {
  type ComposerThreadTarget,
  composerTargetKey,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { resolveAppModelSelectionForInstance } from "../../modelSelection";
import { cancelHeldComposerSend } from "./preparingComposerImages";

/**
 * The model, effort and options new side chats start with, which the environment remembers apart
 * from any thread's own. Null, before any pick, uses the thread's.
 */
export function useSideChatModel(input: {
  readonly environmentId: EnvironmentId;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly settings: UnifiedSettings;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
}) {
  const { environmentId, settings, providerStatuses } = input;
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const saved = settings.sideChatModelSelection;
  // Shown until the server's settings change, so an effort picked or a message sent right after a
  // model uses that model.
  const [pending, setPending] = useState<{
    readonly environmentId: EnvironmentId;
    readonly saved: ModelSelection | null;
    readonly next: ModelSelection;
  } | null>(null);
  const waiting =
    pending !== null &&
    pending.environmentId === environmentId &&
    Equal.equals(pending.saved, saved);
  if (pending !== null && !waiting) setPending(null);
  const selection = waiting ? pending.next : saved;

  const remember = (next: ModelSelection) => {
    if (Equal.equals(next, selection)) return;
    cancelHeldComposerSend(composerTargetKey(input.composerDraftTarget));
    const change = { environmentId, saved, next };
    setPending(change);
    updateSettings(
      { sideChatModelSelection: next },
      { onFailed: () => setPending((current) => (current === change ? null : current)) },
    );
  };
  const pickModel = (
    instanceId: ProviderInstanceId,
    model: string,
    shown: ModelSelection,
  ): void => {
    const provider = providerStatuses.find((entry) => entry.instanceId === instanceId);
    const resolved = resolveAppModelSelectionForInstance(
      instanceId,
      settings,
      providerStatuses,
      model,
      { preserveUnavailableSelection: true, preserveHiddenSelection: true },
    );
    if (!resolved) return;
    const options =
      shown.instanceId === instanceId && shown.model === resolved
        ? shown.options
        : useComposerDraftStore.getState().stickyOptionsByModelByProvider[instanceId]?.[resolved];
    remember(
      normalizeSelectionOptions(
        createModelSelection(instanceId, resolved, options),
        provider?.driver,
        provider?.models.find((candidate) => candidate.slug === resolved)?.capabilities,
      ),
    );
  };
  return {
    selection,
    pickModel: useStableCallback(pickModel),
    setOptions: useStableCallback(
      (shown: ModelSelection, options: ReadonlyArray<ProviderOptionSelection> | undefined) =>
        remember(createModelSelection(shown.instanceId, shown.model, options)),
    ),
  };
}

export type SideChatModel = ReturnType<typeof useSideChatModel>;
