import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { claudeSetupToken, makeClaudeReplyLimits } from "./claudeReplyLimits.ts";

const window = (id: "five_hour" | "seven_day", usedPercent: number, resetsAt: string) => ({
  id,
  kind: id === "five_hour" ? ("session" as const) : ("weekly" as const),
  label: id,
  usedPercent,
  resetsAt,
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "Claude limits from replies",
  (it) => {
    it.effect("survive a restart, empty after their reset, and stay with their own login", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cacheFile = path.join(yield* fileSystem.makeTempDirectoryScoped(), "limits/a.json");
        const first = yield* makeClaudeReplyLimits({ token: "one", cacheFile });
        expect((yield* first.read).unavailable?.reason).toBe("probeFailed");
        // The test clock starts at the epoch.
        yield* first.record({
          checkedAt: "1969-12-31T00:00:00.000Z",
          windows: [
            window("five_hour", 80, "1969-12-31T12:00:00.000Z"),
            window("seven_day", 40, "1970-01-02T00:00:00.000Z"),
          ],
        });

        const restarted = yield* (yield* makeClaudeReplyLimits({ token: "one", cacheFile })).read;
        expect(restarted.unavailable).toBeUndefined();
        expect(restarted.windows.map(({ id, usedPercent }) => [id, usedPercent])).toEqual([
          ["five_hour", 0],
          ["seven_day", 40],
        ]);
        const other = yield* (yield* makeClaudeReplyLimits({ token: "two", cacheFile })).read;
        expect(other.windows).toEqual([]);
        expect(other.credentialFingerprint).not.toBe(restarted.credentialFingerprint);
        expect(yield* fileSystem.readFileString(cacheFile)).not.toContain('"one"');
      }),
    );

    it("does not take a gateway or API key login for the token's", () => {
      const CLAUDE_CODE_OAUTH_TOKEN = "token";
      expect(claudeSetupToken({ CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY: "" })).toBe("token");
      expect(
        claudeSetupToken({ CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_BASE_URL: "https://hub" }),
      ).toBeUndefined();
    });
  },
);
