import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ColabUsage from "./ColabUsageService.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-12-01T15:00:00.000Z");

describe("ColabUsageService helpers", () => {
  it("parses colab usage and sessions outputs including GPU and High-RAM CPU shapes", () => {
    const usage = [
      "Current balance: 1011.26 compute units",
      "Usage rate: 2.20/hr",
      "Active assignments: 2",
    ].join("\n");
    const sessions = [
      "[exp1] m-s-abc | Hardware: L4 | Shape: Standard | Variant: GPU",
      "[job1] m-s-def | Hardware: CPU | Shape: High-RAM | Variant: DEFAULT",
    ].join("\n");

    expect(ColabUsage.parseColabCliOutputs(usage, sessions)).toEqual({
      balance: 1011.26,
      burnPerHour: 2.2,
      activeVms: 2,
      hardware: { L4: 1, "CPU High-RAM": 1 },
    });
  });

  it("extracts historical balance readings and hardware from colab.log", () => {
    const log = [
      "2026-11-23 14:11:29,633 - colab_cli.client - DEBUG - Response Body: )]}'",
      '{"currentBalance":1256.51, "consumptionRateHourly":1.94, "assignmentsCount":1, "eligibleGpus":["L4"]}',
      "2026-11-23 14:11:30,657 - colab_cli.client - DEBUG - Response Body: )]}'",
      '{"assignments":[{"endpoint":"gpu-l4-1","variant":1,"machineShape":0,"accelerator":"L4"}]}',
      "2026-11-23 15:00:00,100 - colab_cli.client - DEBUG - Response Body: )]}'",
      '{"currentBalance":1255.00, "consumptionRateHourly":0, "assignmentsCount":0}',
    ].join("\n");

    const parsed = ColabUsage.parseColabCliLog(log);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      balance: 1256.51,
      burnPerHour: 1.94,
      activeVms: 1,
      hardware: { L4: 1 },
    });
    expect(parsed[1]).toMatchObject({
      balance: 1255,
      burnPerHour: 0,
      activeVms: 0,
    });
    expect(parsed[1]?.hardware).toBeUndefined();
  });

  it("compacts flat idle stretches while keeping spend, refill, and VM-transition points", () => {
    const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
    const readings = [
      { at: iso(START - 3 * HOUR), balance: 1000, burnPerHour: 0, activeVms: 0 },
      {
        at: iso(START - 2.8 * HOUR),
        balance: 1000,
        burnPerHour: 0,
        activeVms: 0,
      },
      {
        at: iso(START - 2.6 * HOUR),
        balance: 998,
        burnPerHour: 2,
        activeVms: 1,
        hardware: { L4: 1 },
      },
      { at: iso(START - 2.5 * HOUR), balance: 998, burnPerHour: 0, activeVms: 0 },
      { at: iso(START), balance: 998, burnPerHour: 0, activeVms: 0 },
    ];

    const compacted = ColabUsage.compactColabReadings(readings, START);
    expect(compacted.map((r) => r.balance)).toEqual([1000, 998, 998, 998]);
    expect(compacted[1]?.hardware).toEqual({ L4: 1 });
  });
});

const testLayer = ServerConfig.layerTest(process.cwd(), { prefix: "colab-usage-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(Layer.succeed(HostProcess.Platform, "linux")),
  Layer.provideMerge(Layer.succeed(HostProcess.Environment, {})),
);

it.effect("seeds from colab.log, records polls, preserves history on error, and saves config", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(START);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cfg = yield* ServerConfig.ServerConfig;
    const seedPath = path.join(cfg.stateDir, "seed-colab.log");
    yield* fs.writeFileString(
      seedPath,
      [
        "2026-11-30 10:00:00,000 - colab_cli.client - DEBUG - Response Body: )]}'",
        '{"currentBalance":1050.5, "consumptionRateHourly":0, "assignmentsCount":0}',
      ].join("\n"),
    );

    let outcome: ColabUsage.ColabPollOutcome = {
      kind: "ok",
      result: { balance: 1011.25, burnPerHour: 1.94, activeVms: 1, hardware: { L4: 1 } },
    };

    const service = yield* ColabUsage.make({
      poller: () => Effect.succeed(outcome),
      seedLogPath: seedPath,
      startBackgroundPoll: false,
    });

    // Seeded immediately before first poll.
    const initial = yield* service.snapshot;
    expect(initial.available).toBe(true);
    expect(initial.readings).toHaveLength(1);
    expect(initial.balance).toBe(1050.5);

    // Poll appends live reading.
    const polled = yield* service.get({ refresh: true });
    expect(polled.balance).toBe(1011.25);
    expect(polled.hardware).toEqual({ L4: 1 });
    expect(polled.readings).toHaveLength(2);

    // Transient poll error retains balance and history.
    yield* TestClock.setTime(START + HOUR);
    outcome = { kind: "error", message: "laptop offline" };
    const errored = yield* service.get({ refresh: true });
    expect(errored.balance).toBe(1011.25);
    expect(errored.readings).toHaveLength(2);
    expect(errored.error).toBe("laptop offline");

    // Config updates persist across restart.
    const configured = yield* service.updateConfig({ monthlyGrant: 1000, billingDay: 15 });
    expect(configured.config).toEqual({ monthlyGrant: 1000, billingDay: 15 });

    yield* TestClock.setTime(START + DAY);
    const restarted = yield* ColabUsage.make({
      poller: () => Effect.succeed({ kind: "unavailable" }),
      seedLogPath: path.join(cfg.stateDir, "missing.log"),
      startBackgroundPoll: false,
    });
    const afterRestart = yield* restarted.snapshot;
    expect(afterRestart.available).toBe(true);
    expect(afterRestart.config).toEqual({ monthlyGrant: 1000, billingDay: 15 });
    expect(afterRestart.readings).toHaveLength(2);

    // Clearing config removes fields cleanly.
    const cleared = yield* restarted.updateConfig({ monthlyGrant: null, billingDay: null });
    expect(cleared.config).toEqual({});
  }).pipe(Effect.provide(testLayer)),
);
