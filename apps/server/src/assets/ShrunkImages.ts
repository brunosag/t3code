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

/** On an asset URL: serve a copy of the picture no longer than this many pixels on its longest edge. */
export const MAX_IMAGE_EDGE_PARAM = "t3-max-edge";
/** Set on a shrunk copy, so a client can tell it from an original it may keep as such. */
export const SHRUNK_IMAGE_HEADER = "x-t3-shrunk";

const CACHE_BUDGET_BYTES = 512 * 1024 * 1024;
const CONVERSION_TIMEOUT = "20 seconds";
/** Smaller files travel faster than a copy is made. */
const MIN_SOURCE_BYTES = 150 * 1024;
const MIN_EDGE = 320;
const MAX_EDGE = 4096;

export type ImageSource =
  | { readonly path: string }
  | { readonly bytes: Uint8Array; readonly path?: undefined };

export class ShrunkImages extends Context.Service<
  ShrunkImages,
  {
    /** The path of a WebP copy of `source`, made on first use; null when the original serves better. */
    readonly copyOf: (source: ImageSource, maxEdge: number) => Effect.Effect<string | null>;
  }
>()("t3/assets/ShrunkImages") {}

export function parseMaxImageEdge(value: string | null): number | null {
  if (value === null || !/^\d{1,5}$/.test(value)) return null;
  return Math.min(MAX_EDGE, Math.max(MIN_EDGE, Number(value)));
}

/** ffmpeg's reader for these bytes: named outright, it never reads a `%` in the path as a pattern of files. */
function demuxerOf(header: Uint8Array): string | null {
  const text = String.fromCharCode(...header.subarray(0, 12));
  if (text.startsWith("\x89PNG")) return "png_pipe";
  if (text.startsWith("\xff\xd8")) return "jpeg_pipe";
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "webp_pipe";
  return null;
}

const conversionArgs = (demuxer: string, source: string, output: string, maxEdge: number) => [
  "-nostdin",
  "-hide_banner",
  "-loglevel",
  "error",
  "-y",
  "-threads",
  "1",
  "-protocol_whitelist",
  "file",
  "-f",
  demuxer,
  "-i",
  `file:${source}`,
  "-frames:v",
  "1",
  "-vf",
  `scale=w='min(${maxEdge},iw)':h='min(${maxEdge},ih)':force_original_aspect_ratio=decrease:flags=area`,
  "-c:v",
  "libwebp",
  "-quality",
  "85",
  "-compression_level",
  "2",
  "-f",
  "webp",
  `file:${output}`,
];

export const layer = Layer.effect(
  ShrunkImages,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const directory = path.join(config.providerStatusCacheDir, "images");
    const converting = yield* Semaphore.make(3);

    const readHeader = (file: string) =>
      Effect.scoped(
        fileSystem.open(file).pipe(
          Effect.flatMap((handle) => handle.readAlloc(16)),
          Effect.map(Option.getOrElse(() => new Uint8Array())),
        ),
      );

    /** The copy, or an empty file in its place, which marks a picture whose copy wouldn't be smaller. */
    const convert = Effect.fn("ShrunkImages.convert")(function* (
      source: ImageSource,
      size: number,
      copy: string,
      maxEdge: number,
    ) {
      if (yield* fileSystem.exists(copy)) return;
      const demuxer = demuxerOf(
        source.path === undefined ? source.bytes : yield* readHeader(source.path),
      );
      if (demuxer === null) return;
      yield* fileSystem.makeDirectory(directory, { recursive: true });
      // Its own directory: two sizes or requests of one picture may convert at once.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const work = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-shrink-" });
          const input = source.path ?? path.join(work, "source");
          if (source.path === undefined) yield* fileSystem.writeFile(input, source.bytes);
          const output = path.join(work, "copy");
          const child = yield* spawner.spawn(
            ChildProcess.make("ffmpeg", conversionArgs(demuxer, input, output, maxEdge), {
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          );
          const exitCode = yield* child.exitCode.pipe(Effect.timeoutOption(CONVERSION_TIMEOUT));
          if (Option.isNone(exitCode) || Number(exitCode.value) !== 0) {
            yield* Effect.logWarning("Couldn't shrink a picture", {
              source: source.path,
              exitCode: Option.getOrNull(exitCode),
            });
            return;
          }
          const smaller = Number((yield* fileSystem.stat(output)).size) < size * 0.8;
          if (!smaller) yield* fileSystem.truncate(output);
          // The temporary directory may be another filesystem, which a rename can't cross.
          const partial = `${copy}.${path.basename(work)}`;
          yield* fileSystem.copyFile(output, partial);
          yield* fileSystem.rename(partial, copy);
        }),
      );
      yield* pruneCacheDirectory(directory, CACHE_BUDGET_BYTES);
    });

    return ShrunkImages.of({
      copyOf: Effect.fn("ShrunkImages.copyOf")(
        function* (source, maxEdge) {
          const digest = NodeCrypto.createHash("sha256").update(`${maxEdge}\0`);
          let size: number;
          if (source.path === undefined) {
            size = source.bytes.byteLength;
            digest.update(source.bytes);
          } else {
            const info = yield* fileSystem.stat(source.path);
            size = Number(info.size);
            const modified = Option.match(info.mtime, {
              onNone: () => 0,
              onSome: (date) => date.getTime(),
            });
            digest.update(`${source.path}\0${size}\0${modified}`);
          }
          if (size < MIN_SOURCE_BYTES) return null;
          const copy = path.join(directory, `${digest.digest("hex")}.webp`);
          if (yield* fileSystem.exists(copy)) {
            // Marks it recently used, which is what pruning goes by.
            const now = DateTime.toDate(yield* DateTime.now);
            yield* Effect.ignore(fileSystem.utimes(copy, now, now));
          } else {
            // Outlives the request: scrolling away must not waste the work.
            const fiber = yield* convert(source, size, copy, maxEdge).pipe(
              converting.withPermits(1),
              Effect.forkIn(scope),
            );
            yield* Fiber.join(fiber);
            if (!(yield* fileSystem.exists(copy))) return null;
          }
          return (yield* fileSystem.stat(copy)).size > 0 ? copy : null;
        },
        Effect.provideContext(context),
        Effect.catchCause((cause) =>
          Effect.logWarning("Couldn't shrink a picture", cause).pipe(Effect.as(null)),
        ),
      ),
    });
  }),
);
