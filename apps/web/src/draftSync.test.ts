import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type SharedDraft,
  type SharedDraftContent,
  sharedThreadDraftId,
} from "@t3tools/contracts/sharedDraft";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "./composerDraftStore";
import { createDraftSync } from "./draftSync";
import { useAttachmentUploadStore } from "./lib/attachmentUploadQueue";
import { createMemoryStorage } from "./lib/storage";

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("thread");
const target = { environmentId, threadId };
const id = sharedThreadDraftId(threadId);
const initial = useComposerDraftStore.getState();

/** The server, as this client sees it: its list, and what the other device does to it. */
function setup() {
  let revision = 0;
  let drafts = new Map<string, SharedDraft>();
  const storage = createMemoryStorage() as unknown as Storage;
  const loadImage = vi.fn(
    async (): Promise<File | null> => new File(["png"], "photo.png", { type: "image/png" }),
  );
  const put = (draftId: string, content: SharedDraftContent, clientId = "phone") => {
    const draft = { ...content, id: draftId, clientId, revision: ++revision, updatedAt: "" };
    drafts = new Map(drafts).set(draftId, draft);
    return draft;
  };
  const drop = (draftId: string) => {
    drafts = new Map(drafts);
    drafts.delete(draftId);
  };
  const save = vi.fn(async (_: EnvironmentId, input: Parameters<typeof put>[1] & object) => {
    const { id, content, clientId, base } = input as never as {
      id: string;
      content: SharedDraftContent;
      clientId: string;
      base: { revision: number } | null;
    };
    const current = drafts.get(id);
    const joined =
      current && current.revision !== base?.revision && current.clientId !== clientId
        ? { ...content, text: `${current.text}\n\n${content.text}` }
        : content;
    return put(id, joined, clientId);
  });
  const remove = vi.fn(async (_: EnvironmentId, input: { id: string }) => {
    drop(input.id);
    return { removed: true };
  });
  const start = () =>
    createDraftSync({
      clientId: "desktop",
      storage,
      remote: () => ({ storeId: "store", drafts }),
      save: save as never,
      remove,
      loadImage,
      newSession: (_, __, { projectId, createdAt }) => ({
        threadId: ThreadId.make("reserved"),
        environmentId,
        projectId,
        logicalProjectKey: "project",
        createdAt,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        envMode: "local",
        startFromOrigin: false,
      }),
    });
  return { start, put, drop, save, remove, loadImage, drafts: () => drafts };
}

const content = (text: string, rest?: Partial<SharedDraftContent>): SharedDraftContent => ({
  threadId,
  text,
  attachments: [],
  contexts: [],
  ...rest,
});
const store = () => useComposerDraftStore.getState();
const prompt = () => store().getComposerDraft(target)?.prompt ?? "";

beforeEach(() => {
  vi.useFakeTimers();
  URL.createObjectURL ??= () => "blob:test";
  URL.revokeObjectURL ??= () => {};
  useComposerDraftStore.setState(initial, true);
  useAttachmentUploadStore.setState({ uploadsByImageId: {} });
});
afterEach(() => vi.useRealTimers());

it("saves what is typed, shows what another device wrote and clears what it sent", async () => {
  const server = setup();
  const sync = server.start();
  store().setPrompt(target, "from the desk");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(server.drafts().get(id)?.text).toBe("from the desk");

  server.put(id, content("from the desk and the phone"));
  await sync.refresh(environmentId);
  expect(prompt()).toBe("from the desk and the phone");

  server.drop(id);
  await sync.refresh(environmentId);
  expect(prompt()).toBe("");
  expect(server.save).toHaveBeenCalledTimes(1);
  expect(server.remove).not.toHaveBeenCalled();
  sync.dispose();
});

it("never replaces words typed here, and takes the joined draft once the server has them", async () => {
  const server = setup();
  const sync = server.start();
  store().setPrompt(target, "base");
  await vi.advanceTimersByTimeAsync(1_000);

  store().setPrompt(target, "mine");
  server.put(id, content("theirs"));
  await sync.refresh(environmentId);
  expect(prompt()).toBe("mine");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(prompt()).toBe("theirs\n\nmine");
  sync.dispose();
});

it("keeps a draft whose server lost it, and one typed offline while another device sent it", async () => {
  const server = setup();
  const first = server.start();
  store().setPrompt(target, "written before");
  await vi.advanceTimersByTimeAsync(1_300);
  first.dispose();

  store().setPrompt(target, "written before, and offline");
  server.drop(id);
  const second = server.start();
  await second.refresh(environmentId);
  expect(prompt()).toBe("written before, and offline");
  expect(server.drafts().get(id)?.text).toBe("written before, and offline");
  second.dispose();
});

it("discarding here removes it everywhere", async () => {
  const server = setup();
  const sync = server.start();
  server.put(id, content("from the phone"));
  await sync.refresh(environmentId);
  store().clearComposerContent(target);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(server.drafts().size).toBe(0);
  expect(prompt()).toBe("");
  sync.dispose();
});

it("opens a new thread's draft from another device, with its model, workspace and photo", async () => {
  const server = setup();
  const sync = server.start();
  const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt" };
  const photo = {
    key: "photo",
    attachment: {
      type: "image" as const,
      id: "pending-1",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 3,
    },
  };
  const { threadId: _, ...unowned } = content("start this", { attachments: [photo] });
  server.loadImage.mockResolvedValueOnce(null);
  server.put("draft-1", {
    ...unowned,
    newThread: {
      projectId: ProjectId.make("project"),
      createdAt: "2026-12-22T12:00:00.000Z",
      modelSelection: model,
      workspace: { envMode: "worktree", branch: null, worktreePath: null, startFromOrigin: true },
    },
  });
  await sync.refresh(environmentId);
  const draftId = DraftId.make("draft-1");
  expect(store().getDraftSession(draftId)).toMatchObject({
    envMode: "worktree",
    startFromOrigin: true,
    workspaceExplicit: true,
  });
  expect(store().getComposerDraft(draftId)).toMatchObject({
    prompt: "start this",
    activeProvider: "codex",
    images: [],
  });
  // The photo that would not load is still the draft's, and shows once it does.
  store().setPrompt(draftId, "start this now");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(server.drafts().get("draft-1")?.attachments).toEqual([photo]);
  await sync.refresh(environmentId);
  expect(
    store()
      .getComposerDraft(draftId)
      ?.images.map((image) => image.id),
  ).toEqual(["photo"]);
  expect(server.drafts().get("draft-1")?.attachments).toEqual([photo]);
  sync.dispose();
});

it("a draft moved to another machine leaves this one", async () => {
  const server = setup();
  const sync = server.start();
  const draftId = DraftId.make("draft-2");
  const from = { environmentId, projectId: ProjectId.make("project") };
  store().setProjectDraftThreadId(from, draftId);
  store().setPrompt(draftId, "moving");
  await vi.advanceTimersByTimeAsync(1_000);
  store().setDraftThreadContext(draftId, {
    projectRef: { environmentId: EnvironmentId.make("other"), projectId: ProjectId.make("p2") },
  });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(server.remove).toHaveBeenCalledWith(
    environmentId,
    expect.objectContaining({ id: draftId }),
  );
  sync.dispose();
});
