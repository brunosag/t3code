import {
  SharedDraft,
  type SharedDraftBase,
  type SharedDraftContent,
  SharedDraftError,
  type SharedDraftEvent,
  type SharedDraftRemoveInput,
  type SharedDraftRemoveResult,
  type SharedDraftSaveInput,
} from "@t3tools/contracts/sharedDraft";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { attachmentStoragePaths } from "./attachmentPaths.ts";
import {
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
} from "./attachmentStore.ts";
import * as ServerConfig from "./config.ts";

/** Far more than anyone leaves unsent; stops a looping client from filling the file. */
const MAX_SHARED_DRAFTS = 500;
/** The upload sweep goes by age, so a draft's files are dated ahead until it lets go of them. */
const HELD_UPLOAD_MS = 10 * 365 * 24 * 60 * 60 * 1000;

const Stored = Schema.fromJsonString(
  Schema.Struct({ storeId: Schema.String, drafts: Schema.Array(SharedDraft) }),
);
const decodeStored = Schema.decodeUnknownEffect(Stored);
const encodeStored = Schema.encodeEffect(Stored);

export class SharedDraftService extends Context.Service<
  SharedDraftService,
  {
    /** Every draft, then each change to one. */
    readonly changes: Stream.Stream<SharedDraftEvent>;
    /** Saves a device's draft, joining it with what another wrote since the two last agreed. */
    readonly save: (input: SharedDraftSaveInput) => Effect.Effect<SharedDraft, SharedDraftError>;
    readonly remove: (
      input: SharedDraftRemoveInput,
    ) => Effect.Effect<SharedDraftRemoveResult, SharedDraftError>;
  }
>()("t3/sharedDrafts/SharedDraftService") {}

function changed(base: ReadonlyArray<string>, side: ReadonlyArray<string>) {
  const most = Math.min(base.length, side.length);
  let start = 0;
  while (start < most && base[start] === side[start]) start += 1;
  let end = 0;
  while (end < most - start && base[base.length - 1 - end] === side[side.length - 1 - end])
    end += 1;
  return { start, end };
}

/** Two edits at different places of a text, or two additions at the same one; null when they collide. */
function joinWithin(base: string[], mine: string[], theirs: string[]): string | null {
  if (base.length === 0) return null;
  const my = changed(base, mine);
  const their = changed(base, theirs);
  const myEnd = base.length - my.end;
  const theirEnd = base.length - their.end;
  if (my.start === myEnd && their.start === theirEnd && myEnd === theirEnd) {
    const added = mine.slice(my.start, mine.length - my.end).join("");
    const theirAdded = theirs.slice(their.start, theirs.length - their.end).join("");
    const joined = theirAdded.includes(added)
      ? theirAdded
      : added.includes(theirAdded)
        ? added
        : theirAdded + added;
    return base.slice(0, my.start).join("") + joined + base.slice(myEnd).join("");
  }
  const [first, firstEnd, firstText, second, secondText] =
    my.start < their.start ? [my, myEnd, mine, their, theirs] : [their, theirEnd, theirs, my, mine];
  if (firstEnd >= second.start) return null;
  return [
    ...firstText.slice(0, firstText.length - first.end),
    ...base.slice(firstEnd, second.start),
    ...secondText.slice(second.start),
  ].join("");
}

/** Joins two edits of one text: each side's changes where they are apart, both versions where they meet. */
export function mergeDraftText(base: string, mine: string, theirs: string): string {
  if (mine === theirs || theirs === base) return mine;
  if (mine === base) return theirs;
  const within = joinWithin(Array.from(base), Array.from(mine), Array.from(theirs));
  if (within !== null) return within;
  const [b, m, t] = [base.split("\n"), mine.split("\n"), theirs.split("\n")];
  const my = changed(b, m);
  const their = changed(b, t);
  const [first, second, firstLines, secondLines] =
    my.start <= their.start ? [my, their, m, t] : [their, my, t, m];
  if (b.length - first.end <= second.start && first.start < second.start) {
    return [
      ...firstLines.slice(0, firstLines.length - first.end),
      ...b.slice(b.length - first.end, second.start),
      ...secondLines.slice(second.start),
    ].join("\n");
  }
  const start = Math.min(my.start, their.start);
  const end = Math.min(my.end, their.end);
  const middle = (lines: ReadonlyArray<string>) =>
    lines.slice(start, lines.length - end).join("\n");
  const [mineMiddle, theirMiddle] = [middle(m), middle(t)];
  const joined = theirMiddle.includes(mineMiddle.trim())
    ? theirMiddle
    : mineMiddle.includes(theirMiddle.trim())
      ? mineMiddle
      : `${theirMiddle}\n\n${mineMiddle}`;
  return [...b.slice(0, start), joined, ...b.slice(b.length - end)].join("\n");
}

function mergeKeyed<T>(
  base: ReadonlyArray<string>,
  mine: ReadonlyArray<T>,
  theirs: ReadonlyArray<T>,
  key: (item: T) => string,
): T[] {
  const mineByKey = new Map(mine.map((item) => [key(item), item]));
  const theirKeys = new Set(theirs.map(key));
  return [
    ...theirs.flatMap((item) => mineByKey.get(key(item)) ?? (base.includes(key(item)) ? [] : item)),
    ...mine.filter((item) => !theirKeys.has(key(item)) && !base.includes(key(item))),
  ];
}

