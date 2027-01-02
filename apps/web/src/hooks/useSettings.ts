import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useEffect, useEffectEvent, useRef, useSyncExternalStore, use } from "react";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/with-selector";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderInstanceId,
  ProviderInstanceMutation,
} from "@t3tools/contracts/providerInstance";
import {
  type ClientSettings,
  type ClientSettingsPatch,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentIdentificationMode,
  requiredScopesForServerSettingsPatch,
  ServerSettings,
  type ServerSettingsPatch,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import {
  createModelFavoriteWrites,
  shownModelFavorites,
} from "@t3tools/client-runtime/provider-models";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { supportsSharedSettingsSync } from "@t3tools/client-runtime/state/shared-settings";
import {
  providerSettingsBackfill,
  providerSettingsInSync,
  providerSettingsSync,
  shareProviderInstanceMutation,
  shareProviderSettingsPatch,
} from "@t3tools/client-runtime/state/shared-provider-settings";
import { ensureLocalApi } from "~/localApi";
import { subscribeBrowserClientSettingsWrites } from "~/clientPersistenceStorage";
import {
  getThemeDefinition,
  getThemePreviewSidebarArtwork,
  resolveThemeHalf,
  subscribeToThemePreview,
  themeAllowsSidebarArtwork,
} from "~/themePalette";
import {
  modelPreferencesMigrationPatch,
  resolveModelPreferences,
} from "@t3tools/shared/serverSettings";
import * as Equal from "effect/Equal";
import * as Struct from "effect/Struct";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { toastManager } from "~/components/ui/toast";
import { isHostedStaticApp } from "~/hostedPairing";
import { environmentCatalog } from "~/connection/catalog";
import { primaryServerSettingsAtom, serverEnvironment } from "~/state/server";
import { useEnvironments, usePrimaryEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { useTheme } from "./useTheme";
import { type M, useMessages, msg } from "gt-react";
import {
  environmentSessionStatesAtom,
  readEnvironmentScope,
  useEnvironmentScope,
} from "~/state/session";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { appAtomRegistry } from "~/rpc/atomRegistry";

const CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE = "[CLIENT_SETTINGS]";

type UnifiedSettingsPatch = ServerSettingsPatch & ClientSettingsPatch;

const clientSettingsListeners = new Set<() => void>();
const clientSettingsHydrationListeners = new Set<() => void>();
type ClientSettingsHydrationStatus = "pending" | "ready" | "failed" | "retrying";
let clientSettingsSnapshot = DEFAULT_CLIENT_SETTINGS;
let clientSettingsHydrationStatus: ClientSettingsHydrationStatus = "pending";
let clientSettingsHydrationPromise: Promise<void> | null = null;
let clientSettingsHydrationGeneration = 0;
let clientSettingsPersistenceQueue: Promise<void> = Promise.resolve();
const queuedClientSettingsPatches: Array<{
  patch: ClientSettingsPatch;
  persist: typeof defaultClientSettingsPersistence;
  saved: Promise<void>;
}> = [];
let deferredClientSettingsPatchCount = 0;
let unsubscribeOtherTabClientSettings: (() => void) | null = null;

function emitClientSettingsChange() {
  for (const listener of clientSettingsListeners) {
    listener();
  }
}

function emitClientSettingsHydrationChange() {
  for (const listener of clientSettingsHydrationListeners) {
    listener();
  }
}

function getClientSettingsSnapshot(): ClientSettings {
  return clientSettingsSnapshot;
}

function replaceClientSettingsSnapshot(settings: ClientSettings): void {
  clientSettingsSnapshot = settings;
  emitClientSettingsChange();
}

function setClientSettingsHydrationStatus(nextStatus: ClientSettingsHydrationStatus): void {
  if (clientSettingsHydrationStatus === nextStatus) {
    return;
  }
  clientSettingsHydrationStatus = nextStatus;
  emitClientSettingsHydrationChange();
}

export function subscribeClientSettings(listener: () => void): () => void {
  clientSettingsListeners.add(listener);
  void hydrateClientSettings().catch(() => undefined);
  return () => {
    clientSettingsListeners.delete(listener);
  };
}

export function getClientSettingsHydratedSnapshot(): boolean {
  return clientSettingsHydrationStatus === "ready";
}

function getClientSettingsHydrationStatusSnapshot(): ClientSettingsHydrationStatus {
  return clientSettingsHydrationStatus;
}

export function subscribeClientSettingsHydration(listener: () => void): () => void {
  clientSettingsHydrationListeners.add(listener);
  void hydrateClientSettings().catch(() => undefined);
  return () => {
    clientSettingsHydrationListeners.delete(listener);
  };
}

async function hydrateClientSettings(): Promise<void> {
  if (clientSettingsHydrationStatus === "ready") {
    return;
  }
  if (clientSettingsHydrationPromise) {
    return clientSettingsHydrationPromise;
  }

  const hydrationGeneration = clientSettingsHydrationGeneration;
  setClientSettingsHydrationStatus(
    clientSettingsHydrationStatus === "failed" || clientSettingsHydrationStatus === "retrying"
      ? "retrying"
      : "pending",
  );
  const nextHydration = (async () => {
    try {
      const persistedSettings = await ensureLocalApi().persistence.getClientSettings();
      if (hydrationGeneration !== clientSettingsHydrationGeneration) {
        return;
      }
      if (persistedSettings) {
        replaceClientSettingsSnapshot({ ...DEFAULT_CLIENT_SETTINGS, ...persistedSettings });
      }
      unsubscribeOtherTabClientSettings ??= subscribeBrowserClientSettingsWrites(
        refreshClientSettingsFromOtherTab,
      );
      setClientSettingsHydrationStatus("ready");
    } catch (error) {
      if (hydrationGeneration === clientSettingsHydrationGeneration) {
        setClientSettingsHydrationStatus("failed");
      }
      console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} hydrate failed`, {
        operation: "hydrate",
        ...safeErrorLogAttributes(error),
      });
      throw error;
    }
  })();

  const hydrationPromise = nextHydration.finally(() => {
    if (clientSettingsHydrationPromise === hydrationPromise) {
      clientSettingsHydrationPromise = null;
    }
  });
  clientSettingsHydrationPromise = hydrationPromise;

  return clientSettingsHydrationPromise;
}

// A refresh or update may finish after the user has already edited the same settings.
function publishPersistedClientSettings(settings: ClientSettings): void {
  const next = queuedClientSettingsPatches.length === 0 ? settings : { ...settings };
  for (const { patch } of queuedClientSettingsPatches) Object.assign(next, patch);
  replaceClientSettingsSnapshot(next);
}

function refreshClientSettingsFromOtherTab(): void {
  void enqueueClientSettingsPersistence(async () => {
    const persistedSettings = await ensureLocalApi().persistence.getClientSettings();
    if (persistedSettings) {
      publishPersistedClientSettings({ ...DEFAULT_CLIENT_SETTINGS, ...persistedSettings });
    }
  }).catch((error) => {
    console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} refresh failed`, {
      operation: "refresh",
      ...safeErrorLogAttributes(error),
    });
  });
}

const defaultClientSettingsPersistence = (settings: ClientSettings): Promise<void> =>
  ensureLocalApi().persistence.setClientSettings(settings);

function enqueueClientSettingsPersistence<A>(work: () => Promise<A>): Promise<A> {
  const result = clientSettingsPersistenceQueue.then(work);
  clientSettingsPersistenceQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export function persistClientSettingsPatch(
  patch: ClientSettingsPatch,
  persist: (settings: ClientSettings) => Promise<void> = defaultClientSettingsPersistence,
): Promise<void> {
  // Patches queued before hydration must publish before newer optimistic patches.
  const deferPatch =
    clientSettingsHydrationStatus !== "ready" || deferredClientSettingsPatchCount > 0;
  const last = queuedClientSettingsPatches.at(-1);
  if (deferPatch) {
    deferredClientSettingsPatchCount += 1;
  } else if (last?.saved === clientSettingsPersistenceQueue && last.persist === persist) {
    // Combine only adjacent patches whose save hasn't started. Show every input immediately.
    last.patch = { ...last.patch, ...patch };
    replaceClientSettingsSnapshot({ ...getClientSettingsSnapshot(), ...patch });
    return last.saved;
  }
  const saved = enqueueClientSettingsPersistence(async () => {
    if (deferPatch) {
      try {
        if (clientSettingsHydrationStatus !== "ready") {
          await hydrateClientSettings();
        }
      } finally {
        deferredClientSettingsPatchCount -= 1;
      }
      replaceClientSettingsSnapshot({ ...getClientSettingsSnapshot(), ...patch });
    } else {
      queuedClientSettingsPatches.shift();
    }
    await persist(getClientSettingsSnapshot());
  }).catch((error) => {
    console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} persist failed`, {
      operation: "persist",
      ...safeErrorLogAttributes(error),
    });
  });
  if (!deferPatch) {
    queuedClientSettingsPatches.push({ patch, persist, saved: clientSettingsPersistenceQueue });
    replaceClientSettingsSnapshot({ ...getClientSettingsSnapshot(), ...patch });
  }
  return saved;
}

/** Reapply to newer snapshots after pending writes to avoid losing concurrent changes. */
export async function persistClientSettingsUpdate(
  update: (current: ClientSettings) => ClientSettings,
  persist: (settings: ClientSettings) => Promise<void> = defaultClientSettingsPersistence,
): Promise<ClientSettings> {
  return enqueueClientSettingsPersistence(async () => {
    if (clientSettingsHydrationStatus !== "ready") {
      await hydrateClientSettings();
    }
    for (;;) {
      const current = getClientSettingsSnapshot();
      const next = update(current);
      await persist(next);
      if (getClientSettingsSnapshot() === current) {
        publishPersistedClientSettings(next);
        return next;
      }
    }
  });
}

const SERVER_SETTINGS_KEYS = new Set<string>(Struct.keys(ServerSettings.fields));

function splitPatch(patch: UnifiedSettingsPatch): {
  serverPatch: ServerSettingsPatch;
  clientPatch: ClientSettingsPatch;
} {
  const serverPatch: Record<string, unknown> = {};
  const clientPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (SERVER_SETTINGS_KEYS.has(key)) {
      serverPatch[key] = value;
    } else {
      clientPatch[key] = value;
    }
  }
  return {
    serverPatch: serverPatch as ServerSettingsPatch,
    clientPatch: clientPatch as ClientSettingsPatch,
  };
}

export function getClientSettings(): ClientSettings {
  return getClientSettingsSnapshot();
}

export function isClientSettingsHydrated(): boolean {
  return getClientSettingsHydratedSnapshot();
}

/** Failed reads reject and remain retryable so defaults cannot overwrite saved preferences. */
export function ensureClientSettingsHydrated(): Promise<void> {
  return hydrateClientSettings();
}

export function useClientSettingsHydrated(): boolean {
  return useSyncExternalStore(
    subscribeClientSettingsHydration,
    getClientSettingsHydratedSnapshot,
    () => false,
  );
}

export function useClientSettingsHydrationStatus(): ClientSettingsHydrationStatus {
  return useSyncExternalStore(
    subscribeClientSettingsHydration,
    getClientSettingsHydrationStatusSnapshot,
    () => "pending",
  );
}

const getDefaultClientSettings = () => DEFAULT_CLIENT_SETTINGS;
const selectWholeClientSettings = (settings: ClientSettings) => settings;

/** Structurally equal selections retain their reference and skip rendering. */
export function useClientSettings<T = ClientSettings>(
  selector?: (settings: ClientSettings) => T,
): T {
  return useSyncExternalStoreWithSelector(
    subscribeClientSettings,
    getClientSettingsSnapshot,
    getDefaultClientSettings,
    selector ?? (selectWholeClientSettings as (settings: ClientSettings) => T),
    Equal.equals,
  );
}

export function mergeEnvironmentSettings(
  serverSettings: ServerSettings,
  clientSettings: ClientSettings,
): UnifiedSettings {
  // Older untyped adapters can return retired client keys; server values must win.
  return {
    ...clientSettings,
    ...serverSettings,
    ...resolveModelPreferences(serverSettings, clientSettings),
  };
}

const selectLegacyModelPreferences = (settings: ClientSettings) => ({
  favorites: settings.favorites,
  providerModelPreferences: settings.providerModelPreferences,
});

// Servers that predate `migrateModelPreferences` drop it and keep reporting null favorites.
const attemptedMigrationGenerations = new Map<EnvironmentId, number>();

const modelPreferencesMigrationTargetsAtom = Atom.make((get) =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()].flatMap((environmentId) => {
    const generation = Option.match(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
      {
        onNone: () => null,
        onSome: (connection) => (connection.phase === "connected" ? connection.generation : null),
      },
    );
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    return generation === null || settings === null
      ? []
      : [{ environmentId, generation, settings }];
  }),
).pipe(Atom.withLabel("web-model-preferences-migration-targets"));

function migrateModelPreferences(): void {
  if (clientSettingsHydrationStatus !== "ready") return;
  for (const { environmentId, generation, settings } of appAtomRegistry.get(
    modelPreferencesMigrationTargetsAtom,
  )) {
    if (attemptedMigrationGenerations.get(environmentId) === generation) continue;
    const patch = modelPreferencesMigrationPatch(settings, clientSettingsSnapshot);
    if (!patch) continue;
    attemptedMigrationGenerations.set(environmentId, generation);
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      { reportFailure: false },
    );
  }
}

/** Moves this client's legacy model preferences onto each server, once per connection. */
export function startModelPreferencesMigration(): () => void {
  const unsubscribes = [
    appAtomRegistry.subscribe(modelPreferencesMigrationTargetsAtom, migrateModelPreferences),
    subscribeClientSettings(migrateModelPreferences),
    subscribeClientSettingsHydration(migrateModelPreferences),
  ];
  migrateModelPreferences();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

export function useMergedSettings<T = UnifiedSettings>(
  serverSettings: ServerSettings,
  selector?: (settings: UnifiedSettings) => T,
): T {
  return useClientSettings((clientSettings) => {
    const merged = mergeEnvironmentSettings(serverSettings, clientSettings);
    return selector ? selector(merged) : (merged as T);
  });
}

function resolveEnvironmentIdentificationMode(input: {
  mode: EnvironmentIdentificationMode;
  settingsHydrated: boolean;
  paletteThemeActive?: boolean;
  paletteThemeAllowsArtwork?: boolean;
}): EnvironmentIdentificationMode {
  if (!input.settingsHydrated) return "none";
  const isArtwork = input.mode !== "pill" && input.mode !== "none";
  return input.paletteThemeActive && !input.paletteThemeAllowsArtwork && isArtwork
    ? "pill"
    : input.mode;
}

export function useEnvironmentIdentificationMode(): EnvironmentIdentificationMode {
  const settingsHydrated = useClientSettingsHydrated();
  const mode = useClientSettings((settings) => settings.environmentIdentificationMode);
  const { resolvedTheme, theme, themeHalves } = useTheme();
  const previewSidebarArtwork = useSyncExternalStore(
    subscribeToThemePreview,
    getThemePreviewSidebarArtwork,
    () => null,
  );
  const activeTheme = resolveThemeHalf(theme, themeHalves, resolvedTheme);
  const activeThemeDefinition = getThemeDefinition(activeTheme);
  return resolveEnvironmentIdentificationMode({
    mode,
    settingsHydrated,
    paletteThemeActive: previewSidebarArtwork !== null || activeThemeDefinition !== null,
    paletteThemeAllowsArtwork: previewSidebarArtwork ?? themeAllowsSidebarArtwork(activeTheme),
  });
}

export async function prepareModelPreferencesPatch(
  settings: ServerSettings,
  patch: ServerSettingsPatch,
): Promise<ServerSettingsPatch> {
  if (settings.favorites === null || settings.providerModelPreferences === null) {
    await ensureClientSettingsHydrated();
  }
  return { ...modelPreferencesMigrationPatch(settings, getClientSettings()), ...patch };
}

export function useUpdateEnvironmentModelPreferences(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const settings = useAtomValue(
    environmentId ? serverEnvironment.settingsValueAtom(environmentId) : noEnvironmentSettingsAtom,
  );
  const save = useAtomCommand(serverEnvironment.updateSettings, "model preferences update");
  const shareProviderWrite = useShareProviderWrite(environmentId);
  return async (patch: ServerSettingsPatch) => {
    if (!environmentId || !settings) return;
    shareProviderWrite(patch);
    let prepared: ServerSettingsPatch;
    try {
      prepared = await prepareModelPreferencesPatch(settings, patch);
    } catch {
      toastManager.add({
        type: "error",
        title: m(msg("Model preferences not saved")),
        description: m(msg("Could not load saved model preferences. Try again.")),
      });
      return;
    }
    const result = await save({ environmentId, input: { patch: prepared } });
    if (AsyncResult.isFailure(result) && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: m(msg("Model preferences not saved")),
        description:
          error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : undefined,
      });
    }
    return result;
  };
}

const noEnvironmentSettingsAtom = Atom.make<ServerSettings | null>(null);

const favoriteWrites = createModelFavoriteWrites();
const subscribeToNothing = () => () => {};

/**
 * A picker's favorites and the star toggle. A toggle sends the desired state, so two clients
 * adding a favorite do not cancel each other, and shows before the environment reports it.
 * A picker mounted ahead of its opening (`preparing`) does not follow other pickers' stars.
 */
export function useEnvironmentModelFavorites(
  environmentId: EnvironmentId | null,
  preparing = false,
) {
  const m = useMessages();
  const registry = use(RegistryContext);
  const settingsAtom = environmentId
    ? serverEnvironment.settingsValueAtom(environmentId)
    : noEnvironmentSettingsAtom;
  const settings = useAtomValue(settingsAtom);
  const legacy = useClientSettings(selectLegacyModelPreferences);
  const shown = useSyncExternalStore(
    preparing ? subscribeToNothing : favoriteWrites.subscribe,
    favoriteWrites.read,
    favoriteWrites.read,
  );
  const send = useAtomCommand(serverEnvironment.updateSettings, "model preferences update");
  const toggle = async (provider: ProviderInstanceId, model: string) => {
    if (!environmentId) return;
    const settings = registry.get(settingsAtom);
    if (!settings) return;
    if (settings.favorites === null) {
      try {
        await ensureClientSettingsHydrated();
      } catch {
        toastManager.add({
          type: "error",
          title: m(msg("Favorites not saved")),
          description: m(msg("Could not load saved model preferences. Try again.")),
        });
        return;
      }
    }
    const currentSettings = registry.get(settingsAtom) ?? settings;
    const favorite = !shownModelFavorites(
      favoriteWrites.read(),
      environmentId,
      currentSettings,
      getClientSettings(),
    ).some((entry) => entry.provider === provider && entry.model === model);
    const failed = await favoriteWrites.save({
      environmentId,
      registry,
      settings: settingsAtom,
      sessions: environmentCatalog.sessionGenerationAtom(environmentId),
      patch: {
        // Shown too: the first write claims the list with the favorites this client kept.
        ...modelPreferencesMigrationPatch(currentSettings, getClientSettings()),
        setModelFavorites: [{ provider, model, favorite }],
      },
      send: (patch) => send({ environmentId, input: { patch } }),
    });
    if (failed && !isAtomCommandInterrupted(failed)) {
      const error = squashAtomCommandFailure(failed);
      toastManager.add({
        type: "error",
        title: m(msg("Model preferences not saved")),
        description:
          error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : undefined,
      });
    }
  };
  return {
    favorites: shownModelFavorites(
      shown,
      environmentId,
      settings ?? DEFAULT_SERVER_SETTINGS,
      legacy,
    ),
    toggle,
  };
}

export function readEnvironmentSettings(environmentId: EnvironmentId): UnifiedSettings {
  const serverSettings =
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)) ??
    DEFAULT_SERVER_SETTINGS;
  return mergeEnvironmentSettings(serverSettings, getClientSettings());
}

export function useEnvironmentSettings<T = UnifiedSettings>(
  environmentId: EnvironmentId,
  selector?: (settings: UnifiedSettings) => T,
): T {
  const serverSettings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  return useMergedSettings(serverSettings ?? DEFAULT_SERVER_SETTINGS, selector);
}

/** Onboarding keeps a machine's first setup on that machine; settings share edits with the others. */
export function usePersistEnvironmentProviderInstanceMutation(
  environmentId: EnvironmentId,
  options?: { readonly shared?: boolean },
) {
  const mutateProviderInstance = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
  });
  const shareProviderWrite = useShareProviderWrite(environmentId);
  return (providerInstanceMutation: ProviderInstanceMutation, patch: ServerSettingsPatch = {}) => {
    if (options?.shared) shareProviderWrite(patch, providerInstanceMutation);
    return mutateProviderInstance({
      environmentId,
      input: { patch, providerInstanceMutation },
    });
  };
}

const SHARED_MODEL_PREFERENCE_KEYS = [
  "setModelFavorites",
  "setModelsHidden",
  "setProviderModelOrder",
] as const satisfies ReadonlyArray<keyof ServerSettingsPatch>;

/** Copies a provider, hub or model preference change to the other connected machines. */
function useShareProviderWrite(environmentId: EnvironmentId | null) {
  const { environments } = useEnvironments();
  const targetIds = useSharedSettingsSyncTargetIds();
  const persist = useAtomCommand(serverEnvironment.updateSettings, {
    label: "shared provider settings update",
    reportFailure: false,
  });
  return (patch: ServerSettingsPatch, mutation?: ProviderInstanceMutation) => {
    const source = environments.find((candidate) => candidate.environmentId === environmentId)
      ?.serverConfig?.settings;
    if (!source) return;
    for (const targetId of targetIds) {
      if (targetId === environmentId) continue;
      const target = environments.find((candidate) => candidate.environmentId === targetId);
      const settings = target?.serverConfig?.settings;
      if (!target || !settings) continue;
      const providerInstanceMutation =
        mutation === undefined ? null : shareProviderInstanceMutation(mutation, source, settings);
      const sharedPatch = shareProviderSettingsPatch(patch, source, settings);
      if (providerInstanceMutation === null && Object.keys(sharedPatch).length === 0) continue;
      const scopes = requiredScopesForServerSettingsPatch(
        providerInstanceMutation === null ? sharedPatch : { ...sharedPatch, providerInstances: {} },
      );
      if (!scopes.every((scope) => readEnvironmentScope(targetId, scope))) continue;
      void (async () => {
        const result = await persist({
          environmentId: targetId,
          input: {
            patch: SHARED_MODEL_PREFERENCE_KEYS.some((key) => key in sharedPatch)
              ? await prepareModelPreferencesPatch(settings, sharedPatch)
              : sharedPatch,
            ...(providerInstanceMutation === null ? {} : { providerInstanceMutation }),
          },
        });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add({
            type: "error",
            title: `Not copied to ${target.label}`,
            description: error instanceof Error ? error.message : "The save failed.",
          });
        }
      })().catch(() => {
        toastManager.add({
          type: "error",
          title: `Not copied to ${target.label}`,
          description: "Could not load its saved model preferences. Try again.",
        });
      });
    }
  };
}

const PROVIDER_SETTINGS_SETTLE_MS = 5_000;

/**
 * Keeps provider and hub settings equal on every connected machine. This device's own machine
 * wins where both set a value; hub login profiles only one machine has reach the others.
 */
export function useProviderSettingsAutoSync() {
  const { environments } = useEnvironments();
  const primaryId = usePrimaryEnvironment()?.environmentId ?? null;
  const targetIds = useSharedSettingsSyncTargetIds();
  const persist = useAtomCommand(serverEnvironment.updateSettings, {
    label: "provider settings sync",
    reportFailure: false,
  });
  // Last writes sent per machine, so one in flight or failed is not sent again.
  const sent = useRef(new Map<EnvironmentId, string>());
  const settingsOf = (environmentId: EnvironmentId) =>
    environments.find((candidate) => candidate.environmentId === environmentId)?.serverConfig
      ?.settings;
  const source = primaryId && targetIds.includes(primaryId) ? settingsOf(primaryId) : undefined;
  const writes: {
    environmentId: EnvironmentId;
    inputs: { patch: ServerSettingsPatch; providerInstanceMutation?: ProviderInstanceMutation }[];
  }[] = [];
  if (primaryId && source) {
    const targets = targetIds.flatMap((targetId) => {
      const settings = settingsOf(targetId);
      return targetId !== primaryId &&
        settings &&
        readEnvironmentScope(targetId, AuthProvidersManageScope)
        ? [{ targetId, settings }]
        : [];
    });
    const hubs = { ...source.usageLimitSources };
    for (const { settings } of targets) {
      Object.assign(
        hubs,
        providerSettingsBackfill({ ...source, usageLimitSources: hubs }, settings)
          .usageLimitSources,
      );
    }
    const merged: ServerSettings = { ...source, usageLimitSources: hubs };
    const backfill = providerSettingsBackfill(source, merged);
    if (
      Object.keys(backfill).length > 0 &&
      requiredScopesForServerSettingsPatch(backfill).every((scope) =>
        readEnvironmentScope(primaryId, scope),
      )
    ) {
      writes.push({ environmentId: primaryId, inputs: [{ patch: backfill }] });
    }
    for (const { targetId, settings } of targets) {
      const sync = providerSettingsSync(merged, settings);
      if (providerSettingsInSync(sync)) continue;
      writes.push({
        environmentId: targetId,
        inputs: [
          ...sync.mutations.map((providerInstanceMutation) => ({
            patch: {},
            providerInstanceMutation,
          })),
          ...(Object.keys(sync.patch).length > 0 ? [{ patch: sync.patch }] : []),
        ],
      });
    }
  }
  const send = useEffectEvent(() => {
    const unsynced = new Set(writes.map((write) => write.environmentId));
    for (const environmentId of sent.current.keys()) {
      if (!unsynced.has(environmentId)) sent.current.delete(environmentId);
    }
    for (const { environmentId, inputs } of writes) {
      const signature = JSON.stringify(inputs);
      if (sent.current.get(environmentId) === signature) continue;
      sent.current.set(environmentId, signature);
      void (async () => {
        for (const input of inputs) {
          const result = await persist({ environmentId, input });
          if (result._tag === "Success") continue;
          if (!isAtomCommandInterrupted(result)) {
            const label =
              environments.find((candidate) => candidate.environmentId === environmentId)?.label ??
              environmentId;
            const error = squashAtomCommandFailure(result);
            toastManager.add({
              type: "error",
              title: `Provider settings not shared with ${label}`,
              description: error instanceof Error ? error.message : "The save failed.",
            });
          }
          return;
        }
      })();
    }
  });
  const pending = writes.length > 0 ? JSON.stringify(writes) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes other machines' server settings
  useEffect(() => {
    if (pending === null) {
      sent.current.clear();
      return;
    }
    // An edit reaches each machine separately; waiting lets a removal land everywhere before a
    // machine that still has the old value is read as the one to copy from.
    const timer = setTimeout(send, PROVIDER_SETTINGS_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [pending]);
}

export function usePrimarySettings<T = UnifiedSettings>(
  selector?: (settings: UnifiedSettings) => T,
): T {
  const settings = useAtomValue(primaryServerSettingsAtom);
  return useMergedSettings(settings, selector);
}

export const PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE = msg(
  "This setting is saved on a server, and the hosted app is not anchored to one. Change it from the desktop app or from the server's own address.",
);

/** Hosted clients have no primary: usePrimarySettings reads defaults and cannot write. */
export function usePrimarySettingsAvailable(): boolean {
  const primaryEnvironment = usePrimaryEnvironment();
  return primaryEnvironment !== null || !isHostedStaticApp();
}

function useSharedSettingsSyncTargetIds(): ReadonlyArray<EnvironmentId> {
  const { environments } = useEnvironments();
  const targetIds = environments
    .filter(supportsSharedSettingsSync)
    .map(({ environmentId }) => environmentId);
  const results = useAtomValue(environmentSessionStatesAtom(environmentIdsKey(targetIds)));
  return targetIds.flatMap((environmentId, index) => {
    const result = results[index]!;
    const session = result._tag === "Failure" ? null : AsyncResult.getOrElse(result, () => null);
    return session !== null && sessionGrantsScope(session, AuthSettingsWriteScope)
      ? [environmentId]
      : [];
  });
}

function deniedSettingsDescription(environmentLabel: string | null | undefined, m: M): string {
  return environmentLabel == null
    ? m(msg("This connection lacks permission to change settings on the selected environment."))
    : m(
        msg`This connection lacks permission to change settings on ${{ environments: environmentLabel }}.`,
      );
}

function useUpdateSettingsTarget(environmentId: EnvironmentId | null) {
  const m = useMessages();
  useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const persist = useAtomCommand(serverEnvironment.updateSettings, {
    label: "server settings update",
    reportFailure: false,
  });
  const { environments } = useEnvironments();
  const persistServerSettings = async (
    request: Parameters<typeof persist>[0],
    onFailed?: () => void,
  ) => {
    const result = await persist(request);
    if (result._tag === "Failure") onFailed?.();
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const label =
        environments.find((environment) => environment.environmentId === request.environmentId)
          ?.label ?? request.environmentId;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: m(msg("Setting not saved")),
        description: m(
          msg`Could not save on ${{ label }}: ${{
            error:
              (error instanceof Error ? thrownErrorMessage(error, m) : null) ??
              m(msg("The save failed. Try reconnecting and saving again.")),
          }}`,
        ),
      });
    }
    return result;
  };
  const shareProviderWrite = useShareProviderWrite(environmentId);
  const updateSettings = (
    patch: UnifiedSettingsPatch,
    options?: { readonly onFailed?: () => void; readonly onSaved?: () => void },
  ) => {
    const { serverPatch, clientPatch } = splitPatch(patch);

    const canWriteServerPatch =
      environmentId === null ||
      requiredScopesForServerSettingsPatch(serverPatch).every((scope) =>
        readEnvironmentScope(environmentId, scope),
      );
    if (Object.keys(serverPatch).length > 0 && !canWriteServerPatch) {
      options?.onFailed?.();
      toastManager.add({
        type: "warning",
        title: m(msg("Setting not saved")),
        description: deniedSettingsDescription(
          environments.find((target) => target.environmentId === environmentId)?.label,
          m,
        ),
      });
    }
    if (Object.keys(serverPatch).length > 0 && canWriteServerPatch) {
      if (environmentId) {
        shareProviderWrite(serverPatch);
        void persistServerSettings(
          { environmentId, input: { patch: serverPatch } },
          options?.onFailed,
        ).then((result) => {
          if (result._tag === "Success") options?.onSaved?.();
        });
      } else {
        // Dropping the write silently leaves the control looking saved.
        options?.onFailed?.();
        toastManager.add({
          type: "warning",
          title: m(msg("Setting not saved")),
          description: m(PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE),
        });
      }
    }
    if (Object.keys(clientPatch).length > 0) {
      void persistClientSettingsPatch(clientPatch);
    }
  };

  return updateSettings;
}

export function useUpdateEnvironmentSettings(environmentId: EnvironmentId | null) {
  return useUpdateSettingsTarget(environmentId);
}

export function useUpdatePrimarySettings() {
  return useUpdateSettingsTarget(usePrimaryEnvironment()?.environmentId ?? null);
}

export function updateClientSettings(patch: ClientSettingsPatch): Promise<void> {
  return persistClientSettingsPatch(patch);
}

export function __resetClientSettingsPersistenceForTests(): void {
  clientSettingsHydrationGeneration += 1;
  clientSettingsSnapshot = DEFAULT_CLIENT_SETTINGS;
  clientSettingsHydrationStatus = "pending";
  clientSettingsHydrationPromise = null;
  clientSettingsPersistenceQueue = Promise.resolve();
  queuedClientSettingsPatches.length = 0;
  deferredClientSettingsPatchCount = 0;
  unsubscribeOtherTabClientSettings?.();
  unsubscribeOtherTabClientSettings = null;
  clientSettingsListeners.clear();
  clientSettingsHydrationListeners.clear();
}

export function __setClientSettingsForTests(settings: ClientSettings): void {
  clientSettingsHydrationGeneration += 1;
  clientSettingsSnapshot = settings;
  clientSettingsHydrationStatus = "ready";
  clientSettingsHydrationPromise = null;
}
