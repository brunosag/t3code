import { createSharedDraftEnvironmentAtoms } from "@t3tools/client-runtime/state/shared-drafts";

import { connectionAtomRuntime } from "../connection/runtime";

export const sharedDraftEnvironment = createSharedDraftEnvironmentAtoms(connectionAtomRuntime);
