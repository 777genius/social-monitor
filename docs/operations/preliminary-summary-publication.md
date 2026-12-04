# Publish one reviewed preliminary summary

This is the daily editorial import path for #826: one edition per request,
without a model call, generated-summary job or certification seal. Server labels
are always `editorially_prepared_preliminary`, `incomplete` and
`not_jev_assessed`. Citation matching does not semantically verify a claim.

**As of 2026-12-04, the seven recovered drafts have not been published.** Their
files do not establish current production source identities or receipts. Use a
qualified deployed revision with the preliminary migrations, tenant roles and
durable cleanup in place. The required PostgreSQL role/concurrency/erasure gate
remains a release condition; unit tests and standalone SQL are not substitutes.

## Access

Use the normal API base URL and authenticated user session. Every request below
carries `Authorization: Bearer <user JWT>`, `x-tenant-id` and `x-workspace-id`.
Current readers can capture references, preview and read; publish, reconcile and
withdraw require an owner or admin. Preliminary routes reject API keys and
membership derived only from token claims. Keep tokens out of request files,
logs, issue comments and this runbook.

The API must use `SUMMARY_PERSISTENCE=prisma`. Keep the intelligence worker's
durable preliminary cleanup running, including when relevance uses in-memory
persistence. In-memory summary persistence declines this workflow.

## 1. Select and review current sources

Use `GET /feed/items?interestId=<interest UUID>&limit=100`, following the cursor
when needed, to select the claims' feed rows. Each item supplies `id` (the
`feedItemId`), `sourceItemId`, `sourceBindingId` and `canonicalUrl`. Existing
reader-post results also supply the feed row ID. A URL alone is not an identity.

Capture exact current references through the ordinary authenticated API:

```http
POST /preliminary-source-references
Content-Type: application/json

{"interestId":"<interest UUID>","feedItemIds":["<selected feed UUID>"]}
```

Send 1–100 unique IDs in that interest. The response is
`{ "kind": "preliminary_source_references", "references": [...] }`, in request
order. Each reference has exactly `feedItemId`, `sourceItemId`, `sourceBindingId`,
`sourceRevisionSha256` and `url`. Copy those fields together. The hash uses the
same SQL definition as preview and final admission; do not substitute a provider
content hash, model assessment hash or locally computed digest. No privileged
SQL access is needed. The entire requested set is returned or refused.

This read supplies identities, not source text or editorial approval. Review
the current feed item and linked source against every prepared claim. Never
silently replace a revision from an older review with a fresh hash. If a source
changed, review the changed source and claim, then capture and preview the newly
reviewed edition. Older contextual sources may legitimately be cited in a later
day's edition.

## 2. Preview the exact daily edition

Send `POST /preliminary-summary-previews` with this shape. Angle-bracket strings
are placeholders, not executable production values.

```json
{
  "interestId": "<interest UUID>",
  "localDay": "2026-11-26",
  "timezone": "Europe/Kyiv",
  "periodStartedAt": "2026-11-25T22:00:00.000Z",
  "periodEndedAt": "2026-11-26T22:00:00.000Z",
  "reviewedAt": "<actual review time as YYYY-MM-DDTHH:mm:ss.sssZ>",
  "coverageDisclosure": "<reviewed limitations of this edition>",
  "title": "<reviewed title>",
  "claims": [{
    "text": "<reviewed claim>",
    "citations": [{
      "feedItemId": "<captured feedItemId>",
      "sourceItemId": "<captured sourceItemId>",
      "sourceBindingId": "<captured sourceBindingId>",
      "sourceRevisionSha256": "<captured 64-character lowercase hash>",
      "url": "<captured canonical HTTPS URL>"
    }],
    "supportingLinks": []
  }]
}
```

The UTC window must be the exact local calendar day in the IANA timezone; do
not assume every day is 24 hours. Supply 1–100 claims with 1–20 citations each.
Additional reviewed links belong in `supportingLinks` and are not asserted to
be captured feed sources. The server checks the window, references and access.

Success returns `kind: preliminary_preview`, a `digest` and sealed `edition`.
Review it and retain the exact original request body and digest in the
authorized operator's working record. The response includes server identity
and provenance fields: do not send the whole response edition as a request.
The authenticated user becomes the reviewer. Preview publishes nothing.

## 3. Publish with one stable key

Retain one idempotency key for this exact reviewed edition: 1–128 characters
from `A–Z`, `a–z`, `0–9`, `.`, `_`, `:` and `-`.

