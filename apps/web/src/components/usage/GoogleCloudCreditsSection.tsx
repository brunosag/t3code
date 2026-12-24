import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { GoogleCloudCreditsSnapshot } from "@t3tools/contracts/googleCloudCredits";
import { paceStandingLabel, paceStretchLabel } from "@t3tools/client-runtime/usage-limit-controls";
import { latestReading } from "@t3tools/shared/usagePage";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { RotateCwIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "../../lib/utils";
import { GoogleCloudIcon } from "../Icons";
import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { type GoogleCloudCreditsView, googleCloudCreditsView } from "./googleCloudCredits";
import { PACE_BAR_TONES, PaceBar, PaceKnob, paceBarColors } from "./LimitBar";
import type { LimitsView } from "./usagePagePreferences";

const GOOGLE_BLUE = "#4285F4";
const GOOGLE_RED = "#EA4335";
const HOUR = 3_600_000;
/** The laptop reads the console every 3 hours; past this the reading is old news. */
const STALE_MS = 12 * HOUR;

const dayFormatter = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const timeFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

const googleCloudCreditsListAtom = environmentAtomList(
  "web-google-cloud-credits",
  (environmentId) => serverEnvironment.googleCloudCredits({ environmentId, input: {} }),
);

export function useGoogleCloudCredits(
  environmentIds: readonly EnvironmentId[],
): GoogleCloudCreditsSnapshot | null {
  const results = useAtomValue(googleCloudCreditsListAtom(environmentIdsKey(environmentIds)));
  return latestReading(results.map((result) => AsyncResult.getOrElse(result, () => null)));
}

function moneyFormatter(snapshot: GoogleCloudCreditsSnapshot) {
  const format = new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: snapshot.currency ?? "BRL",
  });
  return (amount: number) => format.format(amount);
}

function GoogleCloudLogo({ className }: { readonly className?: string }) {
  return <GoogleCloudIcon aria-hidden className={cn("size-4 shrink-0", className)} />;
}

/** Google Cloud's credit in Usage -> Limits: a row of the Overview grid, a section in Runway. */
export function GoogleCloudCreditsSection({
  environmentIds,
  view,
  now,
  separate,
}: {
  readonly environmentIds: readonly EnvironmentId[];
  readonly view: LimitsView;
  readonly now: number;
  /** Set apart from the provider rows above, unless Colab's row already is. */
  readonly separate: boolean;
}) {
  const snapshot = useGoogleCloudCredits(environmentIds);
  if (!snapshot) return null;
  const credits = googleCloudCreditsView(snapshot, now);
  return view === "overview" ? (
    <OverviewRow snapshot={snapshot} credits={credits} now={now} separate={separate} />
  ) : (
    <section className="@container/pool flex flex-col gap-4 border-t border-border/45 pt-5">
      <Header snapshot={snapshot} credits={credits} now={now} />
      <CreditBar snapshot={snapshot} credits={credits} now={now} />
      <Details snapshot={snapshot} credits={credits} now={now} />
    </section>
  );
}

/** This month's spend past the credits, or null when nothing was charged. */
function chargedThisMonth(credits: GoogleCloudCreditsView): number | null {
  const amount = credits.charged?.amount ?? 0;
  return amount > 0 ? amount : null;
}

function summary(snapshot: GoogleCloudCreditsSnapshot, credits: GoogleCloudCreditsView) {
  const money = moneyFormatter(snapshot);
  if (credits.active) return `${money(credits.active.credit.remaining)} credit left`;
  const charged = chargedThisMonth(credits);
  return charged === null ? "No credit in force" : `No credit in force, ${money(charged)} charged`;
}

function CreditBar({
  snapshot,
  credits,
  now,
  size = "lead",
}: {
  readonly snapshot: GoogleCloudCreditsSnapshot;
  readonly credits: GoogleCloudCreditsView;
  readonly now: number;
  readonly size?: "lead" | "slim";
}) {
  const active = credits.active;
  if (!active) return <ChargedBar snapshot={snapshot} credits={credits} now={now} size={size} />;
  const ends = `ends in ${formatDuration(active.endsAt - now)}`;
  const text = [summary(snapshot, credits), ends].filter(Boolean).join(", ");
  return (
    <PaceBar
      color={GOOGLE_BLUE}
      remaining={active.remainingPercent}
      pace={active.pacePercent}
      standing={active.standing?.pace ?? null}
      note={active.standing ? paceStretchLabel(active.standing) : null}
      size={size}
      label={[
        `Google Cloud: ${text}`,
        active.standing ? paceStandingLabel(active.standing).toLowerCase() : null,
      ]
        .filter(Boolean)
        .join(", ")}
      title={text}
    />
  );
}

