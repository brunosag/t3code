import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { GoogleCloudCreditsSnapshot } from "@t3tools/contracts/googleCloudCredits";
import { buildGoogleCloudRow, latestGoogleCloudReading } from "@t3tools/shared/usagePage";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { FactsRowDetail } from "./UsageLimitsOverview";

const googleCloudCreditsListAtom = environmentAtomList(
  "web-google-cloud-credits",
  (environmentId) => serverEnvironment.googleCloudCredits({ environmentId, input: {} }),
);

export function useGoogleCloudCredits(
  environmentIds: readonly EnvironmentId[],
): GoogleCloudCreditsSnapshot | null {
  const results = useAtomValue(googleCloudCreditsListAtom(environmentIdsKey(environmentIds)));
  return latestGoogleCloudReading(
    results.map((result) => AsyncResult.getOrElse(result, () => null)),
  );
}

/** Google Cloud's credit and charges in Runway: the card's details, open. */
export function GoogleCloudCreditsSection({
  snapshot,
  now,
}: {
  readonly snapshot: GoogleCloudCreditsSnapshot | null;
  readonly now: number;
}) {
  const row = buildGoogleCloudRow(snapshot, now, undefined, undefined);
  return row ? (
    <section className="border-t border-border/45 pt-5">
      <FactsRowDetail row={row} now={now} />
    </section>
  ) : null;
}
