import { UsageProviderKind } from "@t3tools/contracts/usage";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, writeLocalStorageValue } from "../../hooks/useLocalStorage";

/** Whether Limits shows the overview bars or each provider's runway chart. */
export const LimitsView = Schema.Literals(["overview", "runway"]);
export type LimitsView = typeof LimitsView.Type;

const STORAGE_KEY = "t3code:usage-page-preferences:v1";
const UsagePagePreferencesSchema = Schema.Struct({
  metric: Schema.Literals(["cost", "tokens", "limits"]),
  windowDays: Schema.Literals([1, 7, 30, 90]),
  hiddenProviders: Schema.optional(Schema.Array(UsageProviderKind)),
  providerOrder: Schema.optional(Schema.Array(UsageProviderKind)),
  hiddenLimits: Schema.optional(Schema.Array(Schema.String)),
  showOtherModels: Schema.optional(Schema.Boolean),
  hiddenAccountRows: Schema.optional(Schema.Array(UsageProviderKind)),
  // Renamed from `limitsView` ("fork" | "upstream"), which older saves still carry and decoding ignores.
  limitsTab: Schema.optional(LimitsView),
  breakdown: Schema.optional(Schema.Literals(["app", "project", "thread", "model", "time"])),
  subscription: Schema.optional(Schema.Literals(["all", "claude", "chatgpt", "google"])),
});
export type UsagePagePreferences = typeof UsagePagePreferencesSchema.Type;

const DEFAULT_PREFERENCES: UsagePagePreferences = { metric: "limits", windowDays: 30 };

export function readUsagePagePreferences(): UsagePagePreferences {
  try {
    return getLocalStorageItem(STORAGE_KEY, UsagePagePreferencesSchema) ?? DEFAULT_PREFERENCES;
  } catch (error) {
    console.error("Could not read Usage page preferences.", error);
    return DEFAULT_PREFERENCES;
  }
}

export function saveUsagePagePreferences(patch: Partial<UsagePagePreferences>): void {
  writeLocalStorageValue(
    STORAGE_KEY,
    (current) => ({ ...current, ...patch }),
    DEFAULT_PREFERENCES,
    UsagePagePreferencesSchema,
    { keepRejected: true },
  );
}
