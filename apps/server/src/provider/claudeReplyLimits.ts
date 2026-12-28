import type { ProviderUsageLimitsUpdate } from "@t3tools/contracts/providerUsageLimits";
import { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";

const SavedLimits = Schema.Struct({
  credentialFingerprint: Schema.String,
  checkedAt: Schema.String,
  windows: Schema.Array(ServerProviderUsageWindow),
});
type SavedLimits = typeof SavedLimits.Type;
const SavedLimitsJson = Schema.fromJsonString(SavedLimits);
const decodeSavedLimits = Schema.decodeUnknownEffect(SavedLimitsJson);
const encodeSavedLimits = Schema.encodeEffect(SavedLimitsJson);

/** The long-lived sign-in token (`claude setup-token`) this instance runs on, if that is its login. */
export function claudeSetupToken(environment: NodeJS.ProcessEnv): string | undefined {
  if (
    environment.ANTHROPIC_BASE_URL?.trim() ||
    environment.ANTHROPIC_AUTH_TOKEN?.trim() ||
    environment.ANTHROPIC_API_KEY?.trim()
  )
    return undefined;
  return environment.CLAUDE_CODE_OAUTH_TOKEN?.trim() || undefined;
}

/**
 * Limits for a login that may not read them: a setup token can only run models, but Claude Code
 * reports the session and weekly use with each reply. The last report is kept on disk, so a
 * restart still shows it, and a window whose reset has passed since then reads as unused.
 */
export const makeClaudeReplyLimits = Effect.fn("makeClaudeReplyLimits")(function* (input: {
  readonly token: string;
  readonly cacheFile: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  // Unkeyed, so the same login on two machines shows as one account.
  const credentialFingerprint = yield* digest
    .digest(Digest.sha256, new TextEncoder().encode(`claude-setup-token\0${input.token}`))
    .pipe(Effect.map(Hex.encode), Effect.orDie);
  const saved = yield* fileSystem
    .readFileString(input.cacheFile)
    .pipe(
      Effect.flatMap(decodeSavedLimits),
      Effect.option,
      Effect.map(Option.filter((last) => last.credentialFingerprint === credentialFingerprint)),
    );
  const known = yield* Ref.make<SavedLimits | undefined>(Option.getOrUndefined(saved));

  return {
    record: Effect.fn("ClaudeReplyLimits.record")(function* (
      update: ProviderUsageLimitsUpdate & { readonly checkedAt: string },
    ) {
      if (update.windows.length === 0) return;
      const next = yield* Ref.updateAndGet(known, (last): SavedLimits => ({
        credentialFingerprint,
        checkedAt: update.checkedAt,
        windows: [
          ...new Map(
            [...(last?.windows ?? []), ...update.windows].map((window) => [window.id, window]),
          ).values(),
        ],
      }));
      yield* fileSystem.makeDirectory(path.dirname(input.cacheFile), { recursive: true }).pipe(
        Effect.andThen(encodeSavedLimits(next!)),
        Effect.flatMap((json) => fileSystem.writeFileString(input.cacheFile, json)),
        Effect.ignore,
      );
    }),
    read: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const last = yield* Ref.get(known);
      if (last === undefined) {
        return {
          ...makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(now),
            reason: "probeFailed",
            message: "Limits show after Claude's next reply.",
          }),
          credentialFingerprint,
        };
      }
      const nowMs = DateTime.toEpochMillis(now);
      return {
        ...makeUsageLimits({
          checkedAt: last.checkedAt,
          windows: last.windows.map((window) => {
            if (window.resetsAt === undefined || !(Date.parse(window.resetsAt) <= nowMs))
              return window;
            const { resetsAt: _resetsAt, ...rest } = window;
            return { ...rest, usedPercent: 0 };
          }),
        }),
        credentialFingerprint,
      };
    }),
  };
});
