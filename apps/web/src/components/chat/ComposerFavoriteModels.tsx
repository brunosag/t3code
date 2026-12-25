import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useGT } from "gt-react";
import { CheckIcon, ChevronRightIcon } from "lucide-react";
import type { KeyboardEvent } from "react";

import { useEnvironmentModelPreferences } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { providerModelKey, sortProviderModelItems } from "@t3tools/client-runtime/model-ordering";
import {
  isProviderInstancePickerVisible,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { shouldIncludeModelPickerOption } from "./ModelPickerContent";
import { getDisplayModelName, type ModelEsque } from "./providerIconUtils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const ROW =
  "flex h-9 w-full shrink-0 cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-sm text-foreground outline-none hover:bg-foreground/[0.06] focus-visible:bg-foreground/[0.06] disabled:cursor-not-allowed disabled:opacity-64";

interface FavoriteRow {
  readonly instanceId: ProviderInstanceId;
  readonly slug: string;
  readonly name: string;
  readonly disabledReason: string | null;
  /** Position in its provider's catalog, which orders models within a provider. */
  readonly catalogIndex: number;
}

/** Up and Down walk the models; Right crosses to the effort column. */
function moveBetweenModels(event: KeyboardEvent<HTMLDivElement>, onFocusEffort: () => void) {
  if (event.key === "ArrowRight") {
    event.preventDefault();
    onFocusEffort();
    return;
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const rows = [
    ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
      "[data-favorite-model]:not(:disabled)",
    ),
  ];
  const at = rows.indexOf(document.activeElement as HTMLButtonElement);
  const next =
    rows[Math.min(rows.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)))];
  if (!next) return;
  event.preventDefault();
  next.focus();
}

/**
 * Tutor's model column for the composer: the starred models by name, the one in force checked
 * (listed too when it isn't starred), and a last row that opens the full picker.
 */
export function ComposerFavoriteModels(props: {
  environmentId: EnvironmentId | null;
  activeInstanceId: ProviderInstanceId;
  /** The model in force, already resolved to its catalog slug. */
  activeModel: string;
  lockedProvider: ProviderDriverKind | null;
  lockedContinuationGroupKey: string | null;
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  getModelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  /** The pick is for side chats, not the thread. */
  sideChat: boolean;
  onPick: (instanceId: ProviderInstanceId, model: string) => void;
  onShowAllModels: () => void;
  onFocusEffort: () => void;
}) {
  const gt = useGT();
  const { favorites } = useEnvironmentModelPreferences(props.environmentId);
  const rowFor = (instanceId: ProviderInstanceId, slug: string): FavoriteRow | null => {
    const entry = props.instanceEntries.find((candidate) => candidate.instanceId === instanceId);
    const options = props.modelOptionsByInstance.get(instanceId) ?? [];
    const catalogIndex = options.findIndex((o) => o.slug === slug);
    const option = options[catalogIndex];
    if (!entry || !option || !isProviderInstancePickerVisible(entry)) return null;
    const include = shouldIncludeModelPickerOption({
      entry,
      option,
      activeInstanceId: props.activeInstanceId,
      activeModel: props.activeModel,
    });
    if (!include) return null;
    const locked =
      props.lockedProvider !== null &&
      (entry.driverKind !== props.lockedProvider ||
        (props.lockedContinuationGroupKey !== null &&
          entry.continuationGroupKey !== props.lockedContinuationGroupKey));
    return {
      instanceId,
      slug,
      catalogIndex,
      name: getDisplayModelName(option),
      disabledReason: locked
        ? gt`${{ provider: entry.displayName }} is unavailable in this thread. Start a new thread to switch providers.`
        : props.getModelDisabledReason(instanceId, slug),
    };
  };
  const activeKey = providerModelKey(props.activeInstanceId, props.activeModel);
  // The full picker's Favorites order, so its numbered shortcuts name the same models.
  const starred = sortProviderModelItems(
    favorites
      .flatMap((favorite) => rowFor(favorite.provider, favorite.model) ?? [])
      .toSorted((a, b) => a.catalogIndex - b.catalogIndex),
    { instanceOrder: props.instanceEntries.map((entry) => entry.instanceId) },
  );
  const active = starred.some((row) => providerModelKey(row.instanceId, row.slug) === activeKey)
    ? null
    : rowFor(props.activeInstanceId, props.activeModel);
  const rows = active ? [active, ...starred] : starred;

  return (
    <div
      role="radiogroup"
      aria-label={gt`Model`}
      className="flex min-w-0 flex-col gap-0.5 overflow-y-auto overscroll-contain p-1.5"
      onKeyDown={(event) => moveBetweenModels(event, props.onFocusEffort)}
    >
      <div className="px-2.5 pt-1.5 pb-1 text-muted-foreground text-xs">
        {props.sideChat ? gt`Side chat model` : gt`Model`}
      </div>
      {rows.map((row) => {
        const chosen = providerModelKey(row.instanceId, row.slug) === activeKey;
        const button = (
          <button
            key={providerModelKey(row.instanceId, row.slug)}
            type="button"
            role="radio"
            aria-checked={chosen}
            data-favorite-model
            // One tab stop: the model in force.
            tabIndex={chosen ? 0 : -1}
            disabled={row.disabledReason !== null}
            className={ROW}
            onClick={() => props.onPick(row.instanceId, row.slug)}
          >
            <span className="min-w-0 flex-1 truncate">{row.name}</span>
            {chosen ? <CheckIcon aria-hidden className="size-3.5 shrink-0" /> : null}
          </button>
        );
        return row.disabledReason === null ? (
          button
        ) : (
          // A disabled button takes no pointer events, so the reason hangs on a wrapper.
          <SharedTooltipTrigger
            key={providerModelKey(row.instanceId, row.slug)}
            render={<span className="flex" />}
            label={row.disabledReason}
            side="left"
          >
            {button}
          </SharedTooltipTrigger>
        );
      })}
      <button
        type="button"
        data-favorite-model
        tabIndex={rows.length === 0 ? 0 : -1}
        className={cn(
          ROW,
          "text-muted-foreground hover:text-foreground focus-visible:text-foreground",
        )}
        onClick={props.onShowAllModels}
      >
        <span className="min-w-0 flex-1 truncate">{gt`More models…`}</span>
        <ChevronRightIcon aria-hidden className="size-4 shrink-0" />
      </button>
    </div>
  );
}
