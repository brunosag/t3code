import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  HttpQuotaResponse,
  UsageLimitSourceError,
  type UsageLimitSourceConsumeResetCreditInput,
  type ResetPlans,
  type UsageLimitSourceSetAccountOrderInput,
  type UsageLimitSourceSetAccountDisabledInput,
  type UsageLimitSourceSetResetPlanInput,
  type UsageLimitSourceSetRouteByResetInput,
  type UsageLimitSourceAccount,
  type ProviderConsumeResetCreditResult,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  UsageLimitSourceConfig,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import type { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { hubRoutes, planUsageWindows, windowLimitsModel } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { resolveSettingsSecrets } from "../secrets/settingsSecretValue.ts";
import * as Settings from "../serverSettings.ts";
import { makeCliproxyApi } from "./cliproxyApi.ts";
import { UsageLimitHistory } from "./UsageLimitHistory.ts";

const decodeHttpQuotaJson = Schema.decodeUnknownEffect(Schema.fromJsonString(HttpQuotaResponse));
const decodeHttpQuotaResponse = Effect.fn("UsageLimitSources.decodeHttpQuotaResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  let bytes = 0;
  const text = yield* response.stream.pipe(
    Stream.mapEffect((chunk) => {
      bytes += chunk.byteLength;
      return bytes > 1024 * 1024
        ? Effect.fail(
            new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "HTTP quota response exceeds 1 MiB.",
            }),
          )
        : Effect.succeed(chunk);
    }),
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );
  return yield* decodeHttpQuotaJson(text);
});

export class UsageLimitSources extends Context.Service<
  UsageLimitSources,
  {
    readonly current: Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly streamChanges: Stream.Stream<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly refresh: Effect.Effect<void>;
    readonly consumeResetCredit: (
      input: UsageLimitSourceConsumeResetCreditInput,
    ) => Effect.Effect<ProviderConsumeResetCreditResult, UsageLimitSourceError>;
    readonly setAccountOrder: (
      input: UsageLimitSourceSetAccountOrderInput,
    ) => Effect.Effect<void, UsageLimitSourceError>;
    readonly setAccountDisabled: (
      input: UsageLimitSourceSetAccountDisabledInput,
    ) => Effect.Effect<void, UsageLimitSourceError>;
    /** Keeps the provider's logins routed soonest reset first, reordering them as resets pass. */
    readonly setRouteByReset: (
      input: UsageLimitSourceSetRouteByResetInput,
    ) => Effect.Effect<void, UsageLimitSourceError>;
    /** Sets when a login's limit is expected to reset ahead of schedule, which its pace then aims at. */
    readonly setResetPlan: (
      input: UsageLimitSourceSetResetPlanInput,
    ) => Effect.Effect<void, UsageLimitSourceError>;
    /** When a hub that refused a Claude model on every credential can route it again. */
    readonly claudeCooldownResetAt: (model: string) => Effect.Effect<string | undefined>;
    /** Claude offers reset grants only to a recent Claude Code, so hub reads present the newest installed. */
    readonly reportClaudeVersion: (version: string) => Effect.Effect<void>;
  }
>()("t3/usage/UsageLimitSources") {}

function sourceLabel(id: string, config: UsageLimitSourceConfig): string {
  if (config.label) return config.label;
  const fallback = id.trim() || "Usage limit source";
  try {
    return new URL(config.url).host || fallback;
  } catch {
    return fallback;
  }
}

// Anthropic's usage endpoint answers 429 to close reads, so one failure keeps the last good reading.
const CARRY_READING_FOR_MS = 60 * 60 * 1000;

function samePlainValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index += 1) {
      if (!samePlainValue(left[index], right[index])) return false;
    }
    return true;
  }
  const before = left as Record<string, unknown>;
  const after = right as Record<string, unknown>;
  for (const key of Object.keys(before)) {
    if (!samePlainValue(before[key], Object.hasOwn(after, key) ? after[key] : undefined)) {
      return false;
    }
  }
  for (const key of Object.keys(after)) {
    if (!Object.hasOwn(before, key) && after[key] !== undefined) {
      return false;
    }
  }
  return true;
}

