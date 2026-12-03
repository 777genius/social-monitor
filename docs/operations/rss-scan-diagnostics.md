# RSS scan outcome diagnostics

A successful RSS scan can have warnings even when the provider returned zero
items. Its `scan_jobs.execution_metadata.rssFeedDiagnostics` now records bounded
aggregate counts: requested and failed feeds, `notModified`, empty and item
feeds, truncated feeds, rejected entries, and warning counts by generator
(limit, normalization, historical rejection, recency and XML entity failure).
No feed URL, query string, error message, title, body or per-feed identifier is
persisted in these counters. The old metadata remains valid: missing diagnostics
means unknown, not zero.

These observations do not prove upstream completeness. A `304`, empty feed or
zero accepted items is not evidence that no posts exist. For a scan where every
feed fails and the provider throws, these successful-scan counters are absent;
use the existing failure status and metadata instead. Existing scan jobs are not
backfilled.

The counters share the existing `scan_jobs.execution_metadata` lifecycle,
authorization and backup treatment. They do not create a new table, a new
retention period, or an independent deletion mechanism. Review any change to
scan-job retention or public metadata access with these fields included.
