import type { AssetResource } from "@t3tools/contracts/assets";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";

import { toolImageKey, turnItemOutputImages } from "./itemDetail.ts";
import {
  toolGroupAction,
  toolGroupEntryFiles,
  workEntriesViewedImages,
  type ViewedImage,
  type WorkLogPresentationEntry,
} from "./presentation.ts";

export interface ToolImage {
  readonly kind: "tool-image";
  readonly resource: Extract<AssetResource, { readonly _tag: "tool-output-image" }>;
}

/** Something the agent looked at or listened to while it worked. `key` is unique in its group. */
export type SeenMedia = { readonly key: string } & (
  | ({ readonly kind: "image" } & ViewedImage)
  | { readonly kind: "video"; readonly path: string }
  | { readonly kind: "audio"; readonly path: string }
  | ToolImage
);

/** The videos and recordings a finished read opened, when media is all it read. */
function openedClips(entry: WorkLogPresentationEntry): SeenMedia[] {
  if (entry.toolLifecycleStatus !== "completed" || toolGroupAction(entry) !== "read") return [];
  const clips: SeenMedia[] = [];
  for (const path of toolGroupEntryFiles("read", entry)) {
    const kind = mediaKindFromPath(path);
    if (kind === null) return [];
    if (kind !== "image") clips.push({ key: path, kind, path });
  }
  return clips;
}

/** What the agent saw and heard across a tool group, each once, in the order it came. */
export function workEntriesSeenMedia(
  entries: ReadonlyArray<WorkLogPresentationEntry>,
): SeenMedia[] {
  const seen = new Map<string, SeenMedia>();
  const add = (media: SeenMedia) => {
    if (!seen.has(media.key)) seen.set(media.key, media);
  };
  const viewed = new Map(workEntriesViewedImages(entries).map((image) => [image.path, image]));
  for (const entry of entries) {
    for (const { path } of workEntriesViewedImages([entry])) {
      const image = viewed.get(path);
      if (image) add({ key: path, kind: "image", ...image });
    }
    openedClips(entry).forEach(add);
    const item = entry.structuredPayload;
    for (const resource of item ? turnItemOutputImages(item) : []) {
      add({ key: toolImageKey(resource), kind: "tool-image", resource });
    }
  }
  return [...seen.values()];
}
