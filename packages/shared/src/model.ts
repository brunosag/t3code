import {
  type CustomModelSetting,
  type ProviderOptionChoice,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  MODEL_SLUG_ALIASES_BY_PROVIDER,
  ModelCapabilities,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { copySorted } from "./Array.ts";

const DEFAULT_PROVIDER_DRIVER_KIND = ProviderDriverKind.make("codex");

export function modelSelectionCommandType(
  currentInstanceId: ProviderInstanceId,
  selection: ModelSelection,
) {
  return currentInstanceId === selection.instanceId
    ? ("thread.model-selection.set" as const)
    : ("provider.switch" as const);
}

export interface SelectableModelOption {
  slug: string;
  name: string;
  aliases?: ReadonlyArray<string> | undefined;
}

export function createModelCapabilities(input: {
  optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
}): ModelCapabilities {
  return {
    optionDescriptors: input.optionDescriptors.map(cloneDescriptor),
  };
}

function getRawSelectionValueById(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  const selection = selections?.find((candidate) => candidate.id === id);
  return selection?.value;
}

function getProviderOptionSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  return getRawSelectionValueById(selections, id);
}

function getProviderOptionStringSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === "string" ? value : undefined;
}

function getProviderOptionBooleanSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): boolean | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === "boolean" ? value : undefined;
}

export function getModelSelectionStringOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): string | undefined {
  return getProviderOptionStringSelectionValue(modelSelection?.options, id);
}

export function getModelSelectionBooleanOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): boolean | undefined {
  return getProviderOptionBooleanSelectionValue(modelSelection?.options, id);
}

function canonicalModelSelectionOptions(
  modelSelection: ModelSelection,
): ReadonlyArray<readonly [id: string, value: string | boolean]> {
  return copySorted(
    (modelSelection.options ?? []).map(
      (selection): readonly [id: string, value: string | boolean] => [
        selection.id,
        selection.value,
      ],
    ),
    // Stable sort: readers use the first entry for an id, so same-id order must survive.
    ([leftId], [rightId]) => (leftId < rightId ? -1 : leftId > rightId ? 1 : 0),
  );
}

export function modelSelectionsEqual(left: ModelSelection, right: ModelSelection): boolean {
  if (left.instanceId !== right.instanceId || left.model !== right.model) {
    return false;
  }
  const leftOptions = canonicalModelSelectionOptions(left);
  const rightOptions = canonicalModelSelectionOptions(right);
  return (
    leftOptions.length === rightOptions.length &&
    leftOptions.every(
      ([id, value], index) => id === rightOptions[index]?.[0] && value === rightOptions[index]?.[1],
    )
  );
}

/**
 * Whether a composer's draft model pick is what the thread already runs. Web sends
 * `fastMode: false` for models with a fast toggle while mobile omits it, so off counts as unset.
 */
export function draftModelPickMatchesThread(pick: ModelSelection, thread: ModelSelection): boolean {
  const withoutFastModeOff = (selection: ModelSelection) => {
    const fastMode = selection.options?.find((option) => option.id === "fastMode");
    return createModelSelection(selection.instanceId, selection.model, [
      ...(selection.options?.filter((option) => option.id !== "fastMode") ?? []),
      ...(fastMode !== undefined && fastMode.value !== false ? [fastMode] : []),
    ]);
  };
  return modelSelectionsEqual(withoutFastModeOff(pick), withoutFastModeOff(thread));
}

