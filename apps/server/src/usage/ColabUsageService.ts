import * as NodeOS from "node:os";

import {
  ColabUsageConfig,
  type ColabUsageGetInput,
  ColabUsageReading,
  type ColabUsageSnapshot,
  type ColabUsageUpdateConfigInput,
} from "@t3tools/contracts/colabUsage";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const KEEP_MS = 120 * DAY;
const RECENT_WINDOW_MS = 7 * DAY;
const POLL_INTERVAL = Duration.minutes(10);
const CLI_TIMEOUT = Duration.seconds(20);

const StoredColabHistory = Schema.Struct({
  version: Schema.Literal(1),
  readings: Schema.Array(ColabUsageReading),
  config: ColabUsageConfig,
});
type StoredColabHistory = typeof StoredColabHistory.Type;
const StoredColabHistoryJson = Schema.fromJsonString(StoredColabHistory);
const decodeStored = Schema.decodeUnknownOption(StoredColabHistoryJson);
const encodeStored = Schema.encodeSync(StoredColabHistoryJson);

export interface ColabPollResult {
  readonly balance: number;
  readonly burnPerHour: number;
  readonly activeVms: number;
  readonly hardware: Record<string, number>;
}

export type ColabPollOutcome =
  | { readonly kind: "ok"; readonly result: ColabPollResult }
  | { readonly kind: "unavailable" }
  | { readonly kind: "error"; readonly message: string };

export type ColabPoller = () => Effect.Effect<ColabPollOutcome>;

function sameHardware(
  left: Readonly<Record<string, number>> | undefined,
  right: Readonly<Record<string, number>> | undefined,
): boolean {
  const a = left ?? {};
  const b = right ?? {};
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => a[key] === b[key]);
}

/**
 * Keeps 120 days of readings while coalescing flat idle stretches so both disk and RPC payloads
 * stay compact without dropping any refill, expiration, or VM-transition point.
 */
export function compactColabReadings(
  readings: ReadonlyArray<ColabUsageReading>,
  now: number,
): ColabUsageReading[] {
  const cutoff = now - KEEP_MS;
  const sorted = [...readings]
    .filter((r) => {
      const at = Date.parse(r.at);
      return Number.isFinite(at) && at >= cutoff;
    })
    .toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));

  if (sorted.length <= 2) return sorted;

  const kept: ColabUsageReading[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const curr = sorted[i]!;
    const isLast = i === sorted.length - 1;
    if (kept.length === 0 || isLast) {
      kept.push(curr);
      continue;
    }
    const prev = kept.at(-1)!;
    const currAt = Date.parse(curr.at);
    const prevAt = Date.parse(prev.at);
    const recent = now - currAt <= RECENT_WINDOW_MS;
    const minInterval = recent ? HOUR : 6 * HOUR;
    const minDelta = recent ? 0.25 : 1;
    const delta = Math.abs(curr.balance - prev.balance);
    const vmChanged =
      curr.activeVms !== prev.activeVms || !sameHardware(curr.hardware, prev.hardware);

    if (delta >= minDelta || vmChanged || currAt - prevAt >= minInterval) {
      kept.push(curr);
    }
  }
  return kept;
}

export function parseColabCliOutputs(
  usageText: string,
  sessionsText: string,
): ColabPollResult | null {
  const balanceMatch = usageText.match(/Current balance:\s*([0-9.]+)/);
  if (!balanceMatch) return null;
  const balance = Number(balanceMatch[1]);
  if (!Number.isFinite(balance)) return null;
  const burnPerHour = Number(usageText.match(/Usage rate:\s*([0-9.]+)/)?.[1] ?? 0);
  const activeCount = Number(usageText.match(/Active assignments:\s*(\d+)/)?.[1] ?? 0);

  const hardware: Record<string, number> = {};
  let sessionLines = 0;
  for (const rawLine of sessionsText.split("\n")) {
    const line = rawLine.trim();
    if (!/^\[[^\]]+\]\s+/.test(line)) continue;
    sessionLines += 1;
    const hw = line.match(/Hardware:\s*([^|]+)/)?.[1]?.trim() ?? "CPU";
    const shape = line.match(/Shape:\s*([^|]+)/)?.[1]?.trim() ?? "";
    const label = shape && shape !== "Standard" ? `${hw} ${shape}` : hw;
    hardware[label] = (hardware[label] ?? 0) + 1;
  }

  return {
    balance,
    burnPerHour: Number.isFinite(burnPerHour) ? Math.max(0, burnPerHour) : 0,
    activeVms: Math.max(activeCount, sessionLines),
    hardware,
  };
}

