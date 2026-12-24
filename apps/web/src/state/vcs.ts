import {
  createVcsActionManager,
  createVcsEnvironmentAtoms,
  createVcsStatusRevalidationAtomFamily,
} from "@t3tools/client-runtime/state/vcs";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { subscribeDocumentReturn } from "../lib/documentActivity";

const vcs = createVcsEnvironmentAtoms(connectionAtomRuntime);
const statusWithEquality = Atom.family((status: ReturnType<typeof vcs.status>) =>
  Atom.withEquality(
    status,
    (previous, next) =>
      Object.is(previous, next) ||
      (AsyncResult.isSuccess(previous) &&
        AsyncResult.isSuccess(next) &&
        previous.waiting === next.waiting &&
        Equal.equals(previous.value, next.value)),
  ),
);

export const vcsEnvironment = {
  ...vcs,
  status: (target: Parameters<typeof vcs.status>[0]) => statusWithEquality(vcs.status(target)),
};
/** One answer, for a send that can't wait on the ref list's live query, which never settles. */
export const listVcsRefsOnce = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:vcs:list-refs-once",
  tag: WS_METHODS.vcsListRefs,
});
export const vcsActionManager = createVcsActionManager(connectionAtomRuntime);

/** Only what a chat view reads, so changing file counts don't re-render it on every edit. */
export const chatGitStatusAtom = Atom.family((status: ReturnType<typeof vcsEnvironment.status>) =>
  Atom.map(status, (result) => {
    const data = AsyncResult.getOrElse(result, () => null);
    if (data === null) return null;
    const { isRepo, refName, headSha, hasWorkingTreeChanges, pr } = data;
    return { isRepo, refName, headSha, hasWorkingTreeChanges, pr };
  }).pipe(Atom.withEquality(Equal.equals)),
);
export const NO_CHAT_GIT_STATUS_ATOM: ReturnType<typeof chatGitStatusAtom> = Atom.make(null);

/**
 * Refreshes a checkout's status when the user comes back to the window, where
 * edits made in another app or terminal may be waiting.
 */
export const vcsStatusRevalidation = createVcsStatusRevalidationAtomFamily({
  refreshStatus: vcsEnvironment.refreshStatus,
  makeInput: (cwd) => ({ cwd, omitResult: true }),
  subscribeWake: subscribeDocumentReturn,
  wakeDebounceMs: 250,
});

export const vcsBranchRevalidation = createVcsStatusRevalidationAtomFamily({
  refreshStatus: vcsEnvironment.refreshBranch,
  subscribeWake: subscribeDocumentReturn,
  wakeDebounceMs: 250,
});
