import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { keepReplyMediaCopy, shownMediaPaths } from "../assets/ReplyMediaCopies.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";

/** Keeps a copy of each host file a finished reply shows or its agent read (`ReplyMediaCopies.ts`). */
export const start = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  yield* forkParked(
    Stream.runForEach(engine.streamDomainEvents, (event) =>
      event.type !== "turn-item.updated"
        ? Effect.void
        : Effect.forEach(
            new Set(shownMediaPaths(event.payload)),
            (filePath) =>
              keepReplyMediaCopy(event.threadId, filePath).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("keeping a copy of a reply's media failed", {
                    threadId: event.threadId,
                    filePath,
                    cause,
                  }),
                ),
              ),
            { discard: true },
          ),
    ).pipe(
      Effect.catchCause((cause) => Effect.logWarning("reply media event stream failed", { cause })),
    ),
  );
});
