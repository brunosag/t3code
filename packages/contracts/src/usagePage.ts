import * as Schema from "effect/Schema";

import { ColabUsageSnapshot } from "./colabUsage.ts";
import { ElevenLabsCreditsSnapshot } from "./elevenLabsCredits.ts";
import { GoogleCloudCreditsSnapshot } from "./googleCloudCredits.ts";
import {
  ResetPlanKind,
  ServerProviderUsageLimits,
  UsageLimitSourceAccount,
} from "./providerUsageLimits.ts";

/** A bar cell inside a bank row (such as one held Colab grant). */
export const UsagePaceBarCell = Schema.Struct({
  /** Relative width of this cell (e.g. original grant size). */
  weight: Schema.Finite,
  /** Share of this cell still left (0..1). */
  left: Schema.Finite,
  /** Even-pace share left on the cell that expires next (0..1). */
  pace: Schema.optional(Schema.Finite),
});
export type UsagePaceBarCell = typeof UsagePaceBarCell.Type;

export const UsagePaceBar = Schema.Struct({
  /** Share remaining (0..1). Ignored when `cells` is present. */
  remaining: Schema.Finite,
  /** Even-pace share remaining (0..1), or null when there is no clock. */
  pace: Schema.NullOr(Schema.Finite),
  /** "ahead" (spent early), "under" (to spare), "on", or null when used up / no clock. */
  standing: Schema.NullOr(Schema.Literals(["ahead", "under", "on"])),
  /** Short note positioned over the off-pace stretch, fill, or cell (e.g. "−1d 3h", "+25%", "−11.2/h"). */
  note: Schema.NullOr(Schema.String),
  /** How `note` is coloured: faded base for spent early, base for spare, muted for burn, danger for charged. */
  noteTone: Schema.Literals(["spent", "base", "muted", "danger"]),
  /** Right-aligned ceiling label when room permits (e.g. "R$ 26,00 cap"). */
  capNote: Schema.optional(Schema.String),
  /** Epoch ms for the live ticking countdown under the pace tick (or bar end when no tick). */
  resetsAtMs: Schema.NullOr(Schema.Finite),
  /** `resetsAtMs` is when a banked reset is planned for (past once due), not a reset of the limit's. */
  countsToPlannedUse: Schema.optional(Schema.Boolean),
  /** Optional bank cells replacing the single continuous fill. */
  cells: Schema.optional(Schema.Array(UsagePaceBarCell)),
  /** Brand color override (e.g. red for charged spend between credits). */
  colorLight: Schema.optional(Schema.String),
  colorDark: Schema.optional(Schema.String),
  lighter: Schema.optional(Schema.Boolean),
  accessibilityLabel: Schema.String,
});
export type UsagePaceBar = typeof UsagePaceBar.Type;

export const UsageBankedSummary = Schema.Struct({
  count: Schema.Int,
  soonestExpiryMs: Schema.NullOr(Schema.Finite),
});
export type UsageBankedSummary = typeof UsageBankedSummary.Type;

export const UsageInlineSession = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  bar: UsagePaceBar,
  banked: Schema.NullOr(UsageBankedSummary),
});
export type UsageInlineSession = typeof UsageInlineSession.Type;

export const UsageStaleNote = Schema.Struct({
  accountLabel: Schema.String,
  checkedAtMs: Schema.Finite,
});
export type UsageStaleNote = typeof UsageStaleNote.Type;

export const UsageDetailWindow = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  remainingPercent: Schema.Int,
  resetsAtMs: Schema.NullOr(Schema.Finite),
  paceRemainingPercent: Schema.NullOr(Schema.Int),
});
export type UsageDetailWindow = typeof UsageDetailWindow.Type;

export const UsageDetailAccountWindow = Schema.Struct({
  label: Schema.String,
  remainingPercent: Schema.Int,
});
export type UsageDetailAccountWindow = typeof UsageDetailAccountWindow.Type;

const ResetPlanMoment = Schema.Struct({
  kind: ResetPlanKind,
  atMs: Schema.Finite,
  /** What it takes to spend the limit by then. */
  note: Schema.String,
  /** The banked reset to use then. */
  creditId: Schema.optional(Schema.String),
});

