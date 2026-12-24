// oxlint-disable effecttsgo/node-builtin-import -- the upload's own date is what the sweep reads.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type SharedDraftContent, sharedThreadDraftId } from "@t3tools/contracts/sharedDraft";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { createPendingAttachmentId, sweepStalePendingAttachments } from "./attachmentStore.ts";
import * as ServerConfig from "./config.ts";
import * as SharedDrafts from "./sharedDrafts.ts";

const NOW = 1_800_000_000_000;
const threadId = ThreadId.make("thread-1");
const id = sharedThreadDraftId(threadId);
const content = (text: string, rest?: Partial<SharedDraftContent>): SharedDraftContent => ({
  threadId,
  text,
  attachments: [],
  contexts: [],
  ...rest,
});
const baseOf = (revision: number, text: string) => ({
  revision,
  text,
  attachmentKeys: [],
  contextIds: [],
});

const platform = Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom);
const layer = platform.pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-shared-drafts-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  ),
);

it.layer(layer)("SharedDraftService", (it) => {
  it.effect("keeps each device's words, across a restart", () =>
    Effect.gen(function* () {
      const drafts = yield* SharedDrafts.make;
      const events = yield* drafts.changes.pipe(
        Stream.takeUntil((event) => event.type === "removed"),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      const first = yield* drafts.save({
        id,
        clientId: "desktop",
        base: null,
        content: content("one\n\ntwo"),
      });
      const phone = yield* drafts.save({
        id,
        clientId: "phone",
        base: baseOf(first.revision, first.text),
        content: content("one\n\ntwo and more"),
      });
      const joined = yield* drafts.save({
        id,
        clientId: "desktop",
        base: baseOf(first.revision, first.text),
        content: content("zero\none\n\ntwo"),
      });
      assert.strictEqual(joined.text, "zero\none\n\ntwo and more");
      // The desktop typed on before it heard of the join: what it sent is common ground, the rest joins.
      const typedOn = yield* drafts.save({
        id,
        clientId: "desktop",
        base: baseOf(first.revision, "zero\none\n\ntwo"),
        content: content("zero!\none\n\ntwo"),
      });
      assert.strictEqual(typedOn.text, "zero!\none\n\ntwo and more");

      const restarted = yield* SharedDrafts.make;
      // The phone sent what it had; the desktop had written more since, which stays.
      const stale = yield* restarted.remove({ id, clientId: "phone", revision: phone.revision });
      assert.isFalse(stale.removed);

      yield* drafts.remove({ id, clientId: "phone", revision: typedOn.revision });
      const seen = yield* Fiber.join(events);
      assert.deepStrictEqual(
        seen.map((event) => event.type),
        ["snapshot", "saved", "saved", "saved", "saved", "removed"],
      );
    }),
  );

  it.effect("holds a draft's uploads past the sweep until it lets go of them", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const drafts = yield* SharedDrafts.make;
      const uploadId = createPendingAttachmentId();
      const file = NodePath.join(attachmentsDir, `${uploadId}.png`);
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      NodeFS.writeFileSync(file, "png");
      const nextWeek = NOW + 7 * 24 * 60 * 60 * 1000;
      const sweep = () => sweepStalePendingAttachments({ attachmentsDir, nowMs: nextWeek });

      const saved = yield* drafts.save({
        id: "new-draft",
        clientId: "phone",
        base: null,
        content: content("", {
          attachments: [
            {
              key: "photo",
              attachment: {
                type: "image",
                id: uploadId,
                name: "photo.png",
                mimeType: "image/png",
                sizeBytes: 3,
              },
            },
          ],
        }),
      });
      sweep();
      assert.isTrue(NodeFS.existsSync(file));

      yield* drafts.remove({ id: saved.id, clientId: "phone", revision: saved.revision });
      assert.isTrue(NodeFS.existsSync(file));
      sweep();
      assert.isFalse(NodeFS.existsSync(file));
    }),
  );
});

it("joins two edits of one draft without losing or repeating words", () => {
  const merge = SharedDrafts.mergeDraftText;
  assert.strictEqual(merge("a\nb\nc", "a\nb\nc\nd", "z\na\nb\nc"), "z\na\nb\nc\nd");
  assert.strictEqual(merge("a\nb\nc", "A\nb\nc", "a\nb\nC"), "A\nb\nC");
  assert.strictEqual(merge("", "mine", "theirs"), "theirs\n\nmine");
  assert.strictEqual(merge("", "hello world", "hello"), "hello world");
  assert.strictEqual(merge("a\nb", "a", "a\nb more"), "a\nb more");
  assert.strictEqual(merge("a", "a", "b"), "b");
  assert.strictEqual(
    merge("fix the bug", "please fix the bug", "fix the bug now"),
    "please fix the bug now",
  );
  assert.strictEqual(merge("fix it", "fix it today", "fix it well"), "fix it well today");
  assert.strictEqual(merge("fix it", "fix it today", "fix it to"), "fix it today");
  assert.strictEqual(merge("one 👍 two", "one 👎 two", "one 👍 two!"), "one 👎 two!");
  assert.strictEqual(merge("red\nend", "blue\nend", "green\nend"), "green\n\nblue\nend");
});
