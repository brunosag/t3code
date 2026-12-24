// oxlint-disable effecttsgo/node-builtin-import -- a synchronous digest names each copy.
import * as NodeCrypto from "node:crypto";

import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { classifyMarkdownImageSource } from "@t3tools/shared/markdownLinks";
import { chatMarkdownImageSources } from "@t3tools/shared/markdownPipeline";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { isNetworkPath } from "@t3tools/shared/path";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";

import * as ServerConfig from "../config.ts";
import { toHostDrivePath } from "../workspace/hostDrivePath.ts";

/**
 * A reply shows a host file by its path, and the file is read each time the reply is drawn, so a
 * picture used to vanish once an agent tidied its scratch folder or a reboot cleared `/tmp`. The
 * server keeps a copy of each file a finished reply shows, and of each image its agent read (the
 * agent may delete that one before it writes the reply), and serves the copy once the file is gone.
 */

/** Larger files (long videos) are left to live where they are. */
const MAX_COPY_BYTES = 64 * 1024 * 1024;

const hash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 32);

/** The directory holding a thread's copies, removed with the thread. */
export const replyMediaThreadDir = Effect.fnUntraced(function* (threadId: string) {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return path.join(config.stateDir, "reply-media", hash(threadId));
});

/** Where the copy of `filePath` (absolute, resolved) shown in `threadId` is kept. Same file name, so its type and link stay. */
export const replyMediaCopyPath = Effect.fnUntraced(function* (threadId: string, filePath: string) {
  const path = yield* Path.Path;
  return path.join(yield* replyMediaThreadDir(threadId), hash(filePath), path.basename(filePath));
});

/** The absolute host paths of the media a finished turn item shows or read; relative paths are workspace files and left out. */
export function shownMediaPaths(item: OrchestrationV2TurnItem): ReadonlyArray<string> {
  if (item.status !== "completed") return [];
  const fromMarkdown = (text: string | undefined) =>
    text === undefined || !text.includes("![")
      ? []
      : chatMarkdownImageSources(text).flatMap((source) => {
          const classified = classifyMarkdownImageSource(source);
          return classified._tag === "WorkspaceFile" ? [classified.path] : [];
        });
  switch (item.type) {
    case "assistant_message":
      return fromMarkdown(item.text);
    case "dynamic_tool": {
      const viewed = viewedImagePreviewPath(item.viewedImagePath);
      return [
        ...(viewed === undefined ? [] : [viewed]),
        ...fromMarkdown(sentMessageFromToolItem(item)),
      ];
    }
    default:
      return [];
  }
}

/** The path a `media-file` request names, as the asset route resolves it. */
export const resolveMediaRequestPath = Effect.fnUntraced(function* (requested: string) {
  const path = yield* Path.Path;
  const expanded = expandHomePath(
    yield* toHostDrivePath(requested),
    yield* HostProcess.HomeDirectory,
  );
  return path.isAbsolute(expanded) ? path.resolve(expanded) : null;
});

/** Copies `requested` for `threadId`, replacing an older copy; a missing, large or non-media file is skipped. */
export const keepReplyMediaCopy = Effect.fn("ReplyMediaCopies.keep")(function* (
  threadId: string,
  requested: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = yield* resolveMediaRequestPath(requested);
  if (
    filePath === null ||
    isNetworkPath(filePath) ||
    hostPreviewMimeTypeFromExtension(path.extname(filePath)) === null
  ) {
    return;
  }
  const info = yield* fileSystem.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  if (info === null || info.type !== "File" || Number(info.size) > MAX_COPY_BYTES) return;
  const copyPath = yield* replyMediaCopyPath(threadId, filePath);
  // Never copy a copy onto itself.
  if (copyPath === filePath) return;
  const partial = `${copyPath}.partial`;
  yield* fileSystem.makeDirectory(path.dirname(copyPath), { recursive: true });
  yield* fileSystem.copyFile(filePath, partial);
  yield* fileSystem.rename(partial, copyPath);
});

/** The kept copy of `filePath` (absolute, resolved) for `threadId`, when there is one. */
export const findReplyMediaCopy = Effect.fnUntraced(function* (threadId: string, filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const copyPath = yield* replyMediaCopyPath(threadId, filePath);
  return (yield* fileSystem.exists(copyPath).pipe(Effect.orElseSucceed(() => false)))
    ? copyPath
    : null;
});
