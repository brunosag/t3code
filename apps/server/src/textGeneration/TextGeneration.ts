import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, isProviderTextGenerationCapable } from "@t3tools/contracts/server";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import * as ServerSettings from "../serverSettings.ts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as ThreadTitleLinks from "./ThreadTitleLinks.ts";
import * as TextGenerators from "./TextGenerators.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

export type {
  BranchNameGenerationInput,
  BranchNameGenerationResult,
  CommitMessageGenerationInput,
  CommitMessageGenerationResult,
  PrContentGenerationInput,
  PrContentGenerationResult,
  ReviewGuideGenerationInput,
  ReviewGuideGenerationResult,
  ThreadTitleGenerationInput,
  ThreadTitleGenerationResult,
  TranscriptionPostProcessingInput,
  TranscriptionPostProcessingResult,
} from "@t3tools/provider-core/server/textGeneration";

export class TextGeneration extends Context.Service<TextGeneration, ProviderTextGeneration>()(
  "t3/textGeneration/TextGeneration",
) {}

type TextGenerationOp =
  | "generateCommitMessage"
  | "generatePrContent"
  | "generateBranchName"
  | "generateThreadTitle"
  | "generateReviewGuide"
  | "generateTranscriptionPostProcessing";

const resolveInstance = (
  registry: ProviderInstanceRegistry.ProviderInstanceRegistry["Service"],
  operation: TextGenerationOp,
  instanceId: ProviderInstanceId,
): Effect.Effect<ProviderInstance["textGeneration"], TextGenerationError> =>
  registry.getInstance(instanceId).pipe(
    Effect.flatMap((instance) =>
      instance
        ? Effect.succeed(instance.textGeneration)
        : Effect.fail(
            new TextGenerationError({
              operation,
              detail: `No provider instance registered for id '${instanceId}'.`,
            }),
          ),
    ),
  );

const USAGE_LIMIT_ERROR =
  /\b(?:Request rejected \(429\)|(?:(?:HTTP|status(?: code)?|API Error:)\s+429|too many requests|rate_limit_error|insufficient_quota|rate[ -]limit(?:ed| exceeded| reached)|hit your (?:usage )?limit|(?:usage limit|quota) (?:exceeded|reached|exhausted))\b)/iu;

const AUTH_OR_UNAVAILABLE_ERROR =
  /\b(?:401|403|503|auth_unavailable|invalid_grant|no auth available|not logged in|invalid api key|refresh token|unauthori[sz]ed|unauthenticated|forbidden|service unavailable|authentication failed)\b/iu;

const TIMEOUT_ERROR = /\btimed out\b/iu;

export const isUsageLimitError = (error: TextGenerationError) =>
  USAGE_LIMIT_ERROR.test(error.detail);

export const isAuthOrUnavailableError = (error: TextGenerationError) =>
  AUTH_OR_UNAVAILABLE_ERROR.test(error.detail);