/** When a limit resets: on its schedule, or at a moment picked before it. */
export const ResetPlanOffer = Schema.Struct({
  windowId: Schema.String,
  label: Schema.String,
  selected: Schema.NullOr(ResetPlanMoment),
  choices: Schema.Array(Schema.Struct({ ...ResetPlanMoment.fields, label: Schema.String })),
  /** The limit's own reset, and the latest a picked time can be. */
  scheduledAtMs: Schema.Finite,
});
export type ResetPlanOffer = typeof ResetPlanOffer.Type;

export const UsageDetailBankedOption = Schema.Struct({
  creditId: Schema.NullOr(Schema.String),
  label: Schema.String,
  availableCount: Schema.Int,
  expiresAtMs: Schema.NullOr(Schema.Finite),
});
export type UsageDetailBankedOption = typeof UsageDetailBankedOption.Type;

export const UsageDetailAccount = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  email: Schema.optional(Schema.String),
  image: Schema.optional(Schema.String),
  disabled: Schema.Boolean,
  envKey: Schema.String,
  sourceId: Schema.NullOr(Schema.String),
  accountId: Schema.NullOr(Schema.String),
  instanceId: Schema.NullOr(Schema.String),
  windows: Schema.Array(UsageDetailAccountWindow),
  bankedOptions: Schema.Array(UsageDetailBankedOption),
  /** Empty for logins no hub holds. */
  resets: Schema.Array(ResetPlanOffer),
});
export type UsageDetailAccount = typeof UsageDetailAccount.Type;

const RunwayPoint = Schema.Struct({ atMs: Schema.Finite, remaining: Schema.Finite });

/** A provider's lead limit over time: what was recorded, and where it goes at the current burn (`limitRunway`). */
export const UsagePageRunway = Schema.Struct({
  nowMs: Schema.Finite,
  fromMs: Schema.Finite,
  toMs: Schema.Finite,
  remaining: Schema.Finite,
  /** Recorded balance in unbroken stretches, the last ending now. */
  past: Schema.Array(Schema.Array(RunwayPoint)),
  projection: Schema.Array(RunwayPoint),
  refills: Schema.Array(
    Schema.Struct({
      atMs: Schema.Finite,
      percent: Schema.Int,
      top: Schema.Finite,
      banked: Schema.Boolean,
    }),
  ),
  /** Where the current burn leaves nothing, within the chart. */
  out: Schema.NullOr(Schema.Struct({ atMs: Schema.Finite, untilMs: Schema.Finite })),
  /** Where the safe pace runs from now. */
  safeEnd: Schema.NullOr(RunwayPoint),
  burnText: Schema.NullOr(Schema.String),
  safeText: Schema.NullOr(Schema.String),
  /** Burning faster than is safe. */
  ahead: Schema.Boolean,
});
export type UsagePageRunway = typeof UsagePageRunway.Type;

export const UsageProviderDetail = Schema.Struct({
  kind: Schema.Literal("provider"),
  driver: Schema.String,
  windows: Schema.Array(UsageDetailWindow),
  accounts: Schema.Array(UsageDetailAccount),
  runway: Schema.optional(Schema.NullOr(UsagePageRunway)),
});
export type UsageProviderDetail = typeof UsageProviderDetail.Type;

export const UsageBankPoint = Schema.Struct({
  atMs: Schema.Finite,
  balance: Schema.Finite,
});
export type UsageBankPoint = typeof UsageBankPoint.Type;

export const UsageBankStep = Schema.Struct({
  atMs: Schema.Finite,
  from: Schema.Finite,
  to: Schema.Finite,
  /** True when a grant shares its day with an expiry, so only the net drop is labeled. */
  joined: Schema.Boolean,
  label: Schema.String,
});
export type UsageBankStep = typeof UsageBankStep.Type;

export const UsageBankMonth = Schema.Struct({
  startMs: Schema.Finite,
  endMs: Schema.Finite,
  label: Schema.String,
  current: Schema.Boolean,
});
export type UsageBankMonth = typeof UsageBankMonth.Type;

