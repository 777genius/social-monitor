# Candidate only; sourced by the pinned native router with its lock held.
reddit_oauth_register_admission() {
  [[ $# == 5 && ${EUID:-$(id -u)} == 0 ]] || return 1
  local attempt=$1 key=$2 plan=$3 manifest=$4 dataset=$5 ledger="$state/reddit-oauth-qualified-journals" ids day tenant workspace interest binding registered
  [[ $attempt =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
     $key =~ ^[a-f0-9]{64}$ && $plan =~ ^[a-f0-9]{64}$ && $manifest =~ ^[a-f0-9]{64}$ && $dataset =~ ^[a-f0-9]{64}$ &&
     $role == social_monitor_collection_v2 && $manifest == "$reddit_oauth_manifest_sha" &&
     $state == /var/lib/platform/social-monitor/collection && -d $ledger && ! -L $ledger &&
     $(stat -c '%u:%g:%a' "$ledger") == 0:0:700 ]] || return 1
  "$fence" check-lock || return 1
  [[ -f $reddit_oauth_manifest && ! -L $reddit_oauth_manifest && $(stat -c '%u:%g:%a:%h' "$reddit_oauth_manifest") == 0:0:600:1 &&
     $(sha256sum "$reddit_oauth_manifest" | cut -d' ' -f1) == "$manifest" &&
     -f $ledger/dataset-$dataset.manifest-pin && ! -L $ledger/dataset-$dataset.manifest-pin &&
     $(stat -c '%u:%g:%a:%h' "$ledger/dataset-$dataset.manifest-pin") == 0:0:600:1 &&
     $(cat "$ledger/dataset-$dataset.manifest-pin") == "$manifest" &&
     -f $ledger/$key.native-claim && ! -L $ledger/$key.native-claim &&
     $(stat -c '%u:%g:%a:%h' "$ledger/$key.native-claim") == 0:0:600:1 &&
     $(cat "$ledger/$key.native-claim") == "id=$attempt plan_sha256=$plan manifest_sha256=$manifest" ]] || return 1
  jq -e --arg dataset "$dataset" '.schemaVersion==1 and .mode=="reddit-oauth-prepared" and .datasetSha256==$dataset and .scope.providerKey=="reddit"' "$reddit_oauth_manifest" >/dev/null || return 1
  ids=$(jq -ce --arg key "$key" --arg plan "$plan" '[.partitions[]|select(.key==$key and .planSha256==$plan)]|
    if length==1 and (.[0].selectedIds|length>=1 and length<=100 and all(.[];test("^t3_[a-z0-9]{4,12}$")) and (unique|length)==length)
    then .[0].selectedIds else error("partition") end' "$reddit_oauth_manifest") || return 1
  day=$(jq -er --arg key "$key" '.partitions[]|select(.key==$key)|.day' "$reddit_oauth_manifest") || return 1
  read -r tenant workspace interest binding < <(jq -er '.scope|[.tenantId,.workspaceId,.interestId,.sourceBindingId]|join(" ")' "$reddit_oauth_manifest")
  reddit_oauth_closed_day "$day" || return 1
  [[ $tenant =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
     $workspace =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ && $interest =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ &&
     $binding =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]] || return 1
  registered=$(psql_data "SELECT social_monitor_oauth_receipt.register_admission('$attempt','$manifest','$key','$plan',
    '$tenant'::uuid,'$workspace'::uuid,'$interest'::uuid,'$binding'::uuid,'$day'::date,
    ARRAY(SELECT 'reddit:'||v FROM jsonb_array_elements_text('$ids'::jsonb) v ORDER BY v COLLATE \"C\"))") || return 1
  [[ $registered == registered ]]
}