/** Cursor ACP can default Fast to true; T3 requires a user selection. */
export function withImplicitFastModeDefault(
  caps: ModelCapabilities,
  modelOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  const hasExplicitFastMode = modelOptions?.some((selection) => selection.id === "fastMode");
  if (hasExplicitFastMode) {
    return modelOptions ?? undefined;
  }
  const hasFastModeDescriptor = caps.optionDescriptors?.some(
    (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
  );
  if (!hasFastModeDescriptor) {
    return modelOptions ?? undefined;
  }
  return [...(modelOptions ?? []), { id: "fastMode", value: false }];
}

function resolveDescriptorChoiceValue(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
  raw: string | null | undefined,
): string | undefined {
  const trimmed = trimOrNull(raw);
  if (!trimmed) {
    return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.length === 0) {
    return trimmed;
  }
  if (
    descriptor.promptInjectedValues?.includes(trimmed) &&
    descriptor.options.some((option) => option.id === trimmed)
  ) {
    return descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.some((option) => option.id === trimmed)) {
    return trimmed;
  }
  return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
}

// Prompt-injected levels such as Ultrathink still work when typed, but pickers and agents' option
// lists do not offer them.
export function selectableProviderOptionChoices(
  descriptor: Extract<ProviderOptionDescriptor, { type: "select" }>,
) {
  return descriptor.options.filter(
    (option) => !descriptor.promptInjectedValues?.includes(option.id),
  );
}

function cloneDescriptor(descriptor: ProviderOptionDescriptor): ProviderOptionDescriptor {
  return descriptor.type === "select"
    ? {
        ...descriptor,
        options: [...descriptor.options],
        ...(descriptor.promptInjectedValues
          ? { promptInjectedValues: [...descriptor.promptInjectedValues] }
          : {}),
      }
    : { ...descriptor };
}

function cloneSelection(selection: ProviderOptionSelection): ProviderOptionSelection {
  return { ...selection };
}

function withDescriptorCurrentValue(
  descriptor: ProviderOptionDescriptor,
  rawCurrentValue: string | boolean | undefined,
): ProviderOptionDescriptor {
  if (descriptor.type === "boolean") {
    if (typeof rawCurrentValue === "boolean") {
      return {
        ...descriptor,
        currentValue: rawCurrentValue,
      };
    }
    return descriptor;
  }
  const currentValue =
    typeof rawCurrentValue === "string"
      ? resolveDescriptorChoiceValue(descriptor, rawCurrentValue)
      : resolveDescriptorChoiceValue(descriptor, descriptor.currentValue);
  if (!currentValue) {
    const { currentValue: _unusedCurrentValue, ...rest } = descriptor;
    return rest;
  }
  return {
    ...descriptor,
    currentValue,
  };
}

// Ultracode was a Claude effort level before it became its own toggle; that level ran at xhigh.
export function withLegacyUltracodeEffort<
  Selections extends ReadonlyArray<ProviderOptionSelection> | null | undefined,
>(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
  selections: Selections,
): Selections | Array<ProviderOptionSelection> {
  if (
    getRawSelectionValueById(selections, "effort") !== "ultracode" ||
    !descriptors?.some(
      (descriptor) => descriptor.id === "ultracode" && descriptor.type === "boolean",
    )
  ) {
    return selections;
  }
  return [
    ...(selections ?? []).map((selection) =>
      selection.id === "effort" && selection.value === "ultracode"
        ? { id: "effort", value: "xhigh" }
        : selection,
    ),
    ...(getRawSelectionValueById(selections, "ultracode") === undefined
      ? [{ id: "ultracode", value: true }]
      : []),
  ];
}

type OptionConflict = readonly [ProviderOptionSelection, ProviderOptionSelection];

function providerOptionConflicts(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<OptionConflict> {
  const conflicts: Array<OptionConflict> = [];
  for (const descriptor of descriptors) {
    if (descriptor.type !== "select") continue;
    for (const { id: value, conflictsWith } of descriptor.options) {
      if (conflictsWith) {
        for (const other of conflictsWith) conflicts.push([{ id: descriptor.id, value }, other]);
      }
    }
  }
  return conflicts;
}

/** The first two `selections` the model cannot run together. */
export function findProviderOptionConflict(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  selections: ReadonlyArray<ProviderOptionSelection>,
): OptionConflict | undefined {
  const selected = ({ id, value }: ProviderOptionSelection) =>
    getRawSelectionValueById(selections, id) === value;
  return providerOptionConflicts(descriptors).find(
    ([left, right]) => selected(left) && selected(right),
  );
}

/** The descriptor's values, nearest to `value` first. A lower choice wins a tie. */
function optionValuesByDistance(descriptor: ProviderOptionDescriptor, value: string | boolean) {
  if (descriptor.type === "boolean") return [!value];
  const from = descriptor.options.findIndex((choice) => choice.id === value);
  const distance = (id: string) =>
    Math.abs(descriptor.options.findIndex((choice) => choice.id === id) - from);
  return copySorted(
    selectableProviderOptionChoices(descriptor).map((choice) => choice.id),
    (left, right) => distance(left) - distance(right),
  );
}

/**
 * Moves options the model cannot run together to the nearest value it can. `picked` options
 * keep their value first, then `selected` ones, then defaults; ties go to the one listed first.
 */
export function settleProviderOptionConflicts(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  picked: ReadonlyArray<{ readonly id: string }>,
  selected: ReadonlyArray<{ readonly id: string }> = [],
): ReadonlyArray<ProviderOptionDescriptor> {
  const conflicts = providerOptionConflicts(descriptors);
  if (conflicts.length === 0) return descriptors;
  const rank = (id: string) =>
    picked.some((option) => option.id === id)
      ? 0
      : selected.some((option) => option.id === id)
        ? 1
        : 2;
  const settled = new Map<string, string | boolean>();
  const holds = ({ id, value }: ProviderOptionSelection) => settled.get(id) === value;
  for (const descriptor of copySorted(
    descriptors,
    (left, right) => rank(left.id) - rank(right.id),
  )) {
    const { id } = descriptor;
    const value = getProviderOptionCurrentValue(descriptor);
    if (value === undefined) continue;
    const fits = (candidate: string | boolean) =>
      !conflicts.some(
        ([left, right]) =>
          (left.id === id && left.value === candidate && holds(right)) ||
          (right.id === id && right.value === candidate && holds(left)),
      );
    settled.set(
      id,
      fits(value) ? value : (optionValuesByDistance(descriptor, value).find(fits) ?? value),
    );
  }
  return descriptors.map((descriptor) => {
    const value = settled.get(descriptor.id);
    return value === getProviderOptionCurrentValue(descriptor)
      ? descriptor
      : withDescriptorCurrentValue(descriptor, value);
  });
}

export function getProviderOptionDescriptors(input: {
  caps: ModelCapabilities;
  selections?: ReadonlyArray<ProviderOptionSelection> | null | undefined;
}): ReadonlyArray<ProviderOptionDescriptor> {
  const { caps } = input;
  const baseDescriptors = (caps.optionDescriptors ?? []).map(cloneDescriptor);
  const selections = withLegacyUltracodeEffort(baseDescriptors, input.selections);

  return settleProviderOptionConflicts(
    baseDescriptors.map((descriptor) =>
      withDescriptorCurrentValue(
        descriptor,
        getRawSelectionValueById(selections, descriptor.id) ?? descriptor.currentValue,
      ),
    ),
    selections ?? [],
  );
}

/**
 * `selections` after `settleProviderOptionConflicts`, with each moved option written out.
 * Entries the catalog does not list pass through.
 */
export function compatibleProviderOptionSelections(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  selections: ReadonlyArray<ProviderOptionSelection>,
  picked: ReadonlyArray<ProviderOptionSelection> = [],
): ReadonlyArray<ProviderOptionSelection> {
  if (providerOptionConflicts(descriptors).length === 0) return selections;
  const current = descriptors.map((descriptor) =>
    withDescriptorCurrentValue(descriptor, getRawSelectionValueById(selections, descriptor.id)),
  );
  const moved = new Map<string, ProviderOptionSelection>();
  settleProviderOptionConflicts(current, picked, selections).forEach((descriptor, index) => {
    const value = getProviderOptionCurrentValue(descriptor);
    if (descriptor !== current[index] && value !== undefined) {
      moved.set(descriptor.id, { id: descriptor.id, value });
    }
  });
  if (moved.size === 0) return selections;
  return [
    ...selections.map((selection) => moved.get(selection.id) ?? selection),
    ...[...moved.values()].filter(
      ({ id }) => getRawSelectionValueById(selections, id) === undefined,
    ),
  ];
}

// Codex reports "priority" and "ultrafast" tiers; "fast" is the older alias
// that Codex still maps to priority.
const FAST_SERVICE_TIER_IDS: ReadonlySet<string> = new Set(["fast", "priority", "ultrafast"]);
const STANDARD_SERVICE_TIER_ID = "default";

function withoutFastModeDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionDescriptor> {
  return descriptors.flatMap((descriptor): ProviderOptionDescriptor[] => {
    if (descriptor.id === "fastMode") return [];
    if (descriptor.id !== "serviceTier" || descriptor.type !== "select") return [descriptor];
    const options = descriptor.options.filter((option) => !FAST_SERVICE_TIER_IDS.has(option.id));
    if (options.length === descriptor.options.length) return [descriptor];
    // A select with only Standard left is no choice at all.
    if (options.length <= 1) return [];
    const currentValue =
      descriptor.currentValue !== undefined && FAST_SERVICE_TIER_IDS.has(descriptor.currentValue)
        ? STANDARD_SERVICE_TIER_ID
        : descriptor.currentValue;
    return [
      {
        ...descriptor,
        options: options.map(({ isDefault: _isDefault, ...option }) =>
          option.id === currentValue ? { ...option, isDefault: true } : option,
        ),
        ...(currentValue === undefined ? {} : { currentValue }),
      },
    ];
  });
}

function mapProviderOptionDescriptors(
  providers: ReadonlyArray<ServerProvider>,
  map: (
    descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  ) => ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ServerProvider> {
  return providers.map((provider) => ({
    ...provider,
    models: provider.models.map((model) =>
      model.capabilities?.optionDescriptors === undefined
        ? model
        : {
            ...model,
            capabilities: {
              ...model.capabilities,
              optionDescriptors: map(model.capabilities.optionDescriptors),
            },
          },
    ),
    ...(provider.workspaceSnapshots === undefined
      ? {}
      : {
          workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) =>
            snapshot.optionDescriptors === undefined
              ? snapshot
              : { ...snapshot, optionDescriptors: map(snapshot.optionDescriptors) },
          ),
        }),
  }));
}

export function withoutFastModeProviders(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> {
  return mapProviderOptionDescriptors(providers, withoutFastModeDescriptors);
}

const EFFORT_DESCRIPTOR_IDS: ReadonlySet<string> = new Set([
  "effort",
  "reasoningEffort",
  "thinking",
  "variant",
]);
const MAX_EFFORT_ID = "max";
const EFFORT_RANKS = ["off", "none", "minimal", "low", "medium", "high", "xhigh"];

/** The highest known level left, since providers list levels in either order. */
function stepDownFromMax(options: ReadonlyArray<{ readonly id: string }>): string | undefined {
  let best: { readonly id: string; readonly rank: number } | undefined;
  for (const option of options) {
    const rank = EFFORT_RANKS.indexOf(option.id);
    if (option.id !== MAX_EFFORT_ID && rank > (best?.rank ?? -1)) best = { id: option.id, rank };
  }
  return best?.id ?? options.find((option) => option.id !== MAX_EFFORT_ID)?.id;
}

function withoutMaxEffortDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionDescriptor> {
  return descriptors.flatMap((descriptor): ProviderOptionDescriptor[] => {
    if (!EFFORT_DESCRIPTOR_IDS.has(descriptor.id) || descriptor.type !== "select") {
      return [descriptor];
    }
    const options = descriptor.options.filter((option) => option.id !== MAX_EFFORT_ID);
    if (options.length === descriptor.options.length) return [descriptor];
    const fallback = stepDownFromMax(options);
    if (fallback === undefined) return [];
    const defaultWasMax = descriptor.options.some(
      (option) => option.id === MAX_EFFORT_ID && option.isDefault,
    );
    const currentValue =
      descriptor.currentValue === MAX_EFFORT_ID ? fallback : descriptor.currentValue;
    return [
      {
        ...descriptor,
        options: defaultWasMax
          ? options.map(({ isDefault: _isDefault, ...option }) =>
              option.id === fallback ? { ...option, isDefault: true } : option,
            )
          : options,
        ...(currentValue === undefined ? {} : { currentValue }),
      },
    ];
  });
}

export function withoutMaxEffortProviders(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> {
  return mapProviderOptionDescriptors(providers, withoutMaxEffortDescriptors);
}

/**
 * Steps a selected Max effort down to the highest level `descriptors` offers
 * below it. With the model's levels unknown, efforts step
 * down to `high` and an OpenCode variant falls back to the model's default.
 */
export function withoutMaxEffortSelection(
  selection: ModelSelection,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ModelSelection {
  let changed = false;
  const options = (selection.options ?? []).flatMap((option): ProviderOptionSelection[] => {
    if (!EFFORT_DESCRIPTOR_IDS.has(option.id) || option.value !== MAX_EFFORT_ID) return [option];
    changed = true;
    const descriptor = descriptors?.find((candidate) => candidate.id === option.id);
    if (descriptor === undefined) {
      return option.id === "variant" ? [] : [{ id: option.id, value: "high" }];
    }
    if (descriptor.type !== "select") return [];
    const fallback = stepDownFromMax(descriptor.options);
    return fallback === undefined ? [] : [{ id: option.id, value: fallback }];
  });
  return changed ? { ...selection, options } : selection;
}

/**
 * Claude turns off Fast Mode once the option is absent. Codex instead falls
 * back to its own configured tier, which may be fast, so `pinServiceTier`
 * states Standard explicitly.
 */
export function withoutFastModeSelection(
  selection: ModelSelection,
  options: { readonly pinServiceTier: boolean },
): ModelSelection {
  let changed = false;
  const selected = (selection.options ?? []).flatMap((option): ProviderOptionSelection[] => {
    if (option.id === "fastMode") {
      changed = true;
      return [];
    }
    if (
      option.id === "serviceTier" &&
      typeof option.value === "string" &&
      FAST_SERVICE_TIER_IDS.has(option.value)
    ) {
      changed = true;
      return [{ id: "serviceTier", value: STANDARD_SERVICE_TIER_ID }];
    }
    return [option];
  });
  if (options.pinServiceTier && !selected.some((option) => option.id === "serviceTier")) {
    changed = true;
    selected.push({ id: "serviceTier", value: STANDARD_SERVICE_TIER_ID });
  }
  return changed ? { ...selection, options: selected } : selection;
}

function getReportedOptionValue(
  id: string,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
) {
  if (
    !selection ||
    !reportedSelection ||
    selection.instanceId !== reportedSelection.instanceId ||
    selection.model !== reportedSelection.model ||
    selection.options?.some((option) => option.id === id)
  )
    return undefined;
  return getRawSelectionValueById(reportedSelection.options, id);
}

export function getProviderOptionStatedValue(
  id: string,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
) {
  return (
    getRawSelectionValueById(selection?.options, id) ??
    getReportedOptionValue(id, selection, reportedSelection)
  );
}

/** The variant choice that sends no variant; distinct from any variant name a provider defines. */
export const DEFAULT_VARIANT_CHOICE_ID = "t3:default";

export function getProviderOptionCurrentValue(
  descriptor: ProviderOptionDescriptor | null | undefined,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): string | boolean | undefined {
  if (!descriptor) {
    return undefined;
  }
  const hasExplicitOption = selection?.options?.some((option) => option.id === descriptor.id);
  // Reported values are display-only; callers that build dispatch options omit this context.
  const reportedValue = getReportedOptionValue(descriptor.id, selection, reportedSelection);
  const offersDefaultVariant =
    descriptor.type === "select" &&
    descriptor.id === "variant" &&
    descriptor.options.some((option) => option.id === DEFAULT_VARIANT_CHOICE_ID);
  // OpenCode 2 reports a session without a variant as "default", unless the model names one so.
  const reportsNoVariant =
    offersDefaultVariant &&
    reportedValue === "default" &&
    !descriptor.options.some((option) => option.id === reportedValue);
  if (reportedValue !== undefined && !reportsNoVariant) return reportedValue;
  // Without an explicit variant none is sent, which is exactly the catalog's Default choice.
  if (offersDefaultVariant && selection && !hasExplicitOption) return DEFAULT_VARIANT_CHOICE_ID;
  if (descriptor.id === "variant" && selection && !hasExplicitOption) return undefined;
  if (descriptor.type === "boolean") {
    return descriptor.currentValue;
  }
  if (descriptor.currentValue) {
    return descriptor.currentValue;
  }
  return descriptor.options.find((option) => option.isDefault)?.id;
}

export function getProviderOptionCurrentLabel(
  descriptor: ProviderOptionDescriptor | null | undefined,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): string | undefined {
  if (!descriptor) {
    return undefined;
  }
  if (descriptor.type === "boolean") {
    return typeof descriptor.currentValue === "boolean"
      ? descriptor.currentValue
        ? "On"
        : "Off"
      : undefined;
  }
  const currentValue = getProviderOptionCurrentValue(descriptor, selection, reportedSelection);
  return (
    descriptor.options.find((option) => option.id === currentValue)?.label ??
    (getReportedOptionValue(descriptor.id, selection, reportedSelection) === "default"
      ? "Default"
      : descriptor.id === "variant"
        ? "Unknown"
        : undefined)
  );
}

/** Custom model presets store translated labels. Providers can also give a named tier their own id. */
export function serviceTierSpeed(
  option: ProviderOptionChoice | undefined,
): "fast" | "ultrafast" | null {
  if (!option || option.id === "default") return null;
  if (option.id === "ultrafast") return "ultrafast";
  if (option.id === "fast" || option.id === "priority") return "fast";
  return option.label === "Fast" ? "fast" : option.label === "Ultrafast" ? "ultrafast" : null;
}

export function buildProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!descriptors || descriptors.length === 0) {
    return undefined;
  }

  const nextSelections: Array<ProviderOptionSelection> = [];

  for (const descriptor of descriptors) {
    const value = getProviderOptionCurrentValue(descriptor);
    if (typeof value === "string" || typeof value === "boolean") {
      nextSelections.push({ id: descriptor.id, value });
    }
  }

  return nextSelections.length > 0 ? nextSelections : undefined;
}

export function buildExplicitProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!selections || selections.length === 0) {
    return undefined;
  }
  const explicitIds = new Set(
    withLegacyUltracodeEffort(descriptors, selections).map(({ id }) => id),
  );
  const normalized = buildProviderOptionSelectionsFromDescriptors(descriptors)?.filter(
    (selection) => explicitIds.has(selection.id),
  );
  return normalized && normalized.length > 0 ? normalized : undefined;
}