export const UsageBankGpu = Schema.Struct({
  name: Schema.String,
  memoryLabel: Schema.String,
  rateText: Schema.String,
  hours: Schema.Finite,
  hoursText: Schema.String,
  share: Schema.Finite,
});
export type UsageBankGpu = typeof UsageBankGpu.Type;

export const UsageBankMachineSpend = Schema.Struct({
  name: Schema.String,
  amount: Schema.Finite,
  amountText: Schema.String,
  share: Schema.Finite,
});
export type UsageBankMachineSpend = typeof UsageBankMachineSpend.Type;

export const UsageBankDaySpend = Schema.Struct({
  startMs: Schema.Finite,
  spent: Schema.Finite,
  spentText: Schema.String,
  machines: Schema.Array(UsageBankMachineSpend),
});
export type UsageBankDaySpend = typeof UsageBankDaySpend.Type;

export const UsageBankDetail = Schema.Struct({
  kind: Schema.Literal("bank"),
  balance: Schema.Finite,
  balanceText: Schema.String,
  unit: Schema.String,
  /** Reference steady daily spend that clears held grants and keeps up with future ones (e.g. "14 CU/d even pace"). */
  paceText: Schema.optional(Schema.String),
  chart: Schema.Struct({
    fromMs: Schema.Finite,
    toMs: Schema.Finite,
    nowMs: Schema.Finite,
    maxY: Schema.Finite,
    maxYText: Schema.String,
    halfYText: Schema.String,
    history: Schema.Array(UsageBankPoint),
    future: Schema.Array(UsageBankPoint),
    steps: Schema.Array(UsageBankStep),
    months: Schema.Array(UsageBankMonth),
  }),
  running: Schema.NullOr(
    Schema.Struct({
      label: Schema.String,
      rateText: Schema.String,
      leftText: Schema.String,
    }),
  ),
  gpus: Schema.Array(UsageBankGpu),
  spend: Schema.Struct({
    daysCount: Schema.Int,
    totalText: Schema.String,
    days: Schema.Array(UsageBankDaySpend),
    totals: Schema.Array(UsageBankMachineSpend),
  }),
});
export type UsageBankDetail = typeof UsageBankDetail.Type;

export const UsageFactTone = Schema.Literals(["normal", "warning", "danger", "muted"]);
export type UsageFactTone = typeof UsageFactTone.Type;

export const UsageFactItem = Schema.Struct({
  label: Schema.String,
  value: Schema.String,
  tone: Schema.optional(UsageFactTone),
});
export type UsageFactItem = typeof UsageFactItem.Type;

export const UsageFactGroup = Schema.Struct({
  title: Schema.String,
  items: Schema.Array(UsageFactItem),
});
export type UsageFactGroup = typeof UsageFactGroup.Type;

export const UsageChargeCall = Schema.Struct({
  atMs: Schema.Finite,
  purpose: Schema.String,
  /** Reckoned from its tokens, since only days are billed; null without a price to go by. */
  costText: Schema.NullOr(Schema.String),
});
export type UsageChargeCall = typeof UsageChargeCall.Type;

/** What one app was billed on a day for one model, and the calls behind it, newest first. */
export const UsageCharge = Schema.Struct({
  key: Schema.String,
  app: Schema.String,
  model: Schema.String,
  costText: Schema.String,
  /** Not on the bill yet, so its cost is its calls'. */
  pending: Schema.Boolean,
  /** What was charged of it after credits and discounts, or null when all of it was. */
  chargedText: Schema.NullOr(Schema.String),
  /** How many calls it has, or that none was recorded. */
  callsText: Schema.String,
  calls: Schema.Array(UsageChargeCall),
  /** The part of the charge no recorded call explains, or null. */
  unrecordedText: Schema.NullOr(Schema.String),
});
export type UsageCharge = typeof UsageCharge.Type;

export const UsageChargeDay = Schema.Struct({
  day: Schema.String,
  label: Schema.String,
  totalText: Schema.String,
  charges: Schema.Array(UsageCharge),
});
export type UsageChargeDay = typeof UsageChargeDay.Type;

