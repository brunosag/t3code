import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type SharedDraft,
  type SharedDraftAttachment,
  type SharedDraftBase,
  type SharedDraftContent,
  type SharedDraftRemoveInput,
  type SharedDraftSaveInput,
  sharedThreadDraftId,
} from "@t3tools/contracts/sharedDraft";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { SharedDraftsState } from "@t3tools/client-runtime/state/shared-drafts";

import { hasPendingKeys } from "./components/chat/pendingKeys";
import { serializeComposerImages } from "./components/chat/composerImagePersistence";
import {
  applySharedComposerDraft,
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  type DraftThreadState,
} from "./composerDraftStore";
import {
  adoptAttachmentUpload,
  forgetAttachmentUpload,
  readAttachmentUpload,
  useAttachmentUploadStore,
} from "./lib/attachmentUploadQueue";
import {
  asKnownContextRecord,
  buildMessageContext,
  isResponseContextRecord,
  previewAnnotationContextId,
  previewAnnotationFromRecord,
  reviewCommentContextId,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
  terminalContextReference,
} from "./lib/composerContextRecords";

const STORAGE_KEY = "t3code:draft-sync:v1";
const TYPING_DELAY_MS = 1_000;
const RETRY_DELAY_MS = 10_000;

/** What this device and the server last had in common for a draft. */
interface SyncedDraft {
  readonly revision: number;
  /** This device's draft as it was then; once it differs, there are edits to save. */
  readonly fingerprint: string;
  readonly base: SharedDraftBase;
  readonly attachments: ReadonlyArray<SharedDraftAttachment>;
  /** Attachments the draft has but this device could not load yet, which are not removed ones. */
  readonly missing: ReadonlyArray<string>;
}

interface SyncedEnvironment {
  readonly storeId: string;
  readonly drafts: Record<string, SyncedDraft>;
}

export interface DraftSyncPort {
  readonly clientId: string;
  readonly storage: Pick<Storage, "getItem" | "setItem">;
  /** The server's drafts, or null while it can't share any. */
  readonly remote: (environmentId: EnvironmentId) => SharedDraftsState | null;
  readonly save: (
    environmentId: EnvironmentId,
    input: SharedDraftSaveInput,
  ) => Promise<SharedDraft | null>;
  readonly remove: (
    environmentId: EnvironmentId,
    input: SharedDraftRemoveInput,
  ) => Promise<{ readonly removed: boolean } | null>;
  readonly loadImage: (
    environmentId: EnvironmentId,
    attachment: ChatAttachment,
  ) => Promise<File | null>;
  /** The session a new thread's draft from another device starts with here, before its own choices. */
  readonly newSession: (
    environmentId: EnvironmentId,
    draft: SharedDraft,
    newThread: NonNullable<SharedDraft["newThread"]>,
  ) => DraftThreadState;
}

/** The same for the same draft, whichever client wrote it and however its fields came ordered. */
function fingerprintOf({ text, attachments, contexts, newThread }: SharedDraftContent): string {
  const { modelSelection: model, workspace } = newThread ?? {};
  return JSON.stringify([
    text,
    attachments.map(({ key, attachment }) => `${key} ${attachment.id}`).toSorted(),
    contexts.map(({ contextId }) => contextId).toSorted(),
    newThread?.projectId,
    newThread?.group?.id,
    model && [model.instanceId, model.model, model.options?.map(({ id, value }) => [id, value])],
    workspace && [
      workspace.envMode,
      workspace.branch,
      workspace.worktreePath,
      workspace.startFromOrigin,
    ],
  ]);
}

const baseOf = (revision: number, content: SharedDraftContent): SharedDraftBase => ({
  revision,
  text: content.text,
  attachmentKeys: content.attachments.map(({ key }) => key),
  contextIds: content.contexts.map(({ contextId }) => contextId),
});

function uploadedAttachment(
  environmentId: EnvironmentId,
  attachment: ComposerImageAttachment | ComposerFileAttachment,
): ChatAttachment | null {
  const upload = readAttachmentUpload(attachment.id);
  const id =
    upload?.status === "ready" && upload.environmentId === environmentId
      ? upload.attachmentId
      : attachment.type === "file" && attachment.uploadEnvironmentId === environmentId
        ? attachment.uploadedAttachmentId
        : undefined;
  if (id === undefined) return null;
  return {
    type: attachment.type,
    id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
    ...(attachment.source ? { source: attachment.source } : {}),
  } as ChatAttachment;
}

