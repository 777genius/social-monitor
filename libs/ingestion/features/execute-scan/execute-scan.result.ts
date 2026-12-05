import type { SourceFetchTelemetry } from "../../ports";

export type ExecuteScanResult = {
  readonly scanJobId: string;
  readonly fetched: number;
  readonly inserted: number;
  readonly skippedDuplicates: number;
  readonly projected: number;
  readonly warnings: readonly string[];
  readonly telemetry?: SourceFetchTelemetry;
  /** Persisted attempt counters do not restore the original provider telemetry. */
  readonly replayedWithoutTelemetry?: true;
};
