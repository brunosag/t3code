// logind ignores sleep locks on lid close unless handle-lid-switch is also inhibited.
// Other platforms use a no-op layer.
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isBackgroundTurnItem,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";

const SYSTEMD_INHIBIT_ARGS = [
  "--what=sleep:handle-lid-switch",
  "--who=T3 Code",
  "--why=Agent work is running",
  "--mode=block",
  // `cat` reads the server's stdin pipe, so the lock also drops if the
  // server dies without running finalizers.
  "cat",
];

type ThreadActivity = Pick<
  OrchestrationV2ThreadShell,
  "id" | "activityRunStatus" | "pendingBackgroundTasks"
> &
  Partial<Pick<OrchestrationV2ThreadShell, "providerInstanceId">>;

/** Receives the provider instances of active threads whenever that set changes. */
type ActiveInstancesListener = (
  instanceIds: ReadonlySet<ProviderInstanceId>,
) => Effect.Effect<void>;

const isThreadActive = (thread: ThreadActivity | null) =>
  thread?.activityRunStatus != null ||
  // PR watches are passive server polling; provider Monitor tasks still own running processes.
  (thread?.pendingBackgroundTasks ?? []).some((task) => !isPullRequestWatchTask(task));

/**
 * Runs `holdLock` while at least one thread is active. Work and deletion
 * events re-read the thread through `getThreadShell`, so stale events cannot
 * pin the lock. `holdLock` should keep the lock until it is interrupted.
 */
export const run = Effect.fn("SleepInhibitor.run")(function* <E>(input: {
  readonly initialThreads: Iterable<ThreadActivity>;
  readonly events: Stream.Stream<OrchestrationV2DomainEvent, E>;
  readonly getThreadShell: (threadId: ThreadId) => Effect.Effect<ThreadActivity | null>;
  readonly holdLock: Effect.Effect<void, never, Scope.Scope>;
  readonly onActiveInstances?: ActiveInstancesListener;
}) {
  const activeThreads = new Map(
    Array.from(input.initialThreads)
      .filter(isThreadActive)
      .map((thread) => [thread.id, thread.providerInstanceId] as const),
  );
  let lock: Fiber.Fiber<void> | null = null;
  let reportedInstances: string | null = null;

  const sync = Effect.gen(function* () {
    if (input.onActiveInstances !== undefined) {
      const instances = new Set<ProviderInstanceId>();
      for (const instanceId of activeThreads.values()) {
        if (instanceId !== undefined) instances.add(instanceId);
      }
      const key = [...instances].sort().join("\n");
      if (key !== reportedInstances) {
        reportedInstances = key;
        yield* input.onActiveInstances(instances);
      }
    }
    if (activeThreads.size > 0 && lock === null) {
      lock = yield* Effect.forkScoped(Effect.scoped(input.holdLock), {
        startImmediately: true,
      });
    } else if (activeThreads.size === 0 && lock !== null) {
      yield* Fiber.interrupt(lock);
      lock = null;
    }
  });

  yield* sync;
  yield* Stream.runForEach(input.events, (event) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "run.created":
        case "run.updated":
        case "provider-thread.updated":
        case "thread.provider-switched":
        case "thread.deleted":
          break;
        case "turn-item.updated":
          if (!isBackgroundTurnItem(event.payload)) return;
          break;
        case "node.updated":
          // A provider-native subagent has no runs; only its root turn says when it finishes.
          if (event.payload.kind !== "root_turn" || event.payload.runId !== null) return;
          break;
        default:
          return;
      }
      const thread = yield* input.getThreadShell(event.threadId);
      if (thread !== null && isThreadActive(thread)) {
        activeThreads.set(event.threadId, thread.providerInstanceId);
      } else {
        activeThreads.delete(event.threadId);
      }
      yield* sync;
    }),
  );
});

const holdSystemdInhibitLock = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Detached so scope cleanup kills the whole group, including `cat`.
  const child = yield* spawner.spawn(
    ChildProcess.make("systemd-inhibit", SYSTEMD_INHIBIT_ARGS, {
      detached: true,
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    }),
  );
  const exitCode = yield* child.exitCode;
  yield* Effect.logWarning("systemd-inhibit exited while agent work was running", { exitCode });
}).pipe(
  Effect.catch((error) => Effect.logWarning("failed to hold sleep inhibitor lock", { error })),
);

/** Runs `holdLock` in the background while any thread has unfinished agent work. */
export const watchAgentWork = Effect.fn("SleepInhibitor.watchAgentWork")(function* (
  name: string,
  holdLock: Effect.Effect<void, never, Scope.Scope>,
  onActiveInstances?: ActiveInstancesListener,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  yield* forkParked(
    Effect.gen(function* () {
      const snapshot = yield* threads.getShellSnapshot();
      // Resume right after the snapshot so no run transition is missed. Not the wire stream:
      // that one fails under a burst of agent work, and busy agents would then read as idle.
      yield* run({
        initialThreads: snapshot.threads,
        events: threads.streamDomainEventsFrom(snapshot.snapshotSequence),
        getThreadShell: (threadId) =>
          threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null)),
        holdLock,
        ...(onActiveInstances === undefined ? {} : { onActiveInstances }),
      });
    }).pipe(
      // The lock lives in this scope, so it drops if the event stream fails.
      Effect.scoped,
      Effect.tapError((error) => Effect.logWarning(`${name} failed, watching again`, { error })),
      // oxlint-disable-next-line t3code/no-unbounded-retry -- giving up would read busy agents as idle
      Effect.retry(Schedule.spaced("1 second")),
    ),
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "linux") {
      return;
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const settings = yield* Settings.ServerSettingsService;
    // Upstream's keep-awake setting switches this lock; KeepAwake stands down on Linux.
    const enabled = Stream.unwrap(
      Effect.gen(function* () {
        const changes = yield* settings.subscribeChanges;
        const current = yield* settings.getSettings.pipe(
          Effect.map((value) => value.keepAwakeWhileAgentsWork),
          Effect.orElseSucceed(() => true),
        );
        return Stream.concat(
          Stream.succeed(current),
          Stream.map(changes, (value) => value.keepAwakeWhileAgentsWork),
        );
      }),
    );
    yield* watchAgentWork(
      "sleep inhibitor",
      enabled.pipe(
        Stream.changes,
        Stream.switchMap((on) =>
          on ? Stream.fromEffect(Effect.scoped(holdSystemdInhibitLock)) : Stream.empty,
        ),
        Stream.runDrain,
        Effect.andThen(Effect.never),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    );
  }),
);
