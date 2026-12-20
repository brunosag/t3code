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
  /**
   * When between credits, this month's charged spend against the Gemini cap and,
   * when both the cap and the gap to the next credit are known, its even pace.
   */
  readonly charged: {
    readonly amount: number;
    /** Share of the cap charged (0..100; 100 when Gemini is off at the cap). */
    readonly sharePercent: number;
    /** Share of the gap elapsed at even spending (0..100), or null when unknown. */
    readonly pacePercent: number | null;
    readonly standing: PaceStanding | null;
  } | null;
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
    const net = snapshot.month?.net ?? 0;
    const amount = net >= 0.005 ? net : 0;
    const cap = snapshot.cap;
    const off = cap?.geminiOn === false;
    const hasCap = cap !== undefined && cap.amount > 0;
    const sharePercent = off ? 100 : hasCap ? Math.min(100, (amount / cap.amount) * 100) : 0;
    let pacePercent: number | null = null;
    let standing: PaceStanding | null = null;
    if (hasCap && ended && nextExpectedAt !== null && nextExpectedAt > ended.endsAt) {
      const gapSpan = nextExpectedAt - ended.endsAt;
      const elapsed = Math.max(0, Math.min(gapSpan, now - ended.endsAt));
      pacePercent = (elapsed / gapSpan) * 100;
      standing = paceStanding({
        remainingPercent: 100 - sharePercent,
        paceRemainingPercent: 100 - pacePercent,
        windowMs: gapSpan,
      });
    }
    return {
      active: null,
      last: ended ? { credit: ended.credit, endsAt: ended.endsAt } : null,
      nextExpectedAt,
      charged: { amount, sharePercent, pacePercent, standing },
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
    charged: null,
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
