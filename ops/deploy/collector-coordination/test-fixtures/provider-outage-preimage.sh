#!/usr/bin/env bash
# Synthetic wrapper around the exact generic outage-class preimage.
partial_artifact() {
  local path=$1 day=$2 mode=$3
  [[ $mode == current-slot ]] || return 1
      # Provider-outage class: every scan succeeded or failed as an unavailable or unclassified provider that returned nothing;
      # at most two providers failed and at least three succeeded. This classifies the slot as partial only,
      # never as provider coverage.
      if jq -e --arg day "$day" '
          # An empty failed scan can still have partial day coverage from earlier runs.
          # The retained day count must independently match the SLO observation.
          def outage($report): . as $scan |
            .status == "failed" and .acquisitionMode == "live_collection" and
            (.observability.failureKind as $kind | ["unavailable", "unknown", "rate_limited", "auth_failed", "invalid_query"] | any(.[]; . == $kind)) and
            (if .observability.coverageState == "unavailable" then true
             elif .observability.coverageState == "partial" then
               ($report.targetWindow.providerCounts[$scan.providerKey] | type == "number" and . > 0 and floor == .) and
               .observability.slo.evaluatedItemCount == $report.targetWindow.providerCounts[$scan.providerKey] and
               $report.qualityGates.partialProviderCoverageIsExplicit == true
             else false end) and
            ([.fetched, .inserted, .projected, .skippedDuplicates] | all(.[]; . == 0)) and
            .observability.acceptedItemCount == 0 and .observability.insertedItemCount == 0;
          . as $report |
          .schemaVersion == 1 and .artifactFormat == "reader-summary-clean-real-day-collection-v1" and
          .generatedBy == "npm run run:reader-summary-clean-real-day-collection" and
          .run.collectionDate == $day and .blockingPassed == false and .model.liveNetwork == true and
          (.inputs.providerKeys | sort) == (["github-trending-page","hacker-news","rss","reddit","x-twitter"] | sort) and
          ([.scans[] | .providerKey] | sort) == (["github-trending-page","hacker-news","rss","reddit","x-twitter"] | sort) and
          ([.scans[] | select(.status == "failed")] | length) as $failed |
          ([.scans[] | select(.status == "succeeded")] | length) as $succeeded |
          $failed >= 1 and $failed <= 2 and $succeeded >= 3 and $failed + $succeeded == 5 and
          ([.scans[] | select(.status == "failed") | outage($report)] | all) and
          .qualityGates.everyRequestedProviderSucceeded == false
        ' "$path" >/dev/null 2>&1; then
        return 0
      fi
  return 1
}