export function isClaudeUltrathinkPrompt(text: string | null | undefined): boolean {
  return typeof text === "string" && /\bultrathink\b/i.test(text);
}

export function codexModelFamily(slug: string): string {
  return slug.startsWith("openai.gpt-") ? slug.slice("openai.".length) : slug;
}

export function formatModelSlugName(slug: string): string {
  const separator = slug.lastIndexOf("/") + 1;
  const prefix = slug.slice(0, separator);
  const name = slug.slice(separator);
  if (/^gpt-\d/i.test(name)) {
    return (
      prefix + name.replace(/^gpt/i, "GPT").replace(/-([a-z])/g, (_, c) => "-" + c.toUpperCase())
    );
  }
  if (!/^(claude-(opus|sonnet|haiku|fable)|gemini|grok|composer)-\d/i.test(name)) return slug;
  return (
    prefix +
    name
      .replace(/^(claude-[a-z]+-\d+)-(\d{1,2})(?=-|\[|$)/i, "$1.$2")
      .split("-")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ")
  );
}

export function normalizeModelSlug(
  model: string | null | undefined,
  provider: ProviderDriverKind = DEFAULT_PROVIDER_DRIVER_KIND,
): string | null {
  const trimmed = normalizeCustomModelSlug(model);
  if (!trimmed) {
    return null;
  }

  const aliases = MODEL_SLUG_ALIASES_BY_PROVIDER[provider] ?? {};
  const aliased = Object.prototype.hasOwnProperty.call(aliases, trimmed)
    ? aliases[trimmed]
    : undefined;
  return typeof aliased === "string" ? aliased : trimmed;
}

/** Custom model identifiers are provider-owned, so only trim them; never expand aliases. */
export function normalizeCustomModelSlug(model: string | null | undefined): string | null {
  if (typeof model !== "string") {
    return null;
  }

  return model.trim() || null;
}

export interface CustomModelDefinition {
  readonly slug: string;
  readonly name: string;
  readonly capabilities: ModelCapabilities | null;
}

const decodeCustomModelCapabilities = Schema.decodeUnknownOption(ModelCapabilities);

export function readCustomModelEntries(value: unknown): CustomModelDefinition[] {
  if (!Array.isArray(value)) return [];
  const entries: CustomModelDefinition[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const record =
      typeof raw === "string"
        ? { slug: raw }
        : raw !== null && typeof raw === "object"
          ? (raw as { slug?: unknown; name?: unknown; capabilities?: unknown })
          : null;
    if (!record) continue;
    const slug = normalizeCustomModelSlug(typeof record.slug === "string" ? record.slug : null);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const name =
      (typeof record.name === "string" ? normalizeCustomModelSlug(record.name) : null) ?? slug;
    const capabilities =
      record.capabilities === undefined || record.capabilities === null
        ? null
        : Option.getOrNull(decodeCustomModelCapabilities(record.capabilities));
    entries.push({
      slug,
      name,
      capabilities: capabilities
        ? createModelCapabilities({ optionDescriptors: capabilities.optionDescriptors ?? [] })
        : null,
    });
  }
  return entries;
}

export function toCustomModelSetting(entry: CustomModelDefinition): CustomModelSetting {
  const descriptors = entry.capabilities?.optionDescriptors ?? [];
  const name = entry.name !== entry.slug ? entry.name : undefined;
  if (!name && descriptors.length === 0) return entry.slug;
  return {
    slug: entry.slug,
    ...(name ? { name } : {}),
    ...(descriptors.length > 0
      ? { capabilities: createModelCapabilities({ optionDescriptors: descriptors }) }
      : {}),
  };
}

export function resolveSelectableModel(
  provider: ProviderDriverKind,
  value: string | null | undefined,
  options: ReadonlyArray<SelectableModelOption>,
): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const direct = options.find((option) => option.slug === trimmed);
  if (direct) {
    return direct.slug;
  }

  const byName = options.find((option) => option.name.toLowerCase() === trimmed.toLowerCase());
  if (byName) {
    return byName.slug;
  }

  const byAlias = options.find((option) =>
    option.aliases?.some((alias) => alias.toLowerCase() === trimmed.toLowerCase()),
  );
  if (byAlias) {
    return byAlias.slug;
  }

  const normalized = normalizeModelSlug(trimmed, provider);
  if (!normalized) {
    return null;
  }

  const resolved = options.find((option) => option.slug === normalized);
  return resolved ? resolved.slug : null;
}