/** Between credits: what this month's usage has charged to the card, against the cap that stops Gemini. */
function ChargedBar({
  snapshot,
  credits,
  now,
  size = "lead",
}: {
  readonly snapshot: GoogleCloudCreditsSnapshot;
  readonly credits: GoogleCloudCreditsView;
  readonly now: number;
  readonly size?: "lead" | "slim";
}) {
  const money = moneyFormatter(snapshot);
  const net = credits.charged?.amount ?? 0;
  const share = credits.charged?.sharePercent ?? 0;
  const pace = credits.charged?.pacePercent ?? null;
  const standing = credits.charged?.standing ?? null;
  const cap = snapshot.cap;
  const off = cap?.geminiOn === false;
  const nextIn =
    credits.nextExpectedAt !== null ? formatDuration(credits.nextExpectedAt - now) : null;
  const charged = net > 0 ? `${money(net)} charged` : null;
  const text = [
    "No credit in force",
    charged ? `${charged} this month` : "nothing charged this month",
    cap ? (off ? "Gemini is off at the cap" : `Gemini stops at ${money(cap.amount)}`) : null,
    standing ? paceStandingLabel(standing).toLowerCase() : null,
    nextIn ? `next credit in about ${nextIn}` : null,
  ]
    .filter(Boolean)
    .join(", ");
  const note = off ? "Gemini off" : charged;
  const chargedColor = paceBarColors(GOOGLE_RED, { brandInLight: true }).base;
  return (
    <SharedTooltipTrigger
      render={
        <div
          role="img"
          aria-label={`Google Cloud: ${text}`}
          className={cn("flex min-w-0 flex-col gap-1.5", PACE_BAR_TONES)}
        />
      }
      label={text}
    >
      <div aria-hidden className="relative h-4 text-xs whitespace-nowrap tabular-nums">
        {note ? (
          <span
            className="absolute bottom-0"
            style={{
              color: chargedColor,
              ...(share < 12
                ? { left: 0 }
                : share > 88
                  ? { right: 0 }
                  : { left: `${share}%`, transform: "translateX(-50%)" }),
            }}
          >
            {note}
          </span>
        ) : null}
        {cap && !off && share <= 60 ? (
          <span className="absolute right-0 bottom-0 text-muted-foreground">
            {money(cap.amount)} cap
          </span>
        ) : null}
      </div>
      <div
        className={cn(
          "relative rounded-full bg-foreground/5 dark:bg-foreground/10",
          size === "lead" ? "h-3" : "h-1.5",
        )}
      >
        {share > 0 ? (
          <div
            className="absolute inset-y-0 left-0 rounded-full"
            style={{ width: `max(0.75rem, ${share}%)`, backgroundColor: chargedColor }}
          />
        ) : null}
        {pace !== null ? <PaceKnob pace={pace} size={size} /> : null}
      </div>
    </SharedTooltipTrigger>
  );
}

function ResetTimer({ at, now }: { readonly at: number; readonly now: number }) {
  const expected = `Next credit expected about ${dayFormatter.format(at)}`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          aria-label={`${expected}, in ${formatDuration(at - now)}`}
          className="flex items-center gap-1 text-xs whitespace-nowrap text-muted-foreground tabular-nums"
        />
      }
      label={expected}
    >
      <RotateCwIcon aria-hidden className="size-2.5 shrink-0" />
      {formatDuration(at - now)}
    </SharedTooltipTrigger>
  );
}

function Header({
  snapshot,
  credits,
  now,
}: {
  readonly snapshot: GoogleCloudCreditsSnapshot;
  readonly credits: GoogleCloudCreditsView;
  readonly now: number;
}) {
  const money = moneyFormatter(snapshot);
  const charged = chargedThisMonth(credits);
  return (
    <header className="flex min-h-7 items-center gap-2.5">
      <GoogleCloudLogo />
      <span className="text-sm font-medium text-foreground">Google Cloud</span>
      <span className="ms-auto flex items-center gap-3 text-sm text-foreground tabular-nums">
        {credits.nextExpectedAt !== null ? (
          <ResetTimer at={credits.nextExpectedAt} now={now} />
        ) : null}
        {credits.active ? (
          <>
            {money(credits.active.credit.remaining)}{" "}
            <span className="text-2xs text-muted-foreground">left</span>
          </>
        ) : charged !== null ? (
          <span className="text-destructive">{money(charged)} charged</span>
        ) : (
          <span className="text-muted-foreground">No credit</span>
        )}
      </span>
    </header>
  );
}