function watchedUsageLimitSettings(
  settings: Pick<ServerSettings, "usageLimitSources" | "secretProviders">,
) {
  const hasEnabledSecretSource = Object.values(settings.usageLimitSources).some(
    (config) => config.enabled && typeof config.managementKey !== "string",
  );
  return {
    usageLimitSources: settings.usageLimitSources,
    ...(hasEnabledSecretSource ? { secretProviders: settings.secretProviders } : {}),
  };
}

/** What the settings say about one hub login, laid over the hub's own report of it. */
function savedAccountFields(config: UsageLimitSourceConfig, accountId: string) {
  return {
    ...config.accounts?.[accountId],
    ...(config.resetPlans?.[accountId] ? { resetPlans: config.resetPlans[accountId] } : {}),
  };
}

/** Drops the plans for a banked reset once used; the same config when it had none. */
function withoutResetPlan(
  config: UsageLimitSourceConfig,
  accountId: string,
  creditId: string,
): UsageLimitSourceConfig {
  const plans = Object.entries(config.resetPlans?.[accountId] ?? {});
  const kept = plans.filter(([, plan]) => plan.creditId !== creditId);
  if (kept.length === plans.length) return config;
  return {
    ...config,
    resetPlans: { ...config.resetPlans, [accountId]: Object.fromEntries(kept) },
  };
}

function missingManagementKey(config: UsageLimitSourceConfig): string {
  return typeof config.managementKey === "string"
    ? "No management key configured."
    : "Could not read the management key from its secret provider.";
}

// Resets this close count as a tie, so two logins' drifting clocks cannot swap them every read.
const RESET_ORDER_TOLERANCE_MS = 60 * 1000;

function longestLimitReset(account: UsageLimitSourceAccount, now: number): number {
  let longest: (typeof account.usageLimits.windows)[number] | undefined;
  for (const window of account.usageLimits.windows) {
    if ((window.windowDurationMins ?? 0) > (longest?.windowDurationMins ?? 0)) longest = window;
  }
  const at = longest?.resetsAt ? Date.parse(longest.resetsAt) : Number.NaN;
  // A window with no running clock, or one that already reset, has its whole length ahead.
  return at > now ? at : Number.POSITIVE_INFINITY;
}

/** The driver's routed logins soonest reset first, or null while the hub already routes them so. */
export function resetRoutingOrder(
  accounts: ReadonlyArray<UsageLimitSourceAccount>,
  driver: ProviderDriverKind,
  now: number,
): ReadonlyArray<string> | null {
  const current = accounts
    .filter((account) => account.driver === driver && !account.disabled)
    .toSorted((left, right) => (right.priority ?? 0) - (left.priority ?? 0));
  const reset = (account: UsageLimitSourceAccount) => longestLimitReset(account, now);
  const routed = current.every((account, index) => {
    const next = current[index + 1];
    return (
      next === undefined ||
      ((account.priority ?? 0) > (next.priority ?? 0) &&
        reset(account) <= reset(next) + RESET_ORDER_TOLERANCE_MS)
    );
  });
  if (routed) return null;
  return current
    .toSorted((left, right) =>
      reset(left) === reset(right) ? 0 : reset(left) < reset(right) ? -1 : 1,
    )
    .map((account) => account.id);
}