function trimOrNull<T extends string>(value: T | null | undefined): T | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim() as T;
  return trimmed || null;
}

function cloneSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
): Array<ProviderOptionSelection> {
  return selections.map(cloneSelection);
}

export function createModelSelection(
  instanceId: ProviderInstanceId,
  model: string,
  options?: ReadonlyArray<ProviderOptionSelection> | null,
): ModelSelection {
  const selections = options ? cloneSelections(options) : [];
  const base: ModelSelection = {
    instanceId,
    model,
  };
  return selections.length > 0 ? { ...base, options: selections } : base;
}

// A queued turn keeps its other explicit choices even if the catalog changed while offline.
export function normalizeQueuedCodexEffort(
  selection: ModelSelection,
  capabilities: ModelCapabilities | null | undefined,
): ModelSelection {
  const effort = getModelSelectionStringOptionValue(selection, "reasoningEffort");
  if (!capabilities || !effort || !selection.options) return selection;
  const descriptor = capabilities.optionDescriptors?.find(({ id }) => id === "reasoningEffort");
  const value =
    descriptor?.type === "select" ? resolveDescriptorChoiceValue(descriptor, effort) : undefined;
  if (value === effort) return selection;
  const options = selection.options.filter(({ id }) => id !== "reasoningEffort");
  if (value) options.push({ id: "reasoningEffort", value });
  return createModelSelection(selection.instanceId, selection.model, options);
}