function parseLocalLogTimestamp(stamp: string): number {
  const match = stamp.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  if (!match) return Number.NaN;
  // oxlint-disable-next-line effecttsgo/global-date -- readings are stamped with the wall clock.
  return new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  ).getTime();
}

function hardwareLabelFromAssignment(assignment: {
  readonly accelerator?: unknown;
  readonly machineShape?: unknown;
}): string {
  const rawAccel = typeof assignment.accelerator === "string" ? assignment.accelerator.trim() : "";
  const hw = rawAccel && rawAccel !== "NONE" ? rawAccel : "CPU";
  const highMem = assignment.machineShape === 1 || assignment.machineShape === "HIGHMEM";
  return highMem ? `${hw} High-RAM` : hw;
}

/**
 * Extracts historical balance readings (with nearby assignment hardware) from google-colab-cli's
 * debug log (`~/.config/colab-cli/colab.log`) so first-time setup starts with real history.
 */
export function parseColabCliLog(raw: string): ColabUsageReading[] {
  const assignmentPattern =
    /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),\d+ - colab_cli\.client - DEBUG - Response Body: \)\]\}'\r?\n(\{"assignments":\[[^\n]*\})/g;
  const assignmentEvents: Array<{
    readonly at: number;
    readonly hardware: Record<string, number>;
  }> = [];
  for (const match of raw.matchAll(assignmentPattern)) {
    const at = parseLocalLogTimestamp(match[1]!);
    if (!Number.isFinite(at)) continue;
    try {
      const parsed = JSON.parse(match[2]!) as {
        assignments?: ReadonlyArray<Record<string, unknown>>;
      };
      const hardware: Record<string, number> = {};
      for (const item of parsed.assignments ?? []) {
        const label = hardwareLabelFromAssignment(item);
        hardware[label] = (hardware[label] ?? 0) + 1;
      }
      assignmentEvents.push({ at, hardware });
    } catch {
      // Ignore truncated debug lines.
    }
  }

  const ccuPattern =
    /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),\d+ - colab_cli\.client - DEBUG - Response Body: \)\]\}'\r?\n(\{"currentBalance":[^\n]+\})/g;
  const readings: ColabUsageReading[] = [];
  for (const match of raw.matchAll(ccuPattern)) {
    const at = parseLocalLogTimestamp(match[1]!);
    if (!Number.isFinite(at)) continue;
    try {
      const parsed = JSON.parse(match[2]!) as {
        currentBalance?: number;
        consumptionRateHourly?: number;
        assignmentsCount?: number;
      };
      if (typeof parsed.currentBalance !== "number" || !Number.isFinite(parsed.currentBalance)) {
        continue;
      }
      const activeVms =
        typeof parsed.assignmentsCount === "number" && Number.isFinite(parsed.assignmentsCount)
          ? Math.max(0, Math.round(parsed.assignmentsCount))
          : 0;

      // Match the closest assignments list within 5 minutes when VMs are active.
      let hardware: Record<string, number> | undefined;
      if (activeVms > 0) {
        let bestDist = 5 * 60_000;
        for (const event of assignmentEvents) {
          const dist = Math.abs(event.at - at);
          if (dist <= bestDist && Object.keys(event.hardware).length > 0) {
            bestDist = dist;
            hardware = event.hardware;
          }
        }
      }

      readings.push({
        at: DateTime.formatIso(DateTime.makeUnsafe(at)),
        balance: Math.max(0, parsed.currentBalance),
        burnPerHour:
          typeof parsed.consumptionRateHourly === "number" &&
          Number.isFinite(parsed.consumptionRateHourly)
            ? Math.max(0, parsed.consumptionRateHourly)
            : 0,
        activeVms,
        ...(hardware && Object.keys(hardware).length > 0 ? { hardware } : {}),
      });
    } catch {
      // Ignore malformed lines.
    }
  }

  return readings;
}

