import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

/** Removes the least recently touched files once `directory` is over budget; returns the bytes left. */
export const pruneCacheDirectory = Effect.fn("pruneCacheDirectory")(function* (
  directory: string,
  budgetBytes: number,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fileSystem.readDirectory(directory);
  const entries = yield* Effect.forEach(names, (name) => {
    const file = path.join(directory, name);
    return fileSystem.stat(file).pipe(
      Effect.map((info) => ({
        file,
        size: Number(info.size),
        readAt: Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() }),
      })),
      Effect.option,
    );
  });
  const files = entries.flatMap((entry) => (Option.isSome(entry) ? [entry.value] : []));
  let total = files.reduce((sum, entry) => sum + entry.size, 0);
  if (total > budgetBytes) {
    // Well below the budget, so a full cache isn't rescanned on every write.
    const target = budgetBytes * 0.75;
    for (const entry of files.toSorted((a, b) => a.readAt - b.readAt)) {
      if (total <= target) break;
      yield* fileSystem.remove(entry.file, { force: true }).pipe(Effect.ignore);
      total -= entry.size;
    }
  }
  return total;
});
