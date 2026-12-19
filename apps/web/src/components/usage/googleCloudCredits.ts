import type { GoogleCloudCredit, GoogleCloudCreditsSnapshot } from "@t3tools/contracts";
import { type PaceStanding, paceStanding } from "@t3tools/client-runtime/usage-limit-controls";

const DAY = 86_400_000;

/** Local midnight starting a `YYYY-MM-DD` day. */
function dayStart(day: string): number {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year!, month! - 1, date).getTime();
}

export interface GoogleCloudCreditsView {
  /** The credit in force now, if any. */
  readonly active: {
    readonly credit: GoogleCloudCredit;
    readonly startsAt: number;
    /** End of its last day. */
    readonly endsAt: number;
    /** Share of its value left. */
    readonly remainingPercent: number;
    /** Share left at even spending over its days. */
    readonly pacePercent: number;
    readonly standing: PaceStanding | null;
  } | null;
  /** The latest credit that has ended, when none is in force. */
  readonly last: { readonly credit: GoogleCloudCredit; readonly endsAt: number } | null;
  /** A month after the latest credit started, when that is still ahead: credits have come monthly. */
  readonly nextExpectedAt: number | null;
}

export function googleCloudCreditsView(
  snapshot: GoogleCloudCreditsSnapshot,
  now: number,
): GoogleCloudCreditsView {
  const credits = snapshot.credits
    .map((credit) => ({
      credit,
      startsAt: dayStart(credit.start),
      endsAt: dayStart(credit.end) + DAY,
    }))
    .toSorted((a, b) => b.startsAt - a.startsAt);
  const current = credits.find(
    (entry) =>
      entry.credit.status !== "expired" &&
      entry.credit.remaining > 0 &&
      entry.startsAt <= now &&
      now < entry.endsAt,
  );
  const latest = credits[0];
  let nextExpectedAt: number | null = null;
  if (!current && latest) {
    const start = new Date(latest.startsAt);
    const next = new Date(start.getFullYear(), start.getMonth() + 1, start.getDate()).getTime();
    nextExpectedAt = next > now ? next : null;
  }
  if (!current) {
    const ended = credits.find((entry) => entry.endsAt <= now || entry.credit.status === "expired");
    return {
      active: null,
      last: ended ? { credit: ended.credit, endsAt: ended.endsAt } : null,
      nextExpectedAt,
    };
  }
  const span = current.endsAt - current.startsAt;
  const remainingPercent =
    current.credit.original > 0 ? (current.credit.remaining / current.credit.original) * 100 : 0;
  const pacePercent = Math.max(0, Math.min(100, ((current.endsAt - now) / span) * 100));
  return {
    active: {
      credit: current.credit,
      startsAt: current.startsAt,
      endsAt: current.endsAt,
      remainingPercent,
      pacePercent,
      standing: paceStanding({
        remainingPercent,
        paceRemainingPercent: pacePercent,
        windowMs: span,
      }),
    },
    last: null,
    nextExpectedAt: null,
  };
}

/** The freshest reading among the selected environments (each host saves its own copy). */
export function latestGoogleCloudCredits(
  snapshots: ReadonlyArray<GoogleCloudCreditsSnapshot | null>,
): GoogleCloudCreditsSnapshot | null {
  let best: GoogleCloudCreditsSnapshot | null = null;
  for (const snapshot of snapshots) {
    if (!snapshot?.available) continue;
    if (!best || Date.parse(snapshot.checkedAt ?? "") > Date.parse(best.checkedAt ?? "")) {
      best = snapshot;
    }
  }
  return best;
}