export class ColabUsage extends Context.Service<
  ColabUsage,
  {
    readonly snapshot: Effect.Effect<ColabUsageSnapshot>;
    readonly refresh: Effect.Effect<void>;
    readonly get: (input: ColabUsageGetInput) => Effect.Effect<ColabUsageSnapshot>;
    readonly updateConfig: (
      input: ColabUsageUpdateConfigInput,
    ) => Effect.Effect<ColabUsageSnapshot>;
  }
>()("t3/usage/ColabUsageService/ColabUsage") {}

export interface ColabUsageMakeOptions {
  readonly poller?: ColabPoller;
  readonly seedLogPath?: string;
  readonly startBackgroundPoll?: boolean;
}

export const make = Effect.fn("ColabUsage.make")(function* (options: ColabUsageMakeOptions = {}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const config = yield* ServerConfig.ServerConfig;

  const runCli = (bin: string, args: readonly string[], env: Record<string, string>) =>
    spawner
      .string(
        ChildProcess.make(bin, args, {
          env,
          stdin: "ignore",
          stderr: "pipe",
        }),
      )
      .pipe(Effect.timeout(CLI_TIMEOUT));

  const defaultPoller: ColabPoller = Effect.fn("ColabUsage.poll")(function* () {
    const home = hostEnv.HOME ?? NodeOS.homedir();
    const localBin = `${home}/.local/bin/colab`;
    const override = hostEnv.T3CODE_COLAB_BIN?.trim();
    const hasLocal = yield* fileSystem.exists(localBin).pipe(Effect.orElseSucceed(() => false));
    const bin = override || (hasLocal ? localBin : "colab");
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(hostEnv)) {
      if (v !== undefined) env[k] = v;
    }
    env.PATH = `${home}/.local/bin:${hostEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`;

    const [usageResult, sessionsResult] = yield* Effect.all(
      [
        runCli(bin, ["usage"], env).pipe(Effect.result),
        runCli(bin, ["sessions"], env).pipe(Effect.result),
      ],
      { concurrency: 2 },
    );

    if (usageResult._tag === "Failure") {
      const msg = String(usageResult.failure).slice(0, 240);
      if (/ENOENT|not found|not installed|no such file/i.test(msg)) {
        return { kind: "unavailable" } as ColabPollOutcome;
      }
      return { kind: "error", message: msg } as ColabPollOutcome;
    }

    const sessionsText = sessionsResult._tag === "Success" ? sessionsResult.success : "";
    const parsed = parseColabCliOutputs(usageResult.success, sessionsText);
    if (!parsed) {
      return {
        kind: "error",
        message: "Unexpected output from colab usage.",
      } as ColabPollOutcome;
    }
    return { kind: "ok", result: parsed } as ColabPollOutcome;
  });

  const poller = options.poller ?? defaultPoller;
  const filePath = path.join(config.stateDir, "colab-usage-history.json");
  const seedLogPath =
    options.seedLogPath ??
    path.join(hostEnv.HOME ?? NodeOS.homedir(), ".config", "colab-cli", "colab.log");

  const nowInit = yield* Clock.currentTimeMillis;
  const storedText = yield* fileSystem.readFileString(filePath).pipe(Effect.option);
  let initial: StoredColabHistory = Option.getOrElse(
    Option.flatMap(storedText, decodeStored),
    () => ({ version: 1 as const, readings: [], config: {} }),
  );

  if (Option.isNone(storedText)) {
    const logBytes = yield* fileSystem.readFile(seedLogPath).pipe(Effect.option);
    if (Option.isSome(logBytes)) {
      const seeded = compactColabReadings(
        parseColabCliLog(Buffer.from(logBytes.value).toString("utf8")),
        nowInit,
      );
      if (seeded.length > 0) {
        initial = { version: 1, readings: seeded, config: {} };
        yield* writeFileStringAtomically({
          filePath,
          contents: encodeStored(initial),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.ignoreCause({ log: true }),
        );
      }
    }
  }

  interface LiveState {
    readonly stored: StoredColabHistory;
    readonly available: boolean;
    readonly checkedAt?: string;
    readonly latest?: ColabPollResult;
    readonly error?: string;
  }

  const latestSeed = initial.readings.at(-1);
  const stateRef = yield* Ref.make<LiveState>({
    stored: initial,
    available: initial.readings.length > 0,
    ...(latestSeed
      ? {
          checkedAt: latestSeed.at,
          latest: {
            balance: latestSeed.balance,
            burnPerHour: latestSeed.burnPerHour,
            activeVms: latestSeed.activeVms,
            hardware: { ...latestSeed.hardware },
          },
        }
      : {}),
  });

  const lock = yield* Semaphore.make(1);

  const persist = (stored: StoredColabHistory) =>
    writeFileStringAtomically({
      filePath,
      contents: encodeStored(stored),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.ignoreCause({ log: true }),
    );

  const toSnapshot = (state: LiveState): ColabUsageSnapshot => ({
    available: state.available || state.stored.readings.length > 0,
    ...(state.checkedAt !== undefined ? { checkedAt: state.checkedAt } : {}),
    ...(state.latest !== undefined
      ? {
          balance: state.latest.balance,
          burnPerHour: state.latest.burnPerHour,
          activeVms: state.latest.activeVms,
          hardware: state.latest.hardware,
        }
      : { hardware: {} }),
    readings: state.stored.readings,
    config: state.stored.config,
    ...(state.error !== undefined ? { error: state.error } : {}),
  });

  const refresh = Effect.gen(function* () {
    const outcome = yield* poller();
    const now = yield* Clock.currentTimeMillis;
    const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(now));
    const current = yield* Ref.get(stateRef);

    if (outcome.kind === "unavailable") {
      yield* Ref.set(stateRef, {
        ...current,
        available: current.stored.readings.length > 0,
      });
      return;
    }

    if (outcome.kind === "error") {
      yield* Ref.set(stateRef, {
        ...current,
        error: outcome.message,
      });
      return;
    }

    const reading: ColabUsageReading = {
      at: checkedAt,
      balance: outcome.result.balance,
      burnPerHour: outcome.result.burnPerHour,
      activeVms: outcome.result.activeVms,
      ...(Object.keys(outcome.result.hardware).length > 0
        ? { hardware: outcome.result.hardware }
        : {}),
    };
    const readings = compactColabReadings([...current.stored.readings, reading], now);
    const nextStored: StoredColabHistory = {
      ...current.stored,
      readings,
    };
    yield* Ref.set(stateRef, {
      stored: nextStored,
      available: true,
      checkedAt,
      latest: outcome.result,
    });
    yield* persist(nextStored);
  }).pipe(lock.withPermits(1), Effect.ignoreCause({ log: true }));

  const snapshot = Ref.get(stateRef).pipe(Effect.map(toSnapshot));

  const get = Effect.fn("ColabUsage.get")(function* (input: ColabUsageGetInput) {
    if (input.refresh === true) {
      yield* refresh;
    }
    return yield* snapshot;
  });

  const updateConfig = Effect.fn("ColabUsage.updateConfig")(function* (
    input: ColabUsageUpdateConfigInput,
  ) {
    const current = yield* Ref.get(stateRef);
    const prev = current.stored.config;
    const nextMonthlyGrant =
      input.monthlyGrant === undefined
        ? prev.monthlyGrant
        : input.monthlyGrant === null
          ? undefined
          : input.monthlyGrant;
    const nextBillingDay =
      input.billingDay === undefined
        ? prev.billingDay
        : input.billingDay === null
          ? undefined
          : input.billingDay;

    const nextConfig: ColabUsageConfig = {
      ...(nextMonthlyGrant !== undefined ? { monthlyGrant: nextMonthlyGrant } : {}),
      ...(nextBillingDay !== undefined ? { billingDay: nextBillingDay } : {}),
    };
    const nextStored: StoredColabHistory = {
      ...current.stored,
      config: nextConfig,
    };
    const nextState: LiveState = {
      ...current,
      stored: nextStored,
    };
    yield* Ref.set(stateRef, nextState);
    yield* persist(nextStored);
    return toSnapshot(nextState);
  }, lock.withPermits(1));

  if (options.startBackgroundPoll !== false) {
    yield* Effect.forever(
      Effect.sleep(POLL_INTERVAL).pipe(Effect.andThen(refresh), Effect.ignoreCause({ log: true })),
    ).pipe(Effect.forkScoped);
    yield* refresh.pipe(Effect.forkScoped);
  }

  return {
    snapshot,
    refresh,
    get,
    updateConfig,
  } satisfies ColabUsage["Service"];
});

export const layer = Layer.effect(ColabUsage, make());
