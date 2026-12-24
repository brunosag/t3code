import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ElevenLabsCreditsSnapshot } from "@t3tools/contracts/elevenLabsCredits";
import { buildElevenLabsRow, latestReading } from "@t3tools/shared/usagePage";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { environmentAtomList, environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { FactsRowDetail } from "./UsageLimitsOverview";

const elevenLabsCreditsListAtom = environmentAtomList("web-eleven-labs-credits", (environmentId) =>
  serverEnvironment.elevenLabsCredits({ environmentId, input: {} }),
);

export function useElevenLabsCredits(
  environmentIds: readonly EnvironmentId[],
): ElevenLabsCreditsSnapshot | null {
  const results = useAtomValue(elevenLabsCreditsListAtom(environmentIdsKey(environmentIds)));
  return latestReading(results.map((result) => AsyncResult.getOrElse(result, () => null)));
}

/** ElevenLabs' credits in Runway: the card's details, open. */
export function ElevenLabsCreditsSection({
  snapshot,
  now,
}: {
  readonly snapshot: ElevenLabsCreditsSnapshot | null;
  readonly now: number;
}) {
  const row = buildElevenLabsRow(snapshot, now, undefined, undefined);
  return row ? (
    <section className="border-t border-border/45 pt-5">
      <FactsRowDetail row={row} now={now} />
    </section>
  ) : null;
}