export function normalizeSelectionOptions(
  selection: ModelSelection,
  driver: string | undefined,
  capabilities: ModelCapabilities | null | undefined,
  current?: ModelSelection | null,
): ModelSelection {
  if (!capabilities || driver === "antigravity") return selection;
  let selections = selection.options;
  // An ACP provider choice can select the entire catalog. Restoring another model's saved
  // provider would switch back before the agent can load the picked model.
  if (
    driver === "acpRegistry" &&
    current?.instanceId === selection.instanceId &&
    current.model !== selection.model
  ) {
    const provider = getModelSelectionStringOptionValue(current, "provider");
    const selector = capabilities.optionDescriptors?.find(({ id }) => id === "provider");
    if (selector?.type === "select") {
      const withoutProvider = selections?.filter(({ id }) => id !== "provider");
      selections =
        provider && selector.options.some(({ id }) => id === provider)
          ? [...(withoutProvider ?? []), { id: "provider", value: provider }]
          : withoutProvider;
    }
  }
  if (!selections?.length) {
    return selection.options?.length
      ? { instanceId: selection.instanceId, model: selection.model }
      : selection;
  }
  if (driver === "codex") {
    const saved = getModelSelectionStringOptionValue(selection, "serviceTier");
    const tier = capabilities.optionDescriptors?.find(({ id }) => id === "serviceTier");
    const wantsFast =
      saved === "fast" ||
      saved === "priority" ||
      (saved === undefined && getModelSelectionBooleanOptionValue(selection, "fastMode"));
    if (wantsFast && tier?.type === "select" && !tier.options.some(({ id }) => id === saved)) {
      const fast =
        tier.options.find(({ id }) => id === "fast" || id === "priority") ??
        tier.options.find(({ label }) => label === "Fast");
      if (fast) {
        selections = [
          ...selections.filter(({ id }) => id !== "serviceTier"),
          { id: "serviceTier", value: fast.id },
        ];
      }
    }
  }
  const options = buildExplicitProviderOptionSelectionsFromDescriptors(
    getProviderOptionDescriptors({ caps: capabilities, selections }),
    selections,
  );
  return options
    ? { ...selection, options }
    : { instanceId: selection.instanceId, model: selection.model };
}

