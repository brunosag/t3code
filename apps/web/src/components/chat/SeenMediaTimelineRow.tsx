import { resolveViewedImageAsset } from "@t3tools/client-runtime/work-log/presentation";
import type { SeenMedia } from "@t3tools/client-runtime/work-log/seen-media";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  classifyMarkdownImageSource,
  viewedImageMarkdownSource,
} from "@t3tools/shared/markdownLinks";
import { useGT } from "gt-react";
import { use } from "react";

import { useRightPanelStore } from "~/rightPanelStore";
import { InlineAudioPreview } from "../files/InlineAudioPreview";
import { ChatMarkdownAssetImage } from "./ChatMarkdownMedia";
import { TimelineRowCtx, type TimelineRow } from "./timelineRowContext";

const SEEN_MEDIA_HEIGHT_REM = 10;

/** What the agent saw and heard, under its steps: pictures and videos first, then recordings. */
export function SeenMediaTimelineRow({
  row,
}: {
  row: Extract<TimelineRow, { kind: "seen-media" }>;
}) {
  const { threadRef } = use(TimelineRowCtx);
  if (!threadRef) return null;
  const recordings = row.media.filter(({ kind }) => kind === "audio");
  const visuals = row.media.filter(({ kind }) => kind !== "audio");
  return (
    <div className="flex flex-col gap-2 px-0.5">
      {[visuals, recordings].map((group, index) =>
        group.length === 0 ? null : (
          <div
            key={index === 0 ? "visuals" : "recordings"}
            className="flex flex-wrap items-start gap-2"
            data-image-gallery
          >
            {group.map((media) => (
              <SeenMediaItem key={media.key} media={media} threadRef={threadRef} />
            ))}
          </div>
        ),
      )}
    </div>
  );
}

function SeenMediaItem({ media, threadRef }: { media: SeenMedia; threadRef: ScopedThreadRef }) {
  const { workspaceRoot, onImageExpand } = use(TimelineRowCtx);
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  if (media.kind === "tool-image") {
    return (
      <ChatMarkdownAssetImage
        environmentId={environmentId}
        resource={media.resource}
        alt={gt`Tool output image`}
        maxHeightRem={SEEN_MEDIA_HEIGHT_REM}
        onImageExpand={onImageExpand}
      />
    );
  }
  if (media.kind === "audio") {
    const source = classifyMarkdownImageSource(
      viewedImageMarkdownSource(media.path),
      workspaceRoot ?? ".",
    );
    if (source._tag !== "WorkspaceFile") return null;
    return (
      <InlineAudioPreview
        name={source.path.split(/[\\/]/).at(-1) || source.path}
        environmentId={environmentId}
        resource={{ _tag: "media-file", threadId, path: source.path }}
        onOpen={() => useRightPanelStore.getState().openFile(threadRef, source.path)}
      />
    );
  }
  const asset = resolveViewedImageAsset(media.path, { threadId, workspaceRoot });
  if (!asset) return null;
  const shared = {
    environmentId,
    resource: asset.resource,
    alt: asset.alt,
    srcFragment: asset.srcFragment,
    workspaceRoot,
  };
  return media.kind === "video" ? (
    <div className="w-[17.75rem] max-w-full">
      <ChatMarkdownAssetImage {...shared} kind="video" />
    </div>
  ) : (
    <ChatMarkdownAssetImage
      {...shared}
      pending={media.pending}
      knownSize={media.dimensions}
      maxHeightRem={SEEN_MEDIA_HEIGHT_REM}
      onImageExpand={onImageExpand}
    />
  );
}
