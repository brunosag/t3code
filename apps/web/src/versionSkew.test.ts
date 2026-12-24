import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const branding = vi.hoisted(() => ({ APP_VERSION: "0.0.34" }));
vi.mock("./branding", () => branding);

import {
  isServerUpdateUnavailable,
  manualServerUpdateCommand,
  resolveVersionMismatch,
} from "./versionSkew";

const MISMATCH_HINT =
  "Version mismatch. Try syncing the client and server to the same T3 Code version.";

describe("versionSkew", () => {
  it("updates only the proven install and safely quotes its paths", () => {
    expect(manualServerUpdateCommand("0.0.45", { kind: "npm-global", prefix: "/opt/node" })).toBe(
      "npm install --global --prefix '/opt/node' t3@0.0.45",
    );
    expect(
      manualServerUpdateCommand("0.0.45", { kind: "npm-global", prefix: "/opt/maria's node" }),
    ).toBe("npm install --global --prefix '/opt/maria'\\''s node' t3@0.0.45");
    expect(
      manualServerUpdateCommand("0.0.45", {
        kind: "t3-launcher",
        launcher: "t3",
        baseDir: "/home/u/.t3",
      }),
    ).toBe("'t3' update --base-dir '/home/u/.t3' 0.0.45");
    expect(
      manualServerUpdateCommand("0.0.45", {
        kind: "t3-launcher",
        launcher: "/opt/maria's bin/t3",
        baseDir: "/data/t3 home",
      }),
    ).toBe("'/opt/maria'\\''s bin/t3' update --base-dir '/data/t3 home' 0.0.45");
  });
  beforeEach(() => {
    branding.APP_VERSION = "0.0.34";
  });

  it("returns a mismatch when the server is behind the client", () => {
    expect(resolveVersionMismatch("0.0.33")).toEqual({
      clientVersion: "0.0.34",
      serverVersion: "0.0.33",
      hint: MISMATCH_HINT,
    });
  });

  it("does not warn when the server is ahead of the client", () => {
    expect(resolveVersionMismatch("0.0.35")).toBeNull();
    expect(resolveVersionMismatch("9.9.9")).toBeNull();
  });

  it.each(["0.0.34-nightly.20260823.1124"])(
    "warns when nightly server %s is behind a nightly client on the same release",
    (serverVersion) => {
      branding.APP_VERSION = "0.0.34-nightly.20260824.1125";

      expect(resolveVersionMismatch(serverVersion)).toEqual({
        clientVersion: "0.0.34-nightly.20260824.1125",
        serverVersion,
        hint: MISMATCH_HINT,
      });
    },
  );

  it("does not warn when a fork server carries the desktop release core", () => {
    branding.APP_VERSION = "0.0.41-nightly.20260913.2";

    // The fork's server runtime never reaches npm, so its version has to carry
    // the same core as the fork's desktop builds. On the release core the client
    // reads it as older and offers an update the fork can never honor.
    expect(resolveVersionMismatch("0.0.41-fork.3843f07b5")).toBeNull();
    expect(resolveVersionMismatch("0.0.40-fork.3843f07b5")).not.toBeNull();
  });

  it("hides the update affordance for a build with no releases of its own", () => {
    const descriptor = (serverUpdateUnavailable?: boolean) => ({
      environment: {
        environmentId: EnvironmentId.make("environment-fork"),
        label: "vps",
        platform: { os: "linux", arch: "x64" } as const,
        serverVersion: "0.0.41-fork.b4afb578a",
        capabilities: {
          repositoryIdentity: true,
          // The capability still names the launcher; it is the missing release
          // channel that makes every client action wrong.
          serverSelfUpdate: "boot-service" as const,
          ...(serverUpdateUnavailable === undefined ? {} : { serverUpdateUnavailable }),
        },
      },
    });

    expect(isServerUpdateUnavailable(descriptor(true))).toBe(true);
    expect(isServerUpdateUnavailable(descriptor())).toBe(false);
    expect(isServerUpdateUnavailable(descriptor(false))).toBe(false);
    expect(isServerUpdateUnavailable(null)).toBe(false);
  });
});
