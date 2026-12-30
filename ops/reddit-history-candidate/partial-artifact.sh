#!/usr/bin/env bash
# Candidate validator only; it does not open a role, take a lock, or write a receipt.
reddit_best_effort_artifact() {
  [[ $# == 2 ]] || return 1
  reddit_best_effort_validate_artifact "$1" "$2" changed
}

reddit_best_effort_no_write_artifact() {
  [[ $# == 2 ]] || return 1
  reddit_best_effort_validate_artifact "$1" "$2" unchanged
}

reddit_best_effort_validate_artifact() {
  [[ $# == 3 && ( $3 == changed || $3 == unchanged ) ]] || return 1
  local path=$1 day=$2 evidence=$3 end
  [[ $day =~ ^2026-12-(19|2[0-6])$ && -f $path && ! -L $path ]] || return 1
  [[ $(basename "$path") == "reader-summary-clean-real-day-collection.$day.v1.json" ]] || return 1
  [[ $(wc -c < "$path") -gt 0 && $(wc -c < "$path") -le 2097152 ]] || return 1
  end=$(date -u -d "$day + 1 day" +%FT00:00:00.000Z) || return 1
  jq -se --arg day "$day" --arg window_end "$end" --arg evidence "$evidence" '
    def uint: type == "number" and . >= 0 and floor == .;
    def fp: type == "string" and test("^[0-9a-f]{8}$");
    def epoch: if type == "string" and test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$")
      then try (sub("\\.[0-9]{3}Z$"; "Z") | fromdateiso8601) catch null else null end;
    length == 1 and (.[0] | . as $r |
      .schemaVersion == 1 and .artifactFormat == "reader-summary-clean-real-day-collection-v1" and
      .generatedBy == "npm run run:reader-summary-clean-real-day-collection" and
      .run.collectionDate == $day and .inputs.database == "local-postgres" and
      .inputs.scope.tenantId == "00000000-0000-7000-8000-000000006101" and
      .inputs.scope.workspaceId == "00000000-0000-7000-8000-000000006102" and
      .inputs.providerKeys == ["reddit"] and .inputs.coverage == "BEST_EFFORT_PARTIAL" and
      .inputs.targetPublishedWindow.startInclusive == ($day + "T00:00:00.000Z") and
      .inputs.targetPublishedWindow.endExclusive == $window_end and
      (.run.startedAt | epoch) != null and (.run.completedAt | epoch) != null and
      (.run.startedAt | epoch) >= ($window_end | epoch) and (.run.completedAt | epoch) >= (.run.startedAt | epoch) and
      .blockingPassed == false and .qualityGates.noRawSecretFragments == true and
      .model.liveNetwork == true and .model.liveNetworkProviderKeys == ["reddit"] and
      .model.durableSnapshotReuseProviderKeys == [] and
      .model.rawProviderPayloadPersistedInReport == false and .model.rawPostTextPersistedInReport == false and
      .model.rawProviderConfigPersistedInReport == false and
      (.targets | length == 1) and (.scans | length == 1) and
      .targets[0].providerKey == "reddit" and .scans[0].providerKey == "reddit" and
      (.targets[0].bindingFingerprint | fp) and (.targets[0].interestFingerprint | fp) and
      (.targets[0].workspaceFingerprint | fp) and .scans[0].bindingFingerprint == .targets[0].bindingFingerprint and
      .scans[0].status == "succeeded" and .scans[0].acquisitionMode == "live_collection" and
      (.scans[0] | has("failureFingerprint") | not) and
      (.scans[0] | has("executionState") | not) and
      ([.scans[0].fetched, .scans[0].inserted, .scans[0].projected, .scans[0].skippedDuplicates] | all(.[]; uint)) and
      .scans[0].observability.rateLimitEventCount == 0 and
      (if $evidence == "changed" then
        (.scans[0].inserted > 0 or .scans[0].projected > 0) and
        (.targetWindow.providerCounts | keys == ["reddit"]) and
        (.targetWindow.providerCounts.reddit | uint and . > 0) and
        (.targetWindow.newestItemAtByProvider | keys == ["reddit"]) and
        (.targetWindow.newestItemAtByProvider.reddit | epoch) >= (($day + "T00:00:00.000Z") | epoch) and
        (.targetWindow.newestItemAtByProvider.reddit | epoch) < ($window_end | epoch)
      else
        .scans[0].inserted == 0 and .scans[0].projected == 0 and
        ((.targetWindow.providerCounts == {} and .targetWindow.newestItemAtByProvider == {}) or
         ((.targetWindow.providerCounts | keys == ["reddit"]) and
          (.targetWindow.providerCounts.reddit | uint and . > 0) and
          (.targetWindow.newestItemAtByProvider | keys == ["reddit"]) and
          (.targetWindow.newestItemAtByProvider.reddit | epoch) >= (($day + "T00:00:00.000Z") | epoch) and
          (.targetWindow.newestItemAtByProvider.reddit | epoch) < ($window_end | epoch)))
      end))
  ' "$path" >/dev/null 2>&1
}