export const isTimeoutError = (error: TextGenerationError) => TIMEOUT_ERROR.test(error.detail);

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sourceControl = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const textGenerators = yield* TextGenerators.TextGenerators;
  const generate = Effect.fn("TextGeneration.generate")(function* <A>(
    operation: TextGenerationOp,
    selection: ModelSelection,
    projectId: ProjectId | null | undefined,
    invoke: (
      service: ProviderTextGeneration,
      modelSelection: ModelSelection,
    ) => Effect.Effect<A, TextGenerationError>,
  ) {
    const textGenerator = yield* textGenerators.runner(selection.instanceId);
    const loadProviders = registry.listInstances.pipe(
      Effect.flatMap((instances) =>
        Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot).pipe(
          Effect.map((snapshots) => ({
            snapshots,
            investigates: (instanceId: string) =>
              instances.some(
                (instance) =>
                  instance.instanceId === instanceId && instance.investigatesCheckout === true,
              ),
          })),
        ),
      ),
    );
    const findFallback = Effect.fn("TextGeneration.findFallback")(function* (
      allowSameInstance: boolean,
    ) {
      const { snapshots, investigates } = yield* loadProviders;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const settings = yield* serverSettings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new TextGenerationError({
              operation,
              detail: "Could not read fallback model settings.",
              cause,
            }),
        ),
      );
      const eligible = (instanceId: ProviderInstanceId, model: string) => {
        const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
        return (
          provider?.enabled === true &&
          resolveProjectProviderInstanceEnabled(settings, projectId ?? null, instanceId) &&
          provider.installed &&
          provider.auth.status !== "unauthenticated" &&
          provider.status !== "error" &&
          isProviderAvailable(provider) &&
          isProviderTextGenerationCapable(provider) &&
          provider.models.find((candidate) => candidate.slug === model)?.supportsTextGeneration !==
            false &&
          (operation !== "generateReviewGuide" || investigates(instanceId)) &&
          !exhaustedUsageWindow(provider, now, model)
        );
      };
      const chosen = settings.textGenerationFallbackModelSelection;
      if (
        chosen !== null &&
        !(chosen.instanceId === selection.instanceId && chosen.model === selection.model)
      ) {
        if (
          operation !== "generateReviewGuide" &&
          (yield* textGenerators.runner(chosen.instanceId)) !== undefined
        ) {
          return chosen;
        }
        if (eligible(chosen.instanceId, chosen.model)) {
          return chosen;
        }
      }
      // An unusable chosen fallback leaves the pick to the automatic order.
      const fallbackWhere = (sameInstance: boolean) =>
        fallbackTextGenerationModelSelection(
          settings.providerInstances,
          (instanceId, _driver, model) =>
            (sameInstance ? model !== selection.model : instanceId !== selection.instanceId) &&
            eligible(instanceId, model),
          { defaultModelSelection: settings.defaultModelSelection },
        );
      // Another instance first; the rejected instance's other models only when none qualifies.
      return fallbackWhere(false) ?? (allowSameInstance ? fallbackWhere(true) : null);
    });
    const run = Effect.fnUntraced(function* (target: ModelSelection) {
      const generator =
        operation === "generateReviewGuide"
          ? undefined
          : yield* textGenerators.runner(target.instanceId);
      if (generator !== undefined) {
        return yield* invoke(
          TextGenerationOperations.fromRunner("TextGenerator", generator),
          target,
        );
      }
      return yield* installationGate.execute(
        target.instanceId,
        resolveInstance(registry, operation, target.instanceId).pipe(
          Effect.flatMap((service) => invoke(service, target)),
        ),
      );
    });
    // A provider may fail only once the request is sent: quota, auth/availability or (for short tasks) timeout tries a fallback once.
    const shouldFallback = (error: TextGenerationError) =>
      isUsageLimitError(error) ||
      isAuthOrUnavailableError(error) ||
      (operation !== "generateReviewGuide" && isTimeoutError(error));
    const runWithRetry = (target: ModelSelection, retry: boolean) =>
      run(target).pipe(
        Effect.catchTags({
          TextGenerationError: Effect.fnUntraced(function* (error) {
            if (!retry || !shouldFallback(error)) return yield* error;
            const fallback = yield* findFallback(false).pipe(Effect.orElseSucceed(() => null));
            return fallback === null ? yield* error : yield* run(fallback);
          }),
        }),
      );
    if (textGenerator !== undefined && operation !== "generateReviewGuide") {
      return yield* runWithRetry(selection, true);
    }
    const { snapshots, investigates } = yield* loadProviders;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const selected = snapshots.find((provider) => provider.instanceId === selection.instanceId);
    const selectedDisabled = selected?.enabled === false;
    // A review guide reaches a text generator or non-investigating agent only through a fallback.
    const cannotInvestigate =
      operation === "generateReviewGuide" &&
      (textGenerator !== undefined ||
        (selected !== undefined && !investigates(selected.instanceId)));
    // Only a failed probe counts: a pending one is also not installed yet.
    const unusable =
      cannotInvestigate ||
      selectedDisabled ||
      (selected?.enabled === true &&
        (!isProviderTextGenerationCapable(selected) ||
          selected.models.find((model) => model.slug === selection.model)
            ?.supportsTextGeneration === false ||
          (selected.status === "error" &&
            (!selected.installed || selected.auth.status === "unauthenticated"))));
    const fallback =
      unusable || exhaustedUsageWindow(selected, now, selection.model)
        ? yield* findFallback(true)
        : null;
    if (cannotInvestigate && (fallback === null || fallback.instanceId === selection.instanceId)) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "Review guides need a coding agent that can read the checkout. None is ready. Pick Codex, Claude or Grok Build as the review guide model in Settings → Source control & issues.",
      });
    }
    if (selectedDisabled && fallback === null) {
      return yield* new TextGenerationError({
        operation,
        detail:
          "No text generation provider is available. Enable a provider that can generate text in Settings → Providers.",
      });
    }
    return yield* runWithRetry(fallback ?? selection, fallback === null);
  });
  return TextGeneration.of({
    generateCommitMessage: Effect.fn("TextGeneration.generateCommitMessage")(function (input) {
      return generate(
        "generateCommitMessage",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateCommitMessage({ ...input, modelSelection }),
      );
    }),
    generatePrContent: Effect.fn("TextGeneration.generatePrContent")(function (input) {
      return generate(
        "generatePrContent",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generatePrContent({ ...input, modelSelection }),
      );
    }),
    generateBranchName: Effect.fn("TextGeneration.generateBranchName")(function* (input) {
      // The provider starts its own limit only once the installation gate lets the call in, so the
      // wait for a provider update needs one too.
      const admitted = yield* Deferred.make<void>();
      const admissionTimeout = Deferred.await(admitted).pipe(
        TextGenerationOperations.timeoutResponse({
          operation: "generateBranchName",
          responseTimeout: input.responseTimeout,
        }),
        Effect.andThen(Effect.never),
      );
      return yield* generate(
        "generateBranchName",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) =>
          Deferred.succeed(admitted, undefined).pipe(
            Effect.andThen(service.generateBranchName({ ...input, modelSelection })),
          ),
      ).pipe(Effect.raceFirst(admissionTimeout));
    }),
    generateReviewGuide: Effect.fn("TextGeneration.generateReviewGuide")(function (input) {
      return generate(
        "generateReviewGuide",
        input.modelSelection,
        input.projectId,
        (service, modelSelection) => service.generateReviewGuide({ ...input, modelSelection }),
      );
    }),
    generateTranscriptionPostProcessing: Effect.fn(
      "TextGeneration.generateTranscriptionPostProcessing",
    )(function (input) {
      return generate(
        "generateTranscriptionPostProcessing",
        input.modelSelection,
        null,
        (service, modelSelection) =>
          service.generateTranscriptionPostProcessing({ ...input, modelSelection }),
      );
    }),
    generateThreadTitle: Effect.fn("TextGeneration.generateThreadTitle")(function (input) {
      return generate(
        "generateThreadTitle",
        input.modelSelection,
        input.projectId,
        (textGeneration, modelSelection) =>
          Effect.gen(function* () {
            const linkedContext =
              input.linkedContext ??
              (yield* ThreadTitleLinks.resolveThreadTitleLinks(input).pipe(
                Effect.provideService(
                  SourceControlProviderRegistry.SourceControlProviderRegistry,
                  sourceControl,
                ),
              ));
            return yield* textGeneration.generateThreadTitle({
              ...input,
              linkedContext,
              modelSelection,
            });
          }),
      );
    }),
  });
});

export const layer = Layer.effect(TextGeneration, make).pipe(
  Layer.provideMerge(TextGenerators.layer),
);