/** A slug without its version numbers, and those numbers: "claude-opus-5-5" is `claude-opus`, 5.5. */
function splitModelVersion(slug: string) {
  const parts = slug.split("-");
  const isVersion = (part: string) => /^\d+(\.\d+)*$/.test(part);
  return {
    family: parts.filter((part) => !isVersion(part)).join("-"),
    version: parts.filter(isVersion).flatMap((part) => part.split(".").map(Number)),
  };
}

function compareVersions(left: ReadonlyArray<number>, right: ReadonlyArray<number>) {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * The selection to use in place of one whose model the user has since hidden: the newest listed
 * model of its family, else the user's default on that provider, else the provider's own, keeping
 * the options the new model has. A listed model comes back as is; null means nothing can replace it.
 */
export function replaceHiddenModel(
  selection: ModelSelection,
  {
    provider,
    hiddenModels,
    defaultSelection,
  }: {
    readonly provider: Pick<ServerProvider, "driver" | "models"> | undefined;
    readonly hiddenModels: ReadonlyArray<string> | undefined;
    readonly defaultSelection?: ModelSelection | null | undefined;
  },
): ModelSelection | null {
  if (!hiddenModels?.length) return selection;
  const models = provider?.models ?? [];
  const find = (slug: string) =>
    models.find((model) => model.slug === slug) ??
    models.find((model) => model.aliases?.includes(slug));
  const current = find(selection.model);
  const slug = current?.slug ?? selection.model;
  if (current?.isCustom || !hiddenModels.includes(slug)) return selection;

  const listed = models.filter(
    (model) => !model.isLegacy && (model.isCustom || !hiddenModels.includes(model.slug)),
  );
  const { family } = splitModelVersion(slug);
  const [newest] = copySorted(
    listed.filter((model) => splitModelVersion(model.slug).family === family),
    (left, right) =>
      compareVersions(splitModelVersion(right.slug).version, splitModelVersion(left.slug).version),
  );
  const preferred =
    defaultSelection?.instanceId === selection.instanceId
      ? find(defaultSelection.model)
      : undefined;
  const replacement =
    newest ??
    listed.find((model) => model === preferred) ??
    listed.find((model) => model.isDefault) ??
    listed[0];
  return replacement === undefined
    ? null
    : normalizeSelectionOptions(
        { ...selection, model: replacement.slug },
        provider?.driver,
        replacement.capabilities,
      );
}

/** A model picker's pick: re-picking the current model keeps its options, another model keeps only an ACP provider choice. */
export function pickModelSelection(
  current: ModelSelection | null | undefined,
  instanceId: ProviderInstanceId,
  model: string,
  entries: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly driverKind: string;
    readonly models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "capabilities">>;
  }> = [],
): ModelSelection {
  if (current?.instanceId === instanceId && current.model === model) return current;
  const entry = entries.find((candidate) => candidate.instanceId === instanceId);
  return normalizeSelectionOptions(
    createModelSelection(instanceId, model),
    entry?.driverKind,
    entry?.models.find(({ slug }) => slug === model)?.capabilities,
    current,
  );
}