export function mergeDraftContent(
  base: SharedDraftBase | null,
  mine: SharedDraftContent,
  theirs: SharedDraftContent,
): SharedDraftContent {
  return {
    // The newest choice of model and workspace wins.
    ...mine,
    text: mergeDraftText(base?.text ?? "", mine.text, theirs.text),
    attachments: mergeKeyed(
      base?.attachmentKeys ?? [],
      mine.attachments,
      theirs.attachments,
      ({ key }) => key,
    ),
    contexts: mergeKeyed(
      base?.contextIds ?? [],
      mine.contexts,
      theirs.contexts,
      ({ contextId }) => contextId,
    ),
  };
}

/** Who wrote a draft the server joined from two devices' edits. */
const JOINED_CLIENT_ID = "joined";

const pendingUploads = (draft: SharedDraft | undefined) =>
  new Set(
    (draft?.attachments ?? []).flatMap(({ attachment }) =>
      parseThreadSegmentFromAttachmentId(attachment.id) === PENDING_ATTACHMENT_THREAD_SEGMENT
        ? [attachment.id]
        : [],
    ),
  );

const fail = (message: string, cause?: unknown) =>
  new SharedDraftError({ message, ...(cause === undefined ? {} : { cause }) });

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const random = yield* SecureRandom.SecureRandom;
  const config = yield* ServerConfig.ServerConfig;
  const filePath = path.join(config.stateDir, "shared-drafts.json");
  const lock = yield* Semaphore.make(1);
  const events = yield* PubSub.unbounded<SharedDraftEvent>();

  const stored = yield* fileSystem.readFileString(filePath).pipe(
    Effect.option,
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(null),
        onSome: (text) =>
          decodeStored(text).pipe(
            Effect.catch((cause) =>
              // Kept aside: it may hold the only copy of someone's words.
              Effect.logError("Stored drafts are unreadable; starting over.", { cause }).pipe(
                Effect.andThen(fileSystem.rename(filePath, `${filePath}.unreadable`)),
                Effect.ignore,
                Effect.as(null),
              ),
            ),
          ),
      }),
    ),
  );
  const storeId = stored?.storeId ?? (yield* random.uuidV4());
  let drafts: ReadonlyMap<string, SharedDraft> = new Map(
    (stored?.drafts ?? []).map((draft) => [draft.id, draft]),
  );
  let lastRevision = Math.max(0, ...Array.from(drafts.values(), ({ revision }) => revision));

  const datePendingUploads = Effect.fnUntraced(function* (ids: Iterable<string>, at: number) {
    for (const attachmentId of ids) {
      const upload = resolveAttachmentPathById({
        attachmentsDir: config.attachmentsDir,
        attachmentId,
      });
      if (upload === null) continue;
      for (const file of attachmentStoragePaths(upload)) {
        yield* fileSystem.utimes(file, at / 1000, at / 1000).pipe(Effect.ignore);
      }
    }
  });

  const write = Effect.fnUntraced(function* (
    id: string,
    next: SharedDraft | undefined,
    event: SharedDraftEvent,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const previous = drafts.get(id);
    const updated = new Map(drafts);
    if (next === undefined) updated.delete(id);
    else updated.set(id, next);
    const contents = yield* encodeStored({ storeId, drafts: [...updated.values()] }).pipe(
      Effect.mapError((cause) => fail("The draft is invalid.", cause)),
    );
    yield* writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.mapError((cause) => fail("Could not save the draft.", cause)),
    );
    drafts = updated;
    const [before, after] = [pendingUploads(previous), pendingUploads(next)];
    yield* datePendingUploads(after, now + HELD_UPLOAD_MS);
    yield* datePendingUploads(
      [...before].filter((attachmentId) => !after.has(attachmentId)),
      now,
    );
    yield* PubSub.publish(events, event);
  });

  const save: SharedDraftService["Service"]["save"] = Effect.fn("SharedDraftService.save")(
    function* ({ id, clientId, base, content }) {
      const now = yield* Clock.currentTimeMillis;
      const current = drafts.get(id);
      if (current === undefined && drafts.size >= MAX_SHARED_DRAFTS) {
        return yield* fail("There are too many unsent drafts. Discard some first.");
      }
      // A revision this device wrote itself is no conflict: only the reply telling it so was lost.
      const inStep =
        current === undefined ||
        current.revision === base?.revision ||
        current.clientId === clientId;
      const revision = Math.max(lastRevision + 1, now);
      const draft: SharedDraft = {
        id,
        revision,
        // Joined edits are no device's own: one that typed on before it heard of them joins them too.
        clientId: inStep ? clientId : JOINED_CLIENT_ID,
        updatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
        ...(inStep ? content : mergeDraftContent(base, content, current)),
      };
      yield* write(id, draft, { type: "saved", draft });
      lastRevision = revision;
      return draft;
    },
    lock.withPermits(1),
    Effect.uninterruptible,
  );

  const remove: SharedDraftService["Service"]["remove"] = Effect.fn("SharedDraftService.remove")(
    function* ({ id, clientId, revision }) {
      const current = drafts.get(id);
      if (current === undefined) return { removed: true };
      if (current.revision !== revision && current.clientId !== clientId) return { removed: false };
      yield* write(id, undefined, { type: "removed", id });
      return { removed: true };
    },
    lock.withPermits(1),
    Effect.uninterruptible,
  );

  const changes = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribe before reading so a change between the two is not lost.
      const subscription = yield* PubSub.subscribe(events);
      const snapshot: SharedDraftEvent = {
        type: "snapshot",
        storeId,
        drafts: [...drafts.values()],
      };
      return Stream.concat(Stream.succeed(snapshot), Stream.fromSubscription(subscription));
    }),
  );

  return SharedDraftService.of({ changes, save, remove });
});

export const layer = Layer.effect(SharedDraftService, make);