export const UsageFactsDetail = Schema.Struct({
  kind: Schema.Literal("facts"),
  headline: Schema.NullOr(Schema.String),
  headlineTone: Schema.optional(UsageFactTone),
  bar: Schema.NullOr(UsagePaceBar),
  groups: Schema.Array(UsageFactGroup),
  /** Newest day first. */
  chargeDays: Schema.optional(Schema.Array(UsageChargeDay)),
  footnote: Schema.NullOr(
    Schema.Struct({
      text: Schema.String,
      checkedAtMs: Schema.optional(Schema.Finite),
      tone: Schema.optional(UsageFactTone),
    }),
  ),
});
export type UsageFactsDetail = typeof UsageFactsDetail.Type;

export const UsagePageDetail = Schema.Union([
  UsageProviderDetail,
  UsageBankDetail,
  UsageFactsDetail,
]);
export type UsagePageDetail = typeof UsagePageDetail.Type;

export const UsagePageRow = Schema.Struct({
  id: Schema.String,
  icon: Schema.String,
  displayName: Schema.String,
  colorLight: Schema.String,
  colorDark: Schema.String,
  lighter: Schema.Boolean,
  /** Shown instead of bars when every account is off or every limit is hidden. */
  message: Schema.NullOr(Schema.String),
  lead: Schema.NullOr(UsagePaceBar),
  leadBanked: Schema.NullOr(UsageBankedSummary),
  inlineSessions: Schema.Array(UsageInlineSession),
  staleNotes: Schema.Array(UsageStaleNote),
  accessibilityLabel: Schema.String,
  detail: UsagePageDetail,
});
export type UsagePageRow = typeof UsagePageRow.Type;

export const UsagePageSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  generatedAtMs: Schema.Finite,
  reserveTicketsColumn: Schema.Boolean,
  rows: Schema.Array(UsagePageRow),
});
export type UsagePageSnapshot = typeof UsagePageSnapshot.Type;

/** Minimal provider slice passed for additional paired environments in multi-server pooling. */
export const UsagePageProviderInput = Schema.Struct({
  instanceId: Schema.String,
  driver: Schema.String,
  displayName: Schema.String,
  enabled: Schema.Boolean,
  installed: Schema.Boolean,
  email: Schema.optional(Schema.String),
  authLabel: Schema.optional(Schema.String),
  workspaceId: Schema.optional(Schema.String),
  usageLimits: Schema.optional(ServerProviderUsageLimits),
});
export type UsagePageProviderInput = typeof UsagePageProviderInput.Type;

export const UsagePageSourceInput = Schema.Struct({
  id: Schema.String,
  checkedAt: Schema.String,
  accounts: Schema.Array(UsageLimitSourceAccount),
});
export type UsagePageSourceInput = typeof UsagePageSourceInput.Type;

export const UsagePageExtraEnvironment = Schema.Struct({
  envKey: Schema.String,
  providers: Schema.Array(UsagePageProviderInput),
  usageLimitSources: Schema.Array(UsagePageSourceInput),
  colabUsage: Schema.optional(ColabUsageSnapshot),
  googleCloudCredits: Schema.optional(GoogleCloudCreditsSnapshot),
  elevenLabsCredits: Schema.optional(ElevenLabsCreditsSnapshot),
});
export type UsagePageExtraEnvironment = typeof UsagePageExtraEnvironment.Type;

export const UsagePageGetInput = Schema.Struct({
  /** Client key for the server answering this request (default "local"). */
  localEnvKey: Schema.optional(Schema.String),
  /** IANA time zone for day/month boundaries (e.g. "America/Sao_Paulo"). */
  timeZone: Schema.optional(Schema.String),
  /** BCP-47 locale tag for currency and date formatting. */
  locale: Schema.optional(Schema.String),
  /** Additional paired servers whose usage data should be pooled into the page. */
  extraEnvironments: Schema.optional(Schema.Array(UsagePageExtraEnvironment)),
});
export type UsagePageGetInput = typeof UsagePageGetInput.Type;
