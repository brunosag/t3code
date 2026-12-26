// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest names each copy.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { pruneCacheDirectory } from "../cacheDirectory.ts";
import * as ServerConfig from "../config.ts";

const CACHE_BUDGET_BYTES = 1024 * 1024 * 1024;
const CONVERSION_TIMEOUT = "10 minutes";

/** Chromium has no HEVC decoder of its own, so clients ask for an H.264 copy of what they can't draw. */
export class PlayableVideos extends Context.Service<
  PlayableVideos,
  {
    /** An H.264 MP4 copy of the video at `source`, made on first use; null when it can't be made. */
    readonly copyOf: (source: string) => Effect.Effect<string | null>;
  }
>()("t3/assets/PlayableVideos") {}

const conversionArgs = (source: string, output: string) => [
  "-nostdin",
  "-hide_banner",
  "-loglevel",
  "error",
  "-y",
  // Real containers only: a playlist posing as a video could name other files on the host.
  "-format_whitelist",
  "mov,matroska,webm,avi,mpegts,mpeg,ogg,flv,asf",
  "-protocol_whitelist",
  "file",
  "-i",
  `file:${source}`,
  "-map",
  "0:v:0?",
  "-map",
  "0:a:0?",
  "-vf",
  // Inline size: full HD takes three times as long, and the original stays one click away.
  "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bilinear,format=yuv420p",
  "-c:v",
  "libx264",
  "-preset",
  "superfast",
  "-crf",
  "21",
  "-c:a",
  "aac",
  "-b:a",
  "192k",
  "-movflags",
  "+faststart",
  "-f",
  "mp4",
  `file:${output}`,
];

export const layer = Layer.effect(
  PlayableVideos,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const directory = path.join(config.providerStatusCacheDir, "video");
    // One at a time: a conversion uses every core, and a player's repeated requests wait for the first.
    const converting = yield* Semaphore.make(1);

    const convert = Effect.fn("PlayableVideos.convert")(function* (source: string, copy: string) {
      if (yield* fileSystem.exists(copy)) return copy;
      yield* fileSystem.makeDirectory(directory, { recursive: true });
      const partial = `${copy}.partial`;
      const exitCode = yield* Effect.scoped(
        spawner
          .spawn(
            ChildProcess.make("ffmpeg", conversionArgs(source, partial), {
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          )
          .pipe(Effect.flatMap((child) => child.exitCode)),
      ).pipe(Effect.timeoutOption(CONVERSION_TIMEOUT));
      if (Option.isNone(exitCode) || Number(exitCode.value) !== 0) {
        yield* fileSystem.remove(partial, { force: true });
        yield* Effect.logWarning("Couldn't convert a video for playback", {
          source,
          exitCode: Option.getOrNull(exitCode),
        });
        return null;
      }
      yield* fileSystem.rename(partial, copy);
      yield* pruneCacheDirectory(directory, CACHE_BUDGET_BYTES);
      return copy;
    });

    return PlayableVideos.of({
      copyOf: Effect.fn("PlayableVideos.copyOf")(
        function* (source) {
          const info = yield* fileSystem.stat(source);
          const modified = Option.match(info.mtime, {
            onNone: () => 0,
            onSome: (date) => date.getTime(),
          });
          const key = NodeCrypto.createHash("sha256")
            .update(JSON.stringify([source, String(info.size), modified]))
            .digest("hex");
          const copy = path.join(directory, `${key}.mp4`);
          if (yield* fileSystem.exists(copy)) {
            // Marks it recently used, which is what pruning goes by.
            const now = DateTime.toDate(yield* DateTime.now);
            yield* Effect.ignore(fileSystem.utimes(copy, now, now));
            return copy;
          }
          // Outlives the request: scrolling away or a proxy's time limit must not waste the work.
          const fiber = yield* convert(source, copy).pipe(
            converting.withPermits(1),
            Effect.forkIn(scope),
          );
          return yield* Fiber.join(fiber);
        },
        Effect.provideContext(context),
        Effect.catchCause((cause) =>
          Effect.logWarning("Couldn't convert a video for playback", cause).pipe(Effect.as(null)),
        ),
      ),
    });
  }),
);