Send `POST /preliminary-publication-requests` with the **same preview request
body plus `previewDigest` equal to the returned digest**, and the
`idempotency-key` header. Keep the same reviewer, tenant, workspace, interest,
local day and timezone. Do not change `reviewedAt`, text or claim order.

`published` or `replayed` returns a receipt containing `publicationId`,
`editionDigest` and provenance. Retain it. `withdrawn` returns a receipt without
restoring content. A new key for an active UTC day window cannot overwrite its
edition; timezone aliases do not bypass that restriction.

## 4. Reconcile an uncertain result

For `status: unknown`, a dropped connection or uncertain response, send
`POST /preliminary-publication-requests/reconcile` with the **same key, body,
digest, reviewer and scope**. This operation does not publish.

- `committed`: retain the receipt and read the publication.
- `withdrawn`: retain the receipt; the content is no longer active.
- `unknown`: the outcome is still uncertain. No visible receipt is reported as
  `unknown`, not proof of non-publication.

If a retry is needed after reconciliation, repeat the original publication
request with its original key and unchanged body. Never change the key to get
past an unknown outcome. A source conflict needs a new editorial review and
preview, not a hash-only patch. Resolve the earlier attempt before deliberately
publishing a changed edition under a new key.

## 5. Read by ID or day

Use current reader access and either exact address:

- `GET /preliminary-publications/<publicationId>?interestId=<interest UUID>`
- `GET /preliminary-publication-days?interestId=<interest UUID>&localDay=2026-11-26&timezone=Europe%2FKyiv`

Success is `kind: published_preliminary` with the ID, digest and edition. The
viewer may differ from the reviewer. Reads recheck access and current source
eligibility/revisions. Withdrawn, changed or no-longer-visible sources prevent
the old payload from being served. A missing day does not resolve an uncertain
publication attempt; reconcile its exact key.

For the app, open `/summaries/preliminary` with `interestId`, `localDay`,
`timezone` and optional `publicationId` query parameters. Use the intended
workspace in the current session; do not put tenant/workspace identifiers in
this route. Check the visible preliminary, incomplete-coverage and
not-Jev-assessed labels, the displayed source hosts and the same day/edition.
The route does not replace the ordinary generated summary calendar.

## 6. Withdraw and check erasure

An owner or admin sends
`POST /preliminary-publications/<publicationId>/withdraw?interestId=<interest UUID>`
without a body. The fixed `owner_withdrawn` action atomically clears stored
edition text and source-reference rows, retaining a minimal receipt and audit.
Repeating withdrawal is safe; repeat the same ID after an unknown outcome.
The original publication key cannot resurrect withdrawn content. A replacement
requires a deliberate new review, preview and key.

Independent source/scope invalidation is hidden on reads and physically erased
by the existing intelligence-worker cleanup loop. It scans at most 100 editions
per tick with its own cursor, including scopes with no assessments. The shared
loop runs at startup and every 60 seconds. Inspect bounded
`preliminary publication cleanup completed/failed` logs for delays. Backlog,
downtime and failed ticks affect erasure time; the cadence is not a one-minute
guarantee. There is no separate edition expiry policy.

### Before retiring the cleanup-capable worker

An older worker does not call preliminary cleanup. Keeping the expanded schema
after an application rollback therefore does not preserve physical erasure for
editions left behind. The first rollout before any import has no preliminary
payload to clear; this condition matters once publication has started.

1. Finish publication work and reconcile every in-flight or unknown attempt in
   the operator record. Account for each publication ID, including editions
   already hidden after source or access changes.
2. While the qualified API and cleanup-capable worker are available, withdraw
   each recorded edition through the endpoint above. Require `status: withdrawn`
   and a receipt matching its publication ID and edition digest. Repeat the
   same withdrawal after an unknown response. On the qualified implementation,
   this acknowledged operation atomically clears the live-table edition payload
   and citation rows; its minimal receipt and audit remain.
3. Record the withdrawal receipts before retiring the last cleanup-capable
   runtime. If access loss or an unresolved attempt prevents confirmation, the
   rollback plan must retain a qualified cleanup caller and verify completion.
   Do not silently transfer that responsibility to a worker that lacks it.

A missing addressed read, empty day, revoked access or aggregate cleanup log
does not prove per-edition erasure. Where existing authorized storage inspection
is used to verify cleanup, check `edition IS NULL` and zero citation rows for
the recorded IDs without reading or exporting payloads. Unresolved erasure stays
explicit in emergency rollback evidence. This does not claim deletion from
backups or WAL or require a database restore for application rollback.

Repeat independently for each recovered draft. Count a day as published only
after its acknowledged receipt and successful addressed read. File recovery,
preview, green unit tests and unknown outcomes do not establish publication.
