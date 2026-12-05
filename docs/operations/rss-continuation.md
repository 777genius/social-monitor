# RSS continuation and partial X collection

RSS still uses its existing scan cursor and idempotent source projection.
There is no additional queue, table or automatic historical replay.

## RSS cursor behavior

A truncated response stores hashes of consumed publication revisions, scoped
to the feed and selection settings. Until its known suffix is drained, the
next request is unconditional and skips those revisions before selecting its
next page. Deduplication still uses publication identity, so conflicting duplicate
GUIDs cannot spend multiple page slots. An edit to an already consumed GUID is
delivered before the new document validator is committed. Undated/unusable
entries cannot trap the scan on the same prefix. A global multi-feed limit marks
only returned or deliberately filtered entries consumed. Feeds without HTTP
validators retain their consumed revisions while another feed still has pending work.

The age cutoff is calculated from full documents before slicing and retained
across pending passes. Reordering is safe because continuation uses publication
revisions, not offsets. Feed insertion, removal or content revision during
continuation keeps coverage unknown, including later 304 responses. Parser
rejections and unusable entries also retain incomplete evidence in both pending
and drained cursors. The code cannot retrieve entries an upstream publisher has removed. A drained response does not prove historical upstream
completeness.

Resources are bounded by the existing 5 MiB HTTP response limit and 100-item
page cap, plus 36 feeds, 4096 consumed revisions per feed and 512 KiB serialized
cursor. Reaching a cursor limit refuses advancement with an actionable failure;
it does not silently discard remaining revisions or commit the validator.

Legacy validator-only cursors retain their prior meaning. This fix prevents
new suffix loss; it cannot infer entries omitted before upgrade. Malformed
continuation state drops its validator and safely replays the bounded prefix.
No titles, bodies or raw publication IDs are added to continuation state.
Existing feed URLs in multi-feed cursors keep their existing storage boundary.

## Rollback and completion

Pending cursors omit top-level ETag/Last-Modified values, which forces an
initial unconditional request. This does not make downgrade tail-safe: a D5
writer ignores `continuation` and `coverageUnknown`, can reprocess the same
bounded prefix, then save validators without the unfinished tail or its coverage
evidence. Idempotent projection prevents duplicate rows, not that loss of state.

Before the first continuation-aware write, identify every actual RSS writer
sharing the cursor storage. Keep those writers continuation-aware, or keep their
downlevel replacements stopped through the existing service/timer/task controls.
A successful old scan, an empty response or the first replay does not establish
that a pending tail was recovered. Do not treat a drained cursor with unknown
coverage as proof of historical completeness.

The finite API/summary-worker/frontend rollback does not downgrade separate
ingestion/daily-runner consumers; preserve their qualified images, entrypoints
and mounted code. See [the application rollback boundary](d5-target-application-rollback.md).
Normal conditional polling resumes after a continuation-aware writer persists
a completed cursor.

A partial RSS result exposes collectionComplete=false and backfillPending=true
only when its client supplied a usable bounded continuation. Missing
completeness stays unknown. Invalid source entries and changed feeds remain
explicitly incomplete rather than becoming complete because enough rows exist.

## X partial snapshots

Known interruption/budget signals and an explicit collector run.partial flag
retain useful posts while recording incomplete collection without a safe resume
cursor. Existing admission applies its bounded transient cooldown to these
successful partial snapshots. Resumable partial results remain eligible for
continuation. Quantity/freshness SLO and explicit collection completeness stay
separate through scan metadata and artifact window-proof aggregation.

## Recovery after an interrupted scan report

A saved successful attempt contains ingestion counters, not the original provider
telemetry. Replaying it does not fetch the provider or advance the cursor again.
If its terminal monitoring report was not committed, the recovered report marks
collection incomplete with no claimed resume evidence and uses the existing
bounded cooldown. The next ordinary RSS scan still reads its durable continuation.
The returned result and daily artifact also retain incomplete collection when
`replayedWithoutTelemetry` is present, even if retained rows meet the volume SLO.
The warning identifies unavailable evidence; original diagnostics are not rebuilt
from counts. A terminal monitoring report that already committed keeps its original
metadata through the existing idempotent reporting path.

## Verification boundary

Focused fixtures exercise real HTTP RSS parsing/provider continuation and the
X provider/registry/metadata/admission/artifact path without external accounts.
They do not establish live provider availability, recover historical gaps or
qualify a production deployment. The integrated release gate records executed
tests and deployment evidence separately.