export function resolvePromptInjectedEffort(
  caps: ModelCapabilities,
  rawEffort: string | null | undefined,
): string | null {
  const trimmed = trimOrNull(rawEffort);
  if (!trimmed) return null;
  const descriptors = getProviderOptionDescriptors({ caps });
  for (const descriptor of descriptors) {
    if (descriptor.type === "select" && descriptor.promptInjectedValues?.includes(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

// Command names allow any token without a second slash.
export const SLASH_COMMAND_PATTERN = /^\/[^\s/]+(?:\s|$)/u;

/**
 * Before further lines, the first line's indentation belongs to the code or outline they form, so
 * only leading blank lines go. A slash command only runs at the very start, so it is never indented.
 */
export function trimMessageText(text: string): string {
  const trimmed = text.replace(/^\s*\n/u, "").trimEnd();
  const body = trimmed.trimStart();
  return trimmed.includes("\n") && !SLASH_COMMAND_PATTERN.test(body) ? trimmed : body;
}

export function applyClaudePromptEffortPrefix(
  text: string,
  effort: string | null | undefined,
): string {
  const trimmed = trimMessageText(text);
  // Prefixing slash commands prevents Claude invocation.
  if (!trimmed || effort !== "ultrathink" || SLASH_COMMAND_PATTERN.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.trimStart().startsWith("Ultrathink:")) {
    return trimmed;
  }
  return `Ultrathink:\n${trimmed}`;
}
