import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { SharedDraft, SharedDraftEvent } from "@t3tools/contracts/sharedDraft";
import * as Stream from "effect/Stream";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export interface SharedDraftsState {
  readonly storeId: string;
  readonly drafts: ReadonlyMap<string, SharedDraft>;
}

function applySharedDraftEvent(
  state: SharedDraftsState,
  event: SharedDraftEvent,
): SharedDraftsState {
  switch (event.type) {
    case "snapshot":
      return {
        storeId: event.storeId,
        drafts: new Map(event.drafts.map((draft) => [draft.id, draft])),
      };
    case "saved": {
      const known = state.drafts.get(event.draft.id);
      if (known && known.revision >= event.draft.revision) return state;
      return { ...state, drafts: new Map(state.drafts).set(event.draft.id, event.draft) };
    }
    case "removed": {
      const drafts = new Map(state.drafts);
      drafts.delete(event.id);
      return { ...state, drafts };
    }
  }
}

export function createSharedDraftEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const concurrency = {
    mode: "serial" as const,
    key: ({
      environmentId,
      input,
    }: {
      readonly environmentId: string;
      readonly input: { readonly id: string };
    }) => `${environmentId}:${input.id}`,
  };
  return {
    live: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:shared-drafts:live",
      tag: WS_METHODS.sharedDraftsSubscribe,
      transform: (stream) =>
        stream.pipe(
          Stream.mapAccum(
            (): SharedDraftsState => ({ storeId: "", drafts: new Map() }),
            (state, event) => {
              const next = applySharedDraftEvent(state, event);
              return [next, [next]] as const;
            },
          ),
        ),
    }),
    save: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shared-drafts:save",
      tag: WS_METHODS.sharedDraftsSave,
      concurrency,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:shared-drafts:remove",
      tag: WS_METHODS.sharedDraftsRemove,
      concurrency,
    }),
  };
}