function Fact({
  label,
  value,
  tone,
}: {
  readonly label: string;
  readonly value: string;
  readonly tone?: "warning" | "muted";
}) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "text-end tabular-nums",
          tone === "warning"
            ? "text-destructive"
            : tone === "muted"
              ? "text-muted-foreground"
              : "text-foreground",
        )}
      >
        {value}
      </dd>
    </>
  );
}

function Group({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <h3 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
        {title}
      </h3>
      <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 text-xs">{children}</dl>
    </div>
  );
}

function Details({
  snapshot,
  credits,
  now,
}: {
  readonly snapshot: GoogleCloudCreditsSnapshot;
  readonly credits: GoogleCloudCreditsView;
  readonly now: number;
}) {
  const money = moneyFormatter(snapshot);
  const { active, last } = credits;
  const month = snapshot.month;
  const cap = snapshot.cap;
  const checkedAt = snapshot.checkedAt ? Date.parse(snapshot.checkedAt) : Number.NaN;
  const stale = Number.isFinite(checkedAt) && now - checkedAt > STALE_MS;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-4 @md/pool:grid-cols-2">
        <Group title="Credit">
          {active ? (
            <>
              <Fact
                label="Left"
                value={`${money(active.credit.remaining)} of ${money(active.credit.original)}`}
              />
              <Fact label="Ends" value={dayFormatter.format(active.endsAt - 1)} />
              {active.standing ? (
                <Fact label="Pace" value={paceStandingLabel(active.standing)} />
              ) : null}
            </>
          ) : (
            <>
              {last ? (
                <Fact
                  label="Last ended"
                  value={`${dayFormatter.format(last.endsAt - 1)}, ${money(last.credit.remaining)} unused`}
                  tone="muted"
                />
              ) : null}
              {credits.nextExpectedAt !== null ? (
                <Fact
                  label="Next expected"
                  value={`About ${dayFormatter.format(credits.nextExpectedAt)}`}
                />
              ) : null}
              {credits.charged?.standing ? (
                <Fact
                  label="Pace"
                  value={paceStandingLabel(credits.charged.standing)}
                  {...(credits.charged.standing.pace === "ahead" || credits.charged.standing.out
                    ? { tone: "warning" as const }
                    : {})}
                />
              ) : null}
            </>
          )}
        </Group>
        {month ? (
          <Group title="This month">
            <Fact label="Usage" value={money(month.usage)} />
            <Fact label="Covered by credits" value={money(Math.max(0, month.usage - month.net))} />
            <Fact
              label="Charged"
              value={money(month.net)}
              {...(month.net > 0.005 ? { tone: "warning" as const } : {})}
            />
            {cap ? (
              <Fact
                label="Gemini API"
                value={cap.geminiOn ? `Stops at ${money(cap.amount)} charged` : "Off: cap reached"}
                tone={cap.geminiOn ? "muted" : "warning"}
              />
            ) : null}
          </Group>
        ) : null}
      </div>
      {Number.isFinite(checkedAt) ? (
        <p className={cn("text-2xs", stale ? "text-warning" : "text-muted-foreground")}>
          Read from the billing console {timeFormatter.format(checkedAt)}
        </p>
      ) : null}
    </div>
  );
}

function OverviewRow({
  snapshot,
  credits,
  now,
  separate,
}: {
  readonly snapshot: GoogleCloudCreditsSnapshot;
  readonly credits: GoogleCloudCreditsView;
  readonly now: number;
  readonly separate: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cn(
              "col-span-full -mx-2 grid cursor-pointer grid-cols-subgrid items-end rounded-lg px-2 pt-1.5 pb-3.5 text-start outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-popup-open:bg-accent/40",
              separate && "mt-6",
            )}
          />
        }
        aria-label={`Google Cloud: ${summary(snapshot, credits)}. Show details`}
      >
        <span className="flex h-3 items-center">
          <GoogleCloudLogo className="size-7" />
        </span>
        <CreditBar snapshot={snapshot} credits={credits} now={now} />
        <span />
      </PopoverTrigger>
      <PopoverPopup side="bottom" width="md" className="max-w-[calc(100vw-2rem)]">
        <div className="@container/pool flex flex-col gap-4">
          <Header snapshot={snapshot} credits={credits} now={now} />
          <Details snapshot={snapshot} credits={credits} now={now} />
        </div>
      </PopoverPopup>
    </Popover>
  );
}