function newThreadOf(
  draft: ComposerThreadDraftState,
  session: DraftThreadState,
): NonNullable<SharedDraftContent["newThread"]> {
  const model: ModelSelection | undefined =
    draft.modelSelectionExplicit && draft.activeProvider
      ? draft.modelSelectionByProvider[draft.activeProvider]
      : undefined;
  return {
    projectId: session.projectId,
    createdAt: session.createdAt,
    ...(model ? { modelSelection: model } : {}),
    ...(session.workspaceExplicit
      ? {
          workspace: {
            envMode: session.envMode,
            branch: session.branch,
            worktreePath: session.worktreePath,
            startFromOrigin: session.startFromOrigin,
          },
        }
      : {}),
    ...(session.group ? { group: session.group } : {}),
  };
}

function sessionWith(
  session: DraftThreadState,
  { createdAt, workspace, group }: NonNullable<SharedDraftContent["newThread"]>,
): DraftThreadState {
  return {
    ...session,
    createdAt,
    ...(workspace ? { ...workspace, workspaceExplicit: true as const } : {}),
    ...(group ? { group } : {}),
  };
}

/** A local draft in the form every device shares, or null when it has nothing unsent. */
function contentOf(
  environmentId: EnvironmentId,
  owner: { readonly threadId: ThreadId } | { readonly session: DraftThreadState },
  draft: ComposerThreadDraftState,
  synced: SyncedDraft | undefined,
): SharedDraftContent | null {
  const local = [...draft.images, ...draft.files];
  const localKeys = new Set(local.map(({ id }) => id));
  const attachments = [
    ...local.flatMap((item): SharedDraftAttachment[] => {
      const attachment =
        uploadedAttachment(environmentId, item) ??
        // Uploading again, after a reload or an expiry: the copy the server has still stands.
        synced?.attachments.find(({ key }) => key === item.id)?.attachment;
      return attachment ? [{ key: item.id, attachment }] : [];
    }),
    ...(synced?.attachments ?? []).filter(
      ({ key }) => synced!.missing.includes(key) && !localKeys.has(key),
    ),
  ];
  if (!composerDraftHasUserContent(draft) && attachments.length === 0) return null;
  const records =
    buildMessageContext({
      terminalContexts: draft.terminalContexts.filter(({ text }) => text.trim().length > 0),
      reviewComments: draft.reviewComments,
      previewAnnotations: draft.previewAnnotations,
      threadContexts: draft.threadContexts,
      environmentContexts: draft.environmentContexts,
      replyTo: draft.replyTo,
      attachments: draft.images.map((attachment) => ({ attachment, attachmentId: attachment.id })),
    })?.records ?? [];
  return {
    ...("threadId" in owner
      ? { threadId: owner.threadId }
      : { newThread: newThreadOf(draft, owner.session) }),
    text: draft.prompt,
    attachments,
    contexts: records.filter(({ kind }) => kind !== "image"),
  };
}

const THREAD_PREFIX = sharedThreadDraftId("" as ThreadId);
const threadIdOf = (id: string) =>
  id.startsWith(THREAD_PREFIX) ? (id.slice(THREAD_PREFIX.length) as ThreadId) : null;

/** The local draft behind a shared one, or nothing once it is gone or on another machine. */
function localDraft(environmentId: EnvironmentId, id: string) {
  const threadId = threadIdOf(id);
  const state = useComposerDraftStore.getState();
  if (threadId !== null) {
    const key = scopedThreadKey({ environmentId, threadId });
    return {
      key,
      target: { environmentId, threadId } as ComposerThreadTarget,
      owner: { threadId },
      draft: state.draftsByThreadKey[key],
      session: undefined,
    };
  }
  const session = state.draftThreadsByThreadKey[id];
  if (!session || session.environmentId !== environmentId) return null;
  return {
    key: id,
    target: DraftId.make(id) as ComposerThreadTarget,
    owner: { session },
    draft: state.draftsByThreadKey[id],
    session,
  };
}

