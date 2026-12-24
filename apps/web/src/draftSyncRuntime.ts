import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { resolveAssetUrl } from "./assets/assetUrls";
import { beforeComposerDraftsEnvironmentClears } from "./composerDraftStore";
import { createDraftSync, type DraftSyncPort } from "./draftSync";
import { getClientSettings } from "./hooks/useSettings";
import { randomUUID } from "./lib/utils";
import { assetEnvironment } from "./state/assets";
import { readProject } from "./state/entities";
import { environmentServerConfigsAtom } from "./state/server";
import { readEnvironmentScope, readPreparedConnection } from "./state/session";
import { sharedDraftEnvironment } from "./state/sharedDrafts";
import { DEFAULT_INTERACTION_MODE } from "./types";

const CLIENT_ID_KEY = "t3code:draft-sync-client:v1";

function readClientId(): string {
  try {
    const stored = window.localStorage.getItem(CLIENT_ID_KEY);
    if (stored) return stored;
    const created = randomUUID();
    window.localStorage.setItem(CLIENT_ID_KEY, created);
    return created;
  } catch {
    return randomUUID();
  }
}

/** Shares unsent drafts with the user's other devices through each server that keeps them. */
export function startDraftSync(registry: AtomRegistry.AtomRegistry): void {
  const quiet = { reportFailure: false } as const;
  const watching = new Map<EnvironmentId, () => void>();
  const liveAtom = (environmentId: EnvironmentId) =>
    sharedDraftEnvironment.live({ environmentId, input: {} });

  const port: DraftSyncPort = {
    clientId: readClientId(),
    storage: {
      getItem: (key) => window.localStorage.getItem(key),
      setItem: (key, value) => window.localStorage.setItem(key, value),
    },
    remote: (environmentId) =>
      watching.has(environmentId) &&
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
        ? AsyncResult.getOrElse(registry.get(liveAtom(environmentId)), () => null)
        : null,
    save: async (environmentId, input) => {
      const result = await runAtomCommand(
        registry,
        sharedDraftEnvironment.save,
        { environmentId, input },
        quiet,
      );
      return result._tag === "Success" ? result.value : null;
    },
    remove: async (environmentId, input) => {
      const result = await runAtomCommand(
        registry,
        sharedDraftEnvironment.remove,
        { environmentId, input },
        quiet,
      );
      return result._tag === "Success" ? result.value : null;
    },
    loadImage: async (environmentId, attachment) => {
      const minted = await executeAtomQuery(
        registry,
        assetEnvironment.createUrl({
          environmentId,
          input: {
            resource: {
              _tag: "attachment",
              attachmentId: attachment.id,
              fileName: attachment.name,
              mimeType: attachment.mimeType,
            },
          },
        }),
        { ...quiet, refresh: true },
      );
      const connection = readPreparedConnection(environmentId);
      if (minted._tag !== "Success" || !connection) return null;
      const url = resolveAssetUrl(connection.httpBaseUrl, minted.value.relativeUrl);
      if (url === null) return null;
      const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) return null;
      return new File([await response.blob()], attachment.name, { type: attachment.mimeType });
    },
    newSession: (environmentId, _draft, { projectId, createdAt }) => {
      const ref = { environmentId, projectId };
      const project = readProject(ref);
      const config: ServerConfig | undefined = registry
        .get(environmentServerConfigsAtom)
        .get(environmentId);
      const settings =
        config && resolveProjectSettings(config.settings, projectId, project ?? undefined).settings;
      const envMode = settings?.defaultThreadEnvMode ?? "local";
      return {
        threadId: ThreadId.make(randomUUID()),
        environmentId,
        projectId,
        logicalProjectKey: project
          ? deriveLogicalProjectKeyFromSettings(
              project,
              selectProjectGroupingSettings(getClientSettings()),
            )
          : scopedProjectKey(ref),
        environmentSelection: "manual",
        createdAt,
        runtimeMode: settings?.defaultRuntimeMode ?? "full-access",
        interactionMode: DEFAULT_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        envMode,
        startFromOrigin: envMode === "worktree" && settings?.newWorktreesStartFromOrigin === true,
        promotedTo: null,
      };
    },
  };
  const sync = createDraftSync(port);
  // The server keeps the drafts of a machine removed here.
  beforeComposerDraftsEnvironmentClears((environmentId) => {
    watching.get(environmentId)?.();
    watching.delete(environmentId);
    sync.forget(environmentId);
  });

  registry.subscribe(
    environmentServerConfigsAtom,
    (configs) => {
      for (const [environmentId, config] of configs) {
        if (watching.has(environmentId) || config.environment.capabilities.sharedDrafts !== true) {
          continue;
        }
        watching.set(environmentId, () => {});
        const stop = registry.subscribe(
          liveAtom(environmentId),
          () => void sync.refresh(environmentId),
          { immediate: true },
        );
        watching.set(environmentId, stop);
      }
      for (const [environmentId, stop] of watching) {
        if (configs.has(environmentId)) continue;
        watching.delete(environmentId);
        stop();
      }
    },
    { immediate: true },
  );
  window.addEventListener("pagehide", () => sync.flush());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") sync.flush();
  });
}
