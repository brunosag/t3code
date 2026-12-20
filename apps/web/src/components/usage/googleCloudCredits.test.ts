import type { GoogleCloudCreditsSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { googleCloudCreditsView, latestGoogleCloudCredits } from "./googleCloudCredits";

const credit = {
  name: "Google Developer Program premium benefit",
  status: "active",
  original: 240,
  remaining: 120,
  start: "2026-11-25",
  end: "2026-12-18",
};
const snapshot = (credits = [credit]): GoogleCloudCreditsSnapshot => ({
  available: true,
  checkedAt: "2026-12-10T12:00:00.000Z",
  currency: "BRL",
  credits,
});
const at = (year: number, month: number, day: number) => new Date(year, month - 1, day).getTime();

describe("googleCloudCreditsView", () => {
  it("measures the credit in force against even spending through its last day", () => {
    const view = googleCloudCreditsView(snapshot(), at(2026, 12, 7));
    expect(view.active?.remainingPercent).toBe(50);
    // 12 of its 24 days are left.
    expect(view.active?.pacePercent).toBe(50);
    expect(view.active?.endsAt).toBe(at(2026, 12, 19));
    expect(view.nextExpectedAt).toBeNull();
    expect(view.charged).toBeNull();
  });

  it("expects the next credit a month after the last one started once it has ended", () => {
    const view = googleCloudCreditsView(
      snapshot([{ ...credit, status: "expired" }]),
      at(2026, 12, 19),
    );
    expect(view.active).toBeNull();
    expect(view.last?.credit.remaining).toBe(120);
    expect(view.nextExpectedAt).toBe(at(2026, 12, 25));
    expect(view.charged?.pacePercent).toBeNull();
  });

  it("paces charged spend against the cap across the gap until the next credit", () => {
    const snap: GoogleCloudCreditsSnapshot = {
      ...snapshot([{ ...credit, status: "expired" }]),
      month: { usage: 268.76, net: 13 },
      cap: { amount: 26, geminiOn: true },
    };
    // 1 of 6 gap days (Dec 19..25) elapsed => 1/6 of cap expected, 1/2 charged.
    const ahead = googleCloudCreditsView(snap, at(2026, 12, 20));
    expect(ahead.charged?.sharePercent).toBe(50);
    expect(ahead.charged?.pacePercent).toBeCloseTo(100 / 6, 5);
    expect(ahead.charged?.standing?.pace).toBe("ahead");
    expect(ahead.charged?.standing?.out).toBe(false);

    // 4 of 6 gap days elapsed => 2/3 expected, 1/2 charged.
    const under = googleCloudCreditsView(snap, at(2026, 12, 23));
    expect(under.charged?.pacePercent).toBeCloseTo((4 / 6) * 100, 5);
    expect(under.charged?.standing?.pace).toBe("under");

    // Once the expected arrival passes without a new credit, no pace tick applies.
    const overdue = googleCloudCreditsView(snap, at(2026, 12, 26));
    expect(overdue.nextExpectedAt).toBeNull();
    expect(overdue.charged?.pacePercent).toBeNull();
    expect(overdue.charged?.standing).toBeNull();

    // Once the cap turns Gemini off, the charged bar is full and standing is out.
    const off = googleCloudCreditsView(
      { ...snap, cap: { amount: 26, geminiOn: false } },
      at(2026, 12, 20),
    );
    expect(off.charged?.sharePercent).toBe(100);
    expect(off.charged?.standing?.out).toBe(true);
  });
});

describe("latestGoogleCloudCredits", () => {
  it("prefers the freshest available reading", () => {
    const older = { ...snapshot(), checkedAt: "2026-12-10T09:00:00.000Z" };
    const newer = snapshot();
    expect(latestGoogleCloudCredits([null, { available: false, credits: [] }, older, newer])).toBe(
      newer,
    );
  });
});