function localContent(
  environmentId: EnvironmentId,
  local: ReturnType<typeof localDraft>,
  entry: SyncedDraft | undefined,
): SharedDraftContent | null {
  // A new thread's draft that is starting its thread has been sent.
  if (!local?.draft || local.session?.promotedTo) return null;
  return contentOf(environmentId, local.owner, local.draft, entry);
}

function markOf(...args: Parameters<typeof localContent>): string | null {
  const content = localContent(...args);
  return content && fingerprintOf(content);
}

function readSynced(storage: DraftSyncPort["storage"]): Partial<Record<string, SyncedEnvironment>> {
  try {
    return JSON.parse(storage.getItem(STORAGE_KEY) ?? "{}") as Partial<
      Record<string, SyncedEnvironment>
    >;
  } catch {
    return {};
  }
}

/**
 * Keeps this client's drafts and each server's in step: what is typed here is saved there a moment
 * later, and what another device wrote shows here unless this one has edits of its own, which the
 * server then joins with it. A draft both have in common is never a conflict, whatever its form.
 */
export function createDraftSync(port: DraftSyncPort) {
  const synced = readSynced(port.storage);
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const running = new Map<string, { again: boolean; done: Promise<void> }>();
  /** Saved here, not yet seen in the server's list: missing from it does not mean removed. */
  const unseen = new Set<string>();
  /** The revision removed from here, which the server's list may still show for a moment. */
  const removed = new Map<string, number>();
  const started = new Set<string>();
  let writeTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  /** This sync is changing the draft itself, which is nothing to save. */
  let applying = false;
  const slot = (environmentId: EnvironmentId, id: string) => `${environmentId}\n${id}`;

  const writeSynced = () => {
    if (writeTimer !== null) clearTimeout(writeTimer);
    writeTimer = null;
    try {
      port.storage.setItem(STORAGE_KEY, JSON.stringify(synced));
    } catch {
      // A full storage only costs the next start a merge.
    }
  };
  const setSynced = (environmentId: EnvironmentId, id: string, next: SyncedDraft | null) => {
    const environment = synced[environmentId];
    if (!environment) return;
    if (next === null) delete environment.drafts[id];
    else environment.drafts[id] = next;
    writeTimer ??= setTimeout(writeSynced, 300);
  };

  /**
   * Shows a draft from the server here, over one last seen as `seen`. False when that one was typed
   * in while the pictures loaded: that edit goes to the server first, which joins the two.
   */
  async function apply(
    environmentId: EnvironmentId,
    remote: SharedDraft,
    entry: SyncedDraft | undefined,
    seen: string | null,
  ) {
    const before = localDraft(environmentId, remote.id);
    const images = new Map(before?.draft?.images.map((image) => [image.id, image]));
    const missing: string[] = [];
    const loaded: ComposerImageAttachment[] = [];
    await Promise.all(
      remote.attachments.map(async ({ key, attachment }) => {
        if (attachment.type !== "image" || images.has(key)) return;
        const file = await port.loadImage(environmentId, attachment).catch(() => null);
        if (file === null) {
          missing.push(key);
          return;
        }
        loaded.push({
          type: "image",
          id: key,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          previewUrl: URL.createObjectURL(file),
          file,
          ...("source" in attachment ? { source: attachment.source } : {}),
        } as ComposerImageAttachment);
      }),
    );
    const local = localDraft(environmentId, remote.id);
    if (disposed || markOf(environmentId, local, entry) !== seen) {
      for (const image of loaded) URL.revokeObjectURL(image.previewUrl);
      return false;
    }
    for (const image of loaded) images.set(image.id, image);
    const session =
      remote.newThread &&
      sessionWith(
        local?.session?.projectId === remote.newThread.projectId
          ? local.session
          : {
              ...port.newSession(environmentId, remote, remote.newThread),
              ...(local?.session ? { threadId: local.session.threadId } : {}),
            },
        remote.newThread,
      );
    const files = new Map(local?.draft?.files.map((file) => [file.id, file]));
    const draft = local?.draft;
    const contextThread = threadIdOf(remote.id) ?? session?.threadId ?? (remote.id as ThreadId);
    const records = remote.contexts.flatMap((record) => asKnownContextRecord(record) ?? []);
    const pick = <T>(items: ReadonlyArray<T> | undefined, idOf: (item: T) => string) => {
      const byId = new Map(items?.map((item) => [idOf(item), item]));
      return (id: string) => byId.get(id);
    };
    const terminal = pick(
      draft?.terminalContexts,
      (item) => terminalContextReference(item).contextId,
    );
    const comment = pick(draft?.reviewComments, ({ id }) => reviewCommentContextId(id));
    const annotation = pick(draft?.previewAnnotations, ({ id }) => previewAnnotationContextId(id));
    for (const { key, attachment } of remote.attachments) {
      if (!missing.includes(key)) adoptAttachmentUpload(key, environmentId, attachment.id);
    }
    const kept = new Set(remote.attachments.map(({ key }) => key));
    for (const item of [...(draft?.images ?? []), ...(draft?.files ?? [])]) {
      if (!kept.has(item.id)) forgetAttachmentUpload(item.id);
    }
    const key = local?.key ?? remote.id;
    applying = true;
    applySharedComposerDraft({
      key,
      content: {
        prompt: remote.text,
        images: remote.attachments.flatMap(({ key }) => images.get(key) ?? []),
        files: remote.attachments.flatMap(({ key, attachment }): ComposerFileAttachment[] =>
          attachment.type !== "file"
            ? []
            : [
                files.get(key) ??
                  ({
                    type: "file",
                    id: key,
                    name: attachment.name,
                    mimeType: attachment.mimeType,
                    sizeBytes: attachment.sizeBytes,
                    file: null,
                    uploadedAttachmentId: attachment.id,
                    uploadEnvironmentId: environmentId,
                    ...("source" in attachment ? { source: attachment.source } : {}),
                  } as ComposerFileAttachment),
              ],
        ),
        // One this device attached itself keeps what its record leaves out, such as a drawing.
        terminalContexts: records.flatMap((record) =>
          record.kind === "terminal"
            ? [terminal(record.contextId) ?? terminalContextDraftFromRecord(record, contextThread)]
            : [],
        ),
        reviewComments: records.flatMap((record) =>
          record.kind === "review-comment"
            ? [comment(record.contextId) ?? reviewCommentFromRecord(record)]
            : [],
        ),
        previewAnnotations: records.flatMap((record) =>
          record.kind === "preview-annotation"
            ? [annotation(record.contextId) ?? previewAnnotationFromRecord(record)]
            : [],
        ),
        threadContexts: records.flatMap((record) => (record.kind === "thread" ? [record] : [])),
        environmentContexts: records.flatMap((record) =>
          record.kind === "environment" ? [record] : [],
        ),
        replyTo: remote.contexts.find(isResponseContextRecord) ?? null,
      },
      modelSelection: remote.newThread?.modelSelection,
      session,
    });
    applying = false;
    const after = localDraft(environmentId, remote.id)!;
    if (loaded.length > 0) {
      // Pictures live in memory only until their bytes are stored with the draft.
      void serializeComposerImages(loaded, []).then((stored) =>
        useComposerDraftStore.getState().appendPersistedAttachments(after.target, loaded, stored),
      );
    }
    const next = {
      revision: remote.revision,
      fingerprint: "",
      base: baseOf(remote.revision, remote),
      attachments: remote.attachments,
      missing,
    };
    setSynced(environmentId, remote.id, {
      ...next,
      fingerprint: markOf(environmentId, after, next) ?? "",
    });
    return true;
  }

  function clearLocal(local: NonNullable<ReturnType<typeof localDraft>>) {
    for (const { id } of [...(local.draft?.images ?? []), ...(local.draft?.files ?? [])]) {
      forgetAttachmentUpload(id);
    }
    applying = true;
    useComposerDraftStore.getState().clearComposerContent(local.target);
    applying = false;
  }

  /** Pictures that did not outlast a reload are missing from the draft, not removed from it. */
  function afterReload(entry: SyncedDraft, draft: ComposerThreadDraftState): SyncedDraft {
    const here = new Set([...draft.images, ...draft.files].map(({ id }) => id));
    return {
      ...entry,
      missing: entry.attachments.flatMap(({ key }) => (here.has(key) ? [] : [key])),
    };
  }

  /** One step towards agreeing on a draft. True when there is another to take at once. */
  async function step(environmentId: EnvironmentId, id: string): Promise<boolean> {
    const state = port.remote(environmentId);
    if (state === null) return false;
    if (synced[environmentId]?.storeId !== state.storeId) {
      // A server that lost its drafts did not have them removed.
      synced[environmentId] = { storeId: state.storeId, drafts: {} };
    }
    const key = slot(environmentId, id);
    const listed = state.drafts.get(id);
    const remote = listed && listed.revision > (removed.get(key) ?? 0) ? listed : undefined;
    if (remote) unseen.delete(key);

    const local = localDraft(environmentId, id);
    if (local) {
      // What is on its way out is settled once it leaves or comes back.
      if (useComposerDraftStore.getState().sendingDraftsByThreadKey[local.key]) return false;
      // Keys pasted into a draft stay on this device, and so does the text around them.
      if (hasPendingKeys(local.key)) return false;
    }
    let entry = synced[environmentId].drafts[id];
    if (entry && !started.has(key) && local?.draft) {
      entry = afterReload(entry, local.draft);
      for (const { key: item, attachment } of entry.attachments) {
        if (!entry.missing.includes(item)) {
          adoptAttachmentUpload(item, environmentId, attachment.id);
        }
      }
    }
    started.add(key);
    const content = localContent(environmentId, local, entry);
    const mark = content && fingerprintOf(content);

    if (mark === (entry?.fingerprint ?? null)) {
      if (remote && (!entry || remote.revision > entry.revision || entry.missing.length > 0)) {
        return !(await apply(environmentId, remote, entry, mark));
      }
      if (!remote && entry && !unseen.has(key)) {
        // Sent or discarded on another device.
        setSynced(environmentId, id, null);
        if (local) clearLocal(local);
      }
      return false;
    }

    if (content === null) {
      const reply = await port.remove(environmentId, {
        id,
        clientId: port.clientId,
        revision: entry!.revision,
      });
      if (reply === null) return retry(environmentId, id);
      if (reply.removed) removed.set(key, Math.max(entry!.revision, remote?.revision ?? 0));
      // One another device wrote more in since comes back with those words.
      setSynced(environmentId, id, null);
      return true;
    }

    const saved = await port.save(environmentId, {
      id,
      clientId: port.clientId,
      base: entry?.base ?? null,
      content,
    });
    if (saved === null) return retry(environmentId, id);
    if (!port.remote(environmentId)?.drafts.has(id)) unseen.add(key);
    const common = {
      fingerprint: mark!,
      attachments: content.attachments,
      missing: entry?.missing ?? [],
    };
    if (fingerprintOf(saved) === mark) {
      setSynced(environmentId, id, {
        ...common,
        revision: saved.revision,
        base: baseOf(saved.revision, content),
      });
    } else if (!(await apply(environmentId, saved, entry, mark))) {
      // Typed in since: what was sent is common ground, what the server joined it with is to come.
      const revision = entry?.revision ?? 0;
      setSynced(environmentId, id, { ...common, revision, base: baseOf(revision, content) });
    }
    return true;
  }

  function retry(environmentId: EnvironmentId, id: string) {
    schedule(environmentId, id, RETRY_DELAY_MS);
    return false;
  }

  /** Takes every step there is to take now, one draft's never at the same time. */
  function reconcile(environmentId: EnvironmentId, id: string): Promise<void> {
    const key = slot(environmentId, id);
    clearTimeout(timers.get(key));
    timers.delete(key);
    const current = running.get(key);
    if (current) {
      current.again = true;
      return current.done;
    }
    const run = { again: true, done: Promise.resolve() };
    running.set(key, run);
    run.done = (async () => {
      try {
        while (run.again && !disposed) {
          run.again = false;
          if (await step(environmentId, id)) run.again = true;
        }
      } finally {
        running.delete(key);
      }
    })();
    return run.done;
  }

  function schedule(environmentId: EnvironmentId, id: string, delay: number) {
    const key = slot(environmentId, id);
    if (disposed || timers.has(key)) return;
    timers.set(
      key,
      setTimeout(() => void reconcile(environmentId, id), delay),
    );
  }

  const idOf = (key: string, session: DraftThreadState | undefined) => {
    if (session) return { environmentId: session.environmentId, id: key };
    const ref = parseScopedThreadKey(key);
    return ref && { environmentId: ref.environmentId, id: sharedThreadDraftId(ref.threadId) };
  };

  const stopWatchingDrafts = useComposerDraftStore.subscribe((next, previous) => {
    if (applying) return;
    if (
      next.draftsByThreadKey === previous.draftsByThreadKey &&
      next.draftThreadsByThreadKey === previous.draftThreadsByThreadKey &&
      next.sendingDraftsByThreadKey === previous.sendingDraftsByThreadKey
    ) {
      return;
    }
    const keys = new Set([
      ...Object.keys(next.draftsByThreadKey),
      ...Object.keys(previous.draftsByThreadKey),
      ...Object.keys(next.draftThreadsByThreadKey),
      ...Object.keys(previous.draftThreadsByThreadKey),
      ...Object.keys(previous.sendingDraftsByThreadKey),
    ]);
    for (const key of keys) {
      const [draft, before] = [next.draftsByThreadKey[key], previous.draftsByThreadKey[key]];
      const session = next.draftThreadsByThreadKey[key];
      const sessionBefore = previous.draftThreadsByThreadKey[key];
      if (
        draft === before &&
        session === sessionBefore &&
        next.sendingDraftsByThreadKey[key] === previous.sendingDraftsByThreadKey[key]
      ) {
        continue;
      }
      // A draft that moved to another machine leaves the one it was on.
      for (const owner of [idOf(key, session ?? sessionBefore), idOf(key, sessionBefore)]) {
        if (owner && port.remote(owner.environmentId) !== null) {
          schedule(owner.environmentId, owner.id, TYPING_DELAY_MS);
        }
      }
    }
  });

  const stopWatchingUploads = useAttachmentUploadStore.subscribe((next, previous) => {
    const ready = new Set(
      Object.entries(next.uploadsByImageId).flatMap(([id, upload]) =>
        upload.status === "ready" && previous.uploadsByImageId[id] !== upload ? [id] : [],
      ),
    );
    if (ready.size === 0) return;
    const state = useComposerDraftStore.getState();
    for (const [key, draft] of Object.entries(state.draftsByThreadKey)) {
      if (![...draft.images, ...draft.files].some(({ id }) => ready.has(id))) continue;
      const owner = idOf(key, state.draftThreadsByThreadKey[key]);
      if (owner && port.remote(owner.environmentId) !== null) {
        schedule(owner.environmentId, owner.id, 0);
      }
    }
  });

  return {
    /** The server's drafts changed, or it can be reached again. */
    refresh(environmentId: EnvironmentId): Promise<unknown> {
      const state = port.remote(environmentId);
      if (state === null) return Promise.resolve();
      const store = useComposerDraftStore.getState();
      const local = Object.keys(store.draftsByThreadKey).flatMap((key) => {
        const owner = idOf(key, store.draftThreadsByThreadKey[key]);
        return owner?.environmentId === environmentId ? [owner.id] : [];
      });
      const known = Object.keys(synced[environmentId]?.drafts ?? {});
      const ids = new Set([...state.drafts.keys(), ...local, ...known]);
      // Typing in progress keeps its own pace.
      return Promise.all(
        [...ids]
          .filter((id) => !timers.has(slot(environmentId, id)))
          .map((id) => reconcile(environmentId, id)),
      );
    },
    /** Its drafts left with the machine; the server keeps its own. */
    forget(environmentId: EnvironmentId) {
      delete synced[environmentId];
      writeSynced();
    },
    /** Saves what is waiting now: the page may be about to go. */
    flush() {
      for (const key of timers.keys()) {
        const [environmentId, id] = key.split("\n") as [EnvironmentId, string];
        void reconcile(environmentId, id);
      }
      writeSynced();
    },
    dispose() {
      disposed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      if (writeTimer !== null) clearTimeout(writeTimer);
      stopWatchingDrafts();
      stopWatchingUploads();
    },
  };
}
