import type { ClaudeSettings } from "@t3tools/contracts/settings";
import {
  providerProbeEnvironment,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcess from "effect/process/ChildProcess";

import { makeClaudeEnvironment } from "./Drivers/ClaudeHome.ts";
import { readClaudeSettingsEnv } from "./Drivers/ClaudeSkills.ts";

/** Auto-compact windows in tokens, by model slug. Models without a tuned window are absent. */
export type ClaudeDefaultWindows = Readonly<Record<string, number>>;

const REFRESH_INTERVAL = Duration.days(1);
const RETRY_INTERVAL = Duration.hours(1);
const COMMAND_TIMEOUT = "20 seconds";
const FIRST_READ_TIMEOUT = "20 seconds";

// These would make Claude Code report T3's window or the user's instead of its own default.
const WINDOW_VARIABLES = [
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
];

const SavedWindows = Schema.fromJsonString(
  Schema.Struct({ windows: Schema.Record(Schema.String, Schema.Number) }),
);
const decodeSavedWindows = Schema.decodeUnknownEffect(SavedWindows);
const encodeSavedWindows = Schema.encodeEffect(SavedWindows);

class ClaudeDefaultWindowUnreadableError extends Schema.TaggedError<ClaudeDefaultWindowUnreadableError>()(
  "ClaudeDefaultWindowUnreadableError",
  { model: Schema.String, output: Schema.String },
) {
  override get message(): string {
    return `Claude Code's /autocompact reply for ${this.model} was not understood: ${this.output}`;
  }
}

/**
 * Reads `/autocompact`'s first line. "Auto-compact window for Opus 5.6: auto (400k tokens)" is a
 * tuned window; a bare "auto" or "200k tokens (default for this model)" means the model compacts at
 * its context limit, which needs no window and gives null. Undefined means the wording changed.
 */
export function parseClaudeDefaultWindow(output: string): number | null | undefined {
  const reply = /^auto-compact window for .+?: (.+)$/im.exec(output)?.[1]?.trim();
  if (reply === undefined) return undefined;
  const tuned = /^auto \((\d+(?:\.\d+)?)([km]) tokens\)/i.exec(reply);
  if (tuned) {
    return Math.round(Number(tuned[1]) * (tuned[2]!.toLowerCase() === "m" ? 1_000_000 : 1_000));
  }
  return /^(?:auto$|\d+(?:\.\d+)?[km] tokens\b)/i.test(reply) ? null : undefined;
}

/**
 * Claude Code gives sessions T3 Code starts a 1M auto-compact window where its own terminal and
 * SDK sessions get a tuned one, and `"auto"` settings don't change that. This asks the installed
 * Claude Code for the tuned windows (a local command, no API request) so T3 can pass them on.
 * Only the reply's text says so: `getContextUsage` reports 1M until a model has replied.
 */
export const makeClaudeDefaultWindows = Effect.fn("makeClaudeDefaultWindows")(function* (input: {
  readonly settings: ClaudeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly cacheFile: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settled = yield* Deferred.make<void>();
  const saved = yield* fileSystem.readFileString(input.cacheFile).pipe(
    Effect.flatMap(decodeSavedWindows),
    Effect.map(({ windows }) => windows as ClaudeDefaultWindows),
    Effect.option,
  );
  const known = yield* Ref.make<ClaudeDefaultWindows | undefined>(Option.getOrUndefined(saved));
  const lastRead = yield* Ref.make<
    { readonly version: string; readonly at: number; readonly failed: boolean } | undefined
  >(undefined);
  const lock = yield* Semaphore.make(1);

  const readModel = Effect.fn("ClaudeDefaultWindows.readModel")(function* (model: string) {
    const claudeEnvironment = yield* makeClaudeEnvironment(input.settings, input.environment);
    const { ANTHROPIC_BASE_URL } = yield* readClaudeSettingsEnv(
      input.settings,
      undefined,
      claudeEnvironment,
    );
    const env: NodeJS.ProcessEnv = {
      ...providerProbeEnvironment(claudeEnvironment),
      // A gateway set in the user's settings changes the window; their other settings stay out.
      ...(ANTHROPIC_BASE_URL === undefined ? {} : { ANTHROPIC_BASE_URL }),
    };
    for (const name of WINDOW_VARIABLES) delete env[name];
    const spawnCommand = yield* resolveSpawnCommand(
      input.settings.binaryPath,
      [
        "-p",
        "/autocompact",
        "--model",
        model,
        "--no-session-persistence",
        "--setting-sources",
        "",
        "--settings",
        '{"disableAllHooks":true}',
      ],
      { env },
    );
    const { stdout } = yield* spawnAndCollect(
      input.settings.binaryPath,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env,
        shell: spawnCommand.shell,
        cwd: input.cwd,
        stdin: "ignore",
      }),
    ).pipe(Effect.timeout(COMMAND_TIMEOUT));
    const window = parseClaudeDefaultWindow(stdout);
    if (window === undefined) {
      return yield* new ClaudeDefaultWindowUnreadableError({ model, output: stdout.slice(0, 200) });
    }
    return [model, window] as const;
  });

  return {
    /** The last windows read; waits only when none were ever read on this machine. */
    windows: Ref.get(known).pipe(
      Effect.filterOrElse(
        (windows) => windows !== undefined,
        () =>
          Deferred.await(settled).pipe(
            Effect.timeoutOption(FIRST_READ_TIMEOUT),
            Effect.andThen(Deferred.succeed(settled, undefined)),
            Effect.andThen(Ref.get(known)),
          ),
      ),
      Effect.map((windows) => windows ?? {}),
    ),
    /** Reads again after a Claude Code update or a day; a model that can't be read keeps its window. */
    refresh: Effect.fn("ClaudeDefaultWindows.refresh")(
      function* (version: string, models: ReadonlyArray<string>) {
        const now = yield* Clock.currentTimeMillis;
        const last = yield* Ref.get(lastRead);
        if (
          last?.version === version &&
          now - last.at < Duration.toMillis(last.failed ? RETRY_INTERVAL : REFRESH_INTERVAL)
        ) {
          return;
        }
        const read = yield* Effect.forEach(
          models,
          (model) =>
            readModel(model).pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("Could not read Claude Code's default auto-compact window.", {
                  model,
                  cause,
                }),
              ),
              Effect.option,
            ),
          { concurrency: 2 },
        ).pipe(Effect.map((results) => results.flatMap(Option.toArray)));
        // One model Claude Code can't answer for is not news; none answering is.
        const failed = models.length > 0 && read.length === 0;
        yield* Ref.set(lastRead, { version, at: now, failed });
        if (failed) return;
        const next: Record<string, number> = { ...(yield* Ref.get(known)) };
        for (const [model, window] of read) {
          if (window === null) delete next[model];
          else next[model] = window;
        }
        const windows: ClaudeDefaultWindows = next;
        yield* Ref.set(known, windows);
        yield* fileSystem.makeDirectory(path.dirname(input.cacheFile), { recursive: true }).pipe(
          Effect.andThen(encodeSavedWindows({ windows })),
          Effect.flatMap((json) => fileSystem.writeFileString(input.cacheFile, json)),
          Effect.ignore,
        );
      },
      (effect) =>
        effect.pipe(Effect.ensuring(Deferred.succeed(settled, undefined)), lock.withPermits(1)),
    ),
    failed: Ref.get(lastRead).pipe(Effect.map((last) => last?.failed === true)),
  };
});
