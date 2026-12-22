import * as Schema from "effect/Schema";

import { ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { ComposerContextRecord } from "./composerContext.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ThreadGroup } from "./orchestrationV2.ts";

const Key = TrimmedNonEmptyString.check(Schema.isMaxLength(256));

/** Unsent text can outgrow what a message may hold, but not without end. */
export const SHARED_DRAFT_TEXT_MAX_CHARS = 1_000_000;

/** An existing thread's draft is `thread:<threadId>`; a new thread's id is made up by its first client. */
export const SharedDraftId = Key;
export const sharedThreadDraftId = (threadId: ThreadId) => `thread:${threadId}`;

export const SharedDraftAttachment = Schema.Struct({
  /** The same on every device; the upload behind it can be replaced. */
  key: Key,
  attachment: ChatAttachment,
});
export type SharedDraftAttachment = typeof SharedDraftAttachment.Type;

/** What a new thread's draft will start; absent on an existing thread's draft. */
export const SharedDraftNewThread = Schema.Struct({
  projectId: ProjectId,
  createdAt: Schema.String,
  /** Only a model the user picked; otherwise each client offers its default. */
  modelSelection: Schema.optionalKey(ModelSelection),
  /** Only a workspace the user picked. */
  workspace: Schema.optionalKey(
    Schema.Struct({
      envMode: Schema.Literals(["local", "worktree"]),
      branch: Schema.NullOr(Schema.String),
      worktreePath: Schema.NullOr(Schema.String),
      startFromOrigin: Schema.Boolean,
    }),
  ),
  group: Schema.optionalKey(ThreadGroup),
});
export type SharedDraftNewThread = typeof SharedDraftNewThread.Type;

export const SharedDraftContent = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  newThread: Schema.optionalKey(SharedDraftNewThread),
  /** As it would be sent, with inline references to `contexts` and `attachments`. */
  text: Schema.String.check(Schema.isMaxLength(SHARED_DRAFT_TEXT_MAX_CHARS)),
  attachments: Schema.Array(SharedDraftAttachment).check(Schema.isMaxLength(200)),
  /** Everything else attached, in the form a sent message carries it. */
  contexts: Schema.Array(ComposerContextRecord).check(Schema.isMaxLength(200)),
});
export type SharedDraftContent = typeof SharedDraftContent.Type;

export const SharedDraft = Schema.Struct({
  id: SharedDraftId,
  /** Grows with every change, across server restarts too. */
  revision: Schema.Number,
  /** The device that wrote this revision, or none's when the server joined two devices' edits. */
  clientId: Key,
  updatedAt: Schema.String,
  ...SharedDraftContent.fields,
});
export type SharedDraft = typeof SharedDraft.Type;

/** What the client last had in common with the server, so the server can tell each side's edits. */
export const SharedDraftBase = Schema.Struct({
  revision: Schema.Number,
  text: Schema.String,
  attachmentKeys: Schema.Array(Schema.String),
  contextIds: Schema.Array(Schema.String),
});
export type SharedDraftBase = typeof SharedDraftBase.Type;

export const SharedDraftSaveInput = Schema.Struct({
  id: SharedDraftId,
  clientId: Key,
  base: Schema.NullOr(SharedDraftBase),
  content: SharedDraftContent,
});
export type SharedDraftSaveInput = typeof SharedDraftSaveInput.Type;

export const SharedDraftRemoveInput = Schema.Struct({
  id: SharedDraftId,
  clientId: Key,
  /** The revision that was sent or discarded; words another device wrote since are kept. */
  revision: Schema.Number,
});
export type SharedDraftRemoveInput = typeof SharedDraftRemoveInput.Type;

export const SharedDraftRemoveResult = Schema.Struct({ removed: Schema.Boolean });
export type SharedDraftRemoveResult = typeof SharedDraftRemoveResult.Type;

export const SharedDraftEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    /** Changes when the server lost its drafts; one missing from a new store was not removed. */
    storeId: Schema.String,
    drafts: Schema.Array(SharedDraft),
  }),
  Schema.Struct({ type: Schema.Literal("saved"), draft: SharedDraft }),
  Schema.Struct({ type: Schema.Literal("removed"), id: SharedDraftId }),
]);
export type SharedDraftEvent = typeof SharedDraftEvent.Type;

export class SharedDraftError extends Schema.TaggedError<SharedDraftError>()("SharedDraftError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