function withPriorities(
  source: UsageLimitSourceSnapshot,
  priorities: ReadonlyMap<string, number>,
): UsageLimitSourceSnapshot {
  return {
    ...source,
    accounts: source.accounts.map((account) => {
      const priority = priorities.get(account.id);
      return priority === undefined ? account : { ...account, priority };
    }),
  };
}
// Each hub read makes management calls for every account, so minute-long health checks read it less often.
const HUB_AUTOMATIC_READ_INTERVAL_MS = 5 * 60_000;

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const http = yield* HttpClient.HttpClient;
  const settingsService = yield* Settings.ServerSettingsService;
  const history = yield* Effect.serviceOption(UsageLimitHistory);
  const secrets = yield* SecretResolver.SecretResolver;
  const readManagementKey = Effect.fn("UsageLimitSources.readManagementKey")(function* (
    config: UsageLimitSourceConfig,
  ) {
    const resolved = yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config);
    return settingsSecretLiteral(resolved.managementKey);
  });
  const stateRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);
  const claudeVersion = yield* Ref.make<string | undefined>(undefined);
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>(),
    PubSub.shutdown,
  );

  // A failed reorder keeps the hub's order; the next read tries again.
  const routeByReset = Effect.fn("UsageLimitSources.routeByReset")(function* (
    hub: Parameters<typeof api.setAccountOrder>[0],
    source: UsageLimitSourceSnapshot,
  ) {
    if (source.error !== undefined) return source;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    let routed = source;
    for (const driver of source.routeByReset ?? []) {
      const order = resetRoutingOrder(routed.accounts, driver, now);
      if (order === null) continue;
      const priorities = yield* api.setAccountOrder(hub, driver, order).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("usage limit source reset routing failed", {
            id: source.id,
            driver,
            detail: error.detail,
          }),
        ),
        Effect.orElseSucceed((): ReadonlyMap<string, number> => new Map()),
      );
      routed = withPriorities(routed, priorities);
    }
    return routed;
  });

  const readSource = Effect.fn("UsageLimitSources.readSource")(function* (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const url = URL.parse(config.url);
    const base = {
      id,
      kind: config.kind,
      label: sourceLabel(id, config),
      ...(config.kind === "cliproxy" && url && /^https?:$/.test(url.protocol)
        ? {
            origin: url.origin,
            endpoint: `${url.origin}${url.pathname.replace(/(\/management\.html)?\/*$/i, "")}`,
          }
        : {}),
      // A token or query can scope the dataset, and neither may reach clients, so only an
      // anonymous bare URL names a source that environments share. Its path is kept as is.
      ...(config.kind === "http" &&
      url &&
      /^https?:$/.test(url.protocol) &&
      !url.search &&
      config.managementKey === ""
        ? { endpoint: `${url.origin}${url.pathname}` }
        : {}),
      checkedAt,
      ...(config.routeByReset?.length ? { routeByReset: config.routeByReset } : {}),
    } as const;
    const managementKey = yield* readManagementKey(config);
    if (config.kind === "http") {
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
        return { ...base, accounts: [], error: "Invalid HTTP quota source URL." };
      }
      if (typeof config.managementKey !== "string" && !managementKey) {
        return { ...base, accounts: [], error: "Could not resolve the quota source token." };
      }
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      const result = yield* http
        .execute(
          managementKey
            ? request.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${managementKey}`))
            : request,
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(decodeHttpQuotaResponse),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout("10 seconds"),
          Effect.result,
        );
      return result._tag === "Success"
        ? { ...base, accounts: [], quotaAccounts: result.success.accounts }
        : { ...base, accounts: [], error: "Could not read the HTTP quota source." };
    }
    if (managementKey.length === 0) {
      return { ...base, accounts: [], error: missingManagementKey(config) };
    }
    const accounts = yield* api
      .readAccounts({
        url: config.url,
        managementKey,
        claudeVersion: yield* Ref.get(claudeVersion),
      })
      .pipe(Effect.result);
    if (accounts._tag === "Failure") {
      yield* Effect.logDebug("usage limit source read failed", { id, cause: accounts.failure });
      return { ...base, accounts: [], error: accounts.failure.detail };
    }
    // Auth file names can be reused, so only the same hub and login may lend a reading.
    const previous = (yield* Ref.get(stateRef)).find(
      (source) =>
        source.id === id && source.endpoint === ("endpoint" in base ? base.endpoint : undefined),
    )?.accounts;
    const carryFrom = Date.parse(checkedAt) - CARRY_READING_FOR_MS;
    const hub = { url: config.url, managementKey, claudeVersion: yield* Ref.get(claudeVersion) };
    const { unreadProviders } = accounts.success;
    return yield* routeByReset(hub, {
      ...base,
      ...(unreadProviders.length > 0 ? { unreadProviders } : {}),
      accounts: accounts.success.accounts.map((account) => {
        const kept =
          account.usageLimits.unavailable?.reason === "probeFailed" &&
          !/\(HTTP (?:401|403)\)\.$/.test(account.usageLimits.unavailable.message ?? "") &&
          // Without a listed login, a reused auth file name cannot be told apart from the old one.
          (account.email !== undefined || account.workspaceId !== undefined)
            ? previous?.find(
                (candidate) =>
                  candidate.id === account.id &&
                  candidate.driver === account.driver &&
                  candidate.email === account.email &&
                  candidate.workspaceId === account.workspaceId &&
                  !candidate.usageLimits.unavailable &&
                  candidate.usageLimits.windows.length > 0 &&
                  Date.parse(candidate.usageLimits.checkedAt) > carryFrom,
              )
            : undefined;
        return {
          ...account,
          ...(kept
            ? {
                plan: account.plan ?? kept.plan,
                capacity: account.capacity ?? kept.capacity,
                usageLimits: kept.usageLimits,
              }
            : {}),
          ...savedAccountFields(config, account.id),
        };
      }),
    });
  });

  const publish = Effect.fn("UsageLimitSources.publish")(function* (
    read: ReadonlyArray<UsageLimitSourceSnapshot>,
  ) {
    const next = Option.isSome(history) ? yield* history.value.annotate(read) : read;
    const changed = yield* Ref.modify(stateRef, (previous) =>
      samePlainValue(previous, next) ? [false, previous] : [true, next],
    );
    if (changed) yield* PubSub.publish(changes, next);
  });

  // Serialize refreshes so slow old-settings reads cannot resurrect removed sources after newer refreshes.
  const refreshLock = yield* Semaphore.make(1);
  const refreshSources = Effect.fn("UsageLimitSources.refresh")(
    function* (automatic: boolean) {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.orElseSucceed((): ServerSettings | null => null),
      );
      const entries = Object.entries(settings?.usageLimitSources ?? {}).filter(
        ([, config]) => config.enabled,
      );
      const previous = yield* Ref.get(stateRef);
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const snapshots = yield* Effect.forEach(
        entries,
        ([id, config]) => {
          const last =
            automatic && config.kind === "cliproxy"
              ? previous.find((source) => source.id === id)
              : undefined;
          return last && now - Date.parse(last.checkedAt) < HUB_AUTOMATIC_READ_INTERVAL_MS
            ? Effect.succeed(last)
            : readSource(id as UsageLimitSourceId, config);
        },
        { concurrency: "unbounded" },
      );
      yield* publish(snapshots);
    },
    refreshLock.withPermits(1),
    Effect.ignoreCause({ log: true }),
  );
  const refresh = refreshSources(false);
  const automaticRefresh = refreshSources(true);

  const enabledHub = Effect.fn("UsageLimitSources.enabledHub")(function* (
    sourceId: UsageLimitSourceId,
  ) {
    const settings = yield* settingsService.getSettings.pipe(
      // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this detail
      Effect.mapError(() => new UsageLimitSourceError({ detail: "Could not read hub settings." })),
    );
    const config = settings.usageLimitSources[sourceId];
    if (!config?.enabled || config.kind !== "cliproxy") {
      return yield* new UsageLimitSourceError({
        detail: "The usage limit source is missing or disabled.",
      });
    }
    const managementKey = yield* readManagementKey(config);
    if (managementKey.length === 0) {
      return yield* new UsageLimitSourceError({ detail: missingManagementKey(config) });
    }
    return {
      config,
      hub: { url: config.url, managementKey, claudeVersion: yield* Ref.get(claudeVersion) },
    };
  });

  const saveHub = Effect.fn("UsageLimitSources.saveHub")(function* (
    sourceId: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
  ) {
    yield* settingsService.updateSettings({ usageLimitSources: { [sourceId]: config } }).pipe(
      Effect.tapError((cause) => Effect.logWarning("Could not save the hub setting.", { cause })),
      Effect.mapError(
        () => new UsageLimitSourceError({ detail: "Could not save the hub setting." }),
      ),
    );
  });

  // Shares the refresh lock so a stale in-flight read cannot overwrite a redemption.
  const consumeResetCredit = Effect.fn("UsageLimitSources.consumeResetCredit")(function* (
    input: UsageLimitSourceConsumeResetCreditInput,
  ) {
    const enabled = yield* enabledHub(input.sourceId);
    const { hub } = enabled;
    const result = yield* api.consume(hub, input.accountId, input.creditId);
    const config =
      result.outcome === "reset"
        ? withoutResetPlan(enabled.config, input.accountId, input.creditId)
        : enabled.config;
    // The reset is spent either way; a plan that stays only shows until it lapses.
    if (config !== enabled.config) yield* Effect.ignore(saveHub(input.sourceId, config));
    const snapshot = yield* readSource(input.sourceId, config);
    const previous = yield* Ref.get(stateRef);
    yield* publish(previous.map((source) => (source.id === input.sourceId ? snapshot : source)));
    return result;
  }, refreshLock.withPermits(1));

  // Patches the published priorities in place: re-reading every account's usage takes seconds.
  const setAccountOrder = Effect.fn("UsageLimitSources.setAccountOrder")(function* (
    input: UsageLimitSourceSetAccountOrderInput,
  ) {
    const { hub } = yield* enabledHub(input.sourceId);
    const priorities = yield* api.setAccountOrder(hub, input.driver, input.accountIds);
    const previous = yield* Ref.get(stateRef);
    yield* publish(
      previous.map((source) =>
        source.id === input.sourceId ? withPriorities(source, priorities) : source,
      ),
    );
  }, refreshLock.withPermits(1));

  const setRouteByReset = Effect.fn("UsageLimitSources.setRouteByReset")(function* (
    input: UsageLimitSourceSetRouteByResetInput,
  ) {
    const { config, hub } = yield* enabledHub(input.sourceId);
    const drivers = [
      ...(config.routeByReset ?? []).filter((driver) => driver !== input.driver),
      ...(input.enabled ? [input.driver] : []),
    ];
    const { routeByReset: _previous, ...rest } = config;
    yield* saveHub(input.sourceId, drivers.length > 0 ? { ...rest, routeByReset: drivers } : rest);
    const previous = yield* Ref.get(stateRef);
    const next = yield* Effect.forEach(previous, (source) => {
      if (source.id !== input.sourceId) return Effect.succeed(source);
      const { routeByReset: _shown, ...shown } = source;
      return routeByReset(hub, drivers.length > 0 ? { ...shown, routeByReset: drivers } : shown);
    });
    yield* publish(next);
  }, refreshLock.withPermits(1));

  const setResetPlan = Effect.fn("UsageLimitSources.setResetPlan")(function* (
    input: UsageLimitSourceSetResetPlanInput,
  ) {
    const { config } = yield* enabledHub(input.sourceId);
    const previous = yield* Ref.get(stateRef);
    const account = previous
      .find((source) => source.id === input.sourceId)
      ?.accounts.find((candidate) => candidate.id === input.accountId);
    const windows = account?.usageLimits.windows ?? [];
    const window = windows.find((candidate) => candidate.id === input.windowId);
    if (input.plan !== null && !window) {
      return yield* new UsageLimitSourceError({ detail: "That limit is no longer reported." });
    }
    // Plans for limits no longer reported go with the write.
    const kept = Object.entries(account?.resetPlans ?? {}).filter(
      ([id]) => id !== input.windowId && windows.some((candidate) => candidate.id === id),
    );
    const plans: ResetPlans = Object.fromEntries([
      ...kept,
      ...(input.plan !== null && window
        ? [
            [
              input.windowId,
              {
                ...input.plan,
                plannedAt: DateTime.formatIso(yield* DateTime.now),
                remainingPercent: 100 - window.usedPercent,
              },
            ] as const,
          ]
        : []),
    ]);
    const { [input.accountId]: _replaced, ...others } = config.resetPlans ?? {};
    yield* saveHub(input.sourceId, {
      ...config,
      resetPlans: Object.keys(plans).length > 0 ? { ...others, [input.accountId]: plans } : others,
    });
    yield* publish(
      previous.map((source) =>
        source.id === input.sourceId
          ? {
              ...source,
              accounts: source.accounts.map((candidate) =>
                candidate.id === input.accountId ? { ...candidate, resetPlans: plans } : candidate,
              ),
            }
          : source,
      ),
    );
  }, refreshLock.withPermits(1));

  const setAccountDisabled = Effect.fn("UsageLimitSources.setAccountDisabled")(function* (
    input: UsageLimitSourceSetAccountDisabledInput,
  ) {
    const { config, hub } = yield* enabledHub(input.sourceId);
    const account = yield* api.setAccountDisabled(hub, input.accountId, input.disabled);
    const labeled = { ...account, ...savedAccountFields(config, account.id) };
    const previous = yield* Ref.get(stateRef);
    yield* publish(
      previous.map((source) =>
        source.id === input.sourceId
          ? {
              ...source,
              accounts: source.accounts.some((candidate) => candidate.id === account.id)
                ? source.accounts.map((candidate) =>
                    candidate.id === account.id ? labeled : candidate,
                  )
                : [...source.accounts, labeled],
            }
          : source,
      ),
    );
  }, refreshLock.withPermits(1));

  const claudeCooldownResetAt = Effect.fn("UsageLimitSources.claudeCooldownResetAt")(function* (
    model: string,
  ) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    const ends = yield* Effect.forEach(
      Object.values(settings?.usageLimitSources ?? {}).filter((config) => config.enabled),
      (config) =>
        readManagementKey(config).pipe(
          Effect.flatMap((managementKey) =>
            managementKey.length > 0
              ? api.claudeCooldownEnd({ url: config.url, managementKey }, model)
              : Effect.undefined,
          ),
          Effect.timeout("5 seconds"),
          Effect.tapCause((cause) =>
            Effect.logDebug("usage limit source cooldown read failed", { cause }),
          ),
          Effect.orElseSucceed(() => undefined),
        ),
      { concurrency: 4 },
    );
    const soonest = Math.min(...ends.filter((end) => end !== undefined));
    return Number.isFinite(soonest) ? DateTime.formatIso(DateTime.makeUnsafe(soonest)) : undefined;
  });

  const scope = yield* Effect.scope;
  // A newer version can unlock grants the last read missed, so it rereads the hubs.
  const reportClaudeVersion = Effect.fn("UsageLimitSources.reportClaudeVersion")(function* (
    version: string,
  ) {
    const raised = yield* Ref.modify(claudeVersion, (current) =>
      current === undefined || compareSemverVersions(version, current) > 0
        ? [true, version]
        : [false, current],
    );
    if (raised) yield* refresh.pipe(Effect.forkIn(scope));
  });

  const emptyWatchedSettings = {
    usageLimitSources: {} as ServerSettings["usageLimitSources"],
  };
  const intervalOf = (settings: ServerSettings) =>
    Duration.toMillis(
      resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
    );
  const intervalChanges = yield* Queue.sliding<void>(1);
  const lastInterval = yield* Ref.make<number | undefined>(undefined);
  const settingsChanges = (yield* settingsService.subscribeChanges).pipe(
    Stream.tap((settings) =>
      Ref.getAndSet(lastInterval, intervalOf(settings)).pipe(
        Effect.flatMap((previous) =>
          previous === intervalOf(settings)
            ? Effect.void
            : Queue.offer(intervalChanges, undefined).pipe(Effect.asVoid),
        ),
      ),
    ),
  );
  yield* Stream.concat(
    Stream.fromEffect(
      settingsService.getSettings.pipe(
        Effect.map(watchedUsageLimitSettings),
        Effect.orElseSucceed(() => emptyWatchedSettings),
      ),
    ),
    settingsChanges.pipe(Stream.map(watchedUsageLimitSettings)),
  ).pipe(
    Stream.changesWith((previous, next) => samePlainValue(previous, next)),
    Stream.drop(1),
    Stream.runForEach(() => refresh),
    Effect.forkScoped,
  );

  const interval = settingsService.getSettings.pipe(
    Effect.map(
      (settings) => resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
    ),
    Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
  );
  // Runs with no client open too, so the recorded history has no gaps while nobody looks.
  yield* Effect.forever(
    interval.pipe(
      Effect.tap((wait) => Ref.set(lastInterval, Duration.toMillis(wait))),
      Effect.flatMap((wait) =>
        // oxlint-disable-next-line effecttsgo/race-first-with-sleep-to-timeout -- races the interval against a settings-change signal, not a timeout
        Effect.raceFirst(
          Effect.sleep(Duration.isPositive(wait) ? wait : "60 seconds").pipe(Effect.as(true)),
          Queue.take(intervalChanges).pipe(Effect.as(false)),
        ),
      ),
      Effect.flatMap((elapsed) => (elapsed ? interval : Effect.succeed(Duration.zero))),
      Effect.flatMap((current) => (Duration.isPositive(current) ? automaticRefresh : Effect.void)),
      Effect.ignoreCause({ log: true }),
    ),
  ).pipe(Effect.forkScoped);

  yield* refresh.pipe(Effect.forkScoped);

  return {
    current: Ref.get(stateRef),
    consumeResetCredit,
    setAccountOrder,
    setAccountDisabled,
    setRouteByReset,
    setResetPlan,
    claudeCooldownResetAt,
    reportClaudeVersion,
    refresh,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = yield* Ref.get(stateRef);
          return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription)).pipe(
            Stream.changesWith((previous, next) => samePlainValue(previous, next)),
          );
        }),
      );
    },
  } satisfies UsageLimitSources["Service"];
});

export const layer = Layer.effect(UsageLimitSources, make).pipe(
  Layer.provide(SecretResolverLayer.layer),
);

/** A hub returns a usage limit only when every account it routes the model to is spent. */
export function hubPoolResetAt(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  driver: ProviderDriverKind,
  model: string | null,
  now: number,
): string | null {
  let earliest: number | null = null;
  const routes = hubRoutes(sources, driver, model);
  for (const account of sources.flatMap((source) => source.accounts).filter(routes)) {
    // An unread account may be the one still blocked, so its refill is unknown.
    if (account.usageLimits.unavailable) return null;
    const spent = account.usageLimits.windows.filter(
      (window) => window.usedPercent >= 100 && windowLimitsModel(window, model),
    );
    if (spent.length === 0) return null;
    const resets = spent.map((window) => Date.parse(window.resetsAt ?? ""));
    if (resets.some((reset) => !Number.isFinite(reset))) return null;
    const recoversAt = Math.max(...resets);
    if (recoversAt <= now) return null;
    earliest = earliest === null ? recoversAt : Math.min(earliest, recoversAt);
  }
  return earliest === null ? null : DateTime.formatIso(DateTime.makeUnsafe(earliest));
}

/** Whether a read newer than `since` shows an account the hub routes the model to with room. */
export function hubRouteOpen(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  driver: ProviderDriverKind,
  model: string,
  since: number,
  now: number,
): boolean {
  const routes = hubRoutes(sources, driver, model, { requireListedModel: true });
  return sources
    .flatMap((source) => source.accounts)
    .filter(routes)
    .some(({ driver: accountDriver, usageLimits }) => {
      if (usageLimits.unavailable || !(Date.parse(usageLimits.checkedAt) > since)) return false;
      const windows = planUsageWindows(accountDriver, usageLimits.windows);
      const hasPlan =
        accountDriver === "claudeAgent" &&
        windows.some((w) => w.id === "five_hour" || w.id === "seven_day");
      const applicable = windows.filter(
        (w) =>
          !(hasPlan && w.id === "monthly_spend") &&
          windowLimitsModel(w, model) &&
          (!w.modelIds || w.modelIds.includes(model)) &&
          (!w.providerIds || w.providerIds.includes(model.split("/")[0] ?? "")),
      );
      return (
        applicable.length > 0 &&
        applicable.every(
          (w) => w.overageAllowed || w.usedPercent < 100 || Date.parse(w.resetsAt ?? "") <= now,
        )
      );
    });
}

export class UsageLimitResetFallback extends Context.Reference<{
  readonly resetAt: (
    driver: ProviderDriverKind,
    endpoint: string,
    model: string | null,
  ) => Effect.Effect<string | null>;
}>("t3/usage/UsageLimitResetFallback", {
  defaultValue: () => ({ resetAt: () => Effect.succeed(null) }),
}) {}

export const layerResetFallback = Layer.effect(
  UsageLimitResetFallback,
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources;
    return {
      resetAt: Effect.fn("UsageLimitResetFallback.resetAt")(function* (driver, endpoint, model) {
        // Only the hub at the instance's endpoint serves its turns.
        const atEndpoint = Effect.map(sources.current, (current) =>
          current.filter((source) => source.origin === endpoint),
        );
        if ((yield* atEndpoint).length === 0) return null;
        // The pool usually ran out after the last poll, so the cached accounts still show room.
        yield* sources.refresh.pipe(Effect.timeout("5 seconds"), Effect.ignore);
        return hubPoolResetAt(
          yield* atEndpoint,
          driver,
          model,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
      }),
    };
  }),
);
