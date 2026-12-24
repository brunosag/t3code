import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { makeClaudeDefaultWindows, parseClaudeDefaultWindow } from "./claudeDefaultWindows.ts";

const hostPath = process.env.PATH;
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

it.each([
  ["Auto-compact window for Opus 5.6: auto (400k tokens)\nAuto-compact summarizes", 400_000],
  ["Auto-compact window for Opus 5.6: auto (1.5m tokens)", 1_500_000],
  ["Auto-compact window for Opus 5.6: 1m tokens (default for this model)", null],
  ["Auto-compact window for Haiku 4.5: auto\nAuto-compact summarizes", null],
  ["Auto-compact window for Opus 5.6: tuned", undefined],
  ["Unknown command: /autocompact", undefined],
])("parses %j", (output, expected) => {
  assert.strictEqual(parseClaudeDefaultWindow(output), expected);
});

it.effect("asks as Claude Code itself, saves the windows and keeps them when a read fails", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-windows-" });
    const binaryPath = path.join(directory, "claude.mjs");
    const replyFile = path.join(directory, "reply");
    yield* fileSystem.writeFileString(
      binaryPath,
      [
        "#!/usr/bin/env node",
        'import * as fs from "node:fs";',
        'const model = process.argv[process.argv.indexOf("--model") + 1];',
        "const env = process.env;",
        "const tuned = !env.CLAUDE_CODE_ENTRYPOINT && !env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;",
        'const reply = fs.readFileSync(process.env.REPLY_FILE, "utf8");',
        'console.log(!tuned ? "Auto-compact window for X: 1m tokens" : model === "old" ? "Auto-compact window for Old: auto" : reply);',
      ].join("\n"),
    );
    yield* fileSystem.chmod(binaryPath, 0o755);
    const options = {
      settings: yield* decodeClaudeSettings({ binaryPath, homePath: directory }),
      environment: {
        PATH: hostPath,
        REPLY_FILE: replyFile,
        CLAUDE_CODE_ENTRYPOINT: "t3-code",
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: "900000",
      },
      cwd: directory,
      cacheFile: path.join(directory, "cache", "windows.json"),
    };
    const reply = (text: string) => fileSystem.writeFileString(replyFile, text);

    const first = yield* makeClaudeDefaultWindows(options);
    yield* reply("Auto-compact window for New: auto (400k tokens)");
    yield* first.refresh("1.0.0", ["new", "old"]);
    assert.deepEqual(yield* first.windows, { new: 400_000 });

    // The same version is not asked again; an update is.
    yield* reply("Auto-compact window for New: auto (300k tokens)");
    yield* first.refresh("1.0.0", ["new", "old"]);
    assert.deepEqual(yield* first.windows, { new: 400_000 });
    yield* first.refresh("1.0.1", ["new", "old"]);
    assert.deepEqual(yield* first.windows, { new: 300_000 });
    assert.isFalse(yield* first.failed);

    const restarted = yield* makeClaudeDefaultWindows(options);
    assert.deepEqual(yield* restarted.windows, { new: 300_000 });
    yield* reply("Something else entirely");
    yield* restarted.refresh("1.0.2", ["new"]);
    assert.isTrue(yield* restarted.failed);
    assert.deepEqual(yield* restarted.windows, { new: 300_000 });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
