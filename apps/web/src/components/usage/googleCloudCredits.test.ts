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
  });

  it("expects the next credit a month after the last one started once it has ended", () => {
    const view = googleCloudCreditsView(
      snapshot([{ ...credit, status: "expired" }]),
      at(2026, 12, 19),
    );
    expect(view.active).toBeNull();
    expect(view.last?.credit.remaining).toBe(120);
    expect(view.nextExpectedAt).toBe(at(2026, 12, 25));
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
