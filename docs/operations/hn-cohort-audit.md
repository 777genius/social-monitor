# HN cohort observational audit

`POST /reader-posts/hn-cohort-audit` accepts private cohort observations under
ordinary bearer user authentication, current durable `feed.read` membership,
and the existing per-user `read:feed` limiter. It returns a `no-store` aggregate.
It makes no provider/model calls, queues no work and authorizes no recovery.

Backend activation alone does not open this POST through the existing read-only
edge. After the preliminary gateway has already been admitted, the separate
[route-only HN policy upgrade](../../ops/deploy/preliminary-web-admission/HN-AUDIT.md)
updates both nginx and Caddy without new credentials, JWTs, grants or frontend
recreation. Both component reloads and a separately authorized normal-origin
POST must be verified before claiming admission. Send exact admin Origin; the
existing Basic gateway supplies its retained server-owned bearer upstream.
Actual JWT validity and durable scoped membership remain backend requirements.

Supply tenant/workspace headers and an uncompressed UTF8 `application/json`
body with a fixed `Content-Length` of 1..65536 bytes. Chunked requests and
content encodings are refused. The parsed JSON also has a 65536-byte UTF8
serialization cap. These checks do not change the API's existing body parser
or retain raw request buffers. Keep private IDs and URLs out of query strings,
logs, screenshots and committed fixtures.
Content-Length belongs to the HTTP transport, which computes it from the actual
serialized request. The public generated method does not ask callers to set it.
The API error boundary also returns generic, no-store transport errors for this
operation, including malformed JSON rejected before controller authorization.

The body contains `interestId`, `sourceBindingId`, `scanPolicyId`, `startedAt`,
`endedAt`, `expectedBindingConfigSha256`, and `candidates`. The half-open window
`[startedAt, endedAt)` must be at most seven days. Each candidate contains a
distinct positive safe-integer `hn:` ID, a publication timestamp inside the
window, and `observedExternalUrl` (HTTP(S) or null). At most 200 candidates are
accepted. URLs have an 8192-byte UTF8 cap and cannot contain userinfo or literal
control characters. No URL is fetched or resolved.

The config digest encoding is `postgres-jsonb-text.v1`: SHA256 over UTF8 bytes
of the selected current binding's PostgreSQL `config::text`. This is explicitly
different from hashing an arbitrary legacy archive packet's literal config
string, whose whitespace and key order can differ. An expected digest mismatch
keeps primary outcomes unknown. The response never returns config values.

One Serializable, READ ONLY, DEFERRABLE tenant-scoped snapshot observes the
enabled selected interest/binding, HN catalog and matching scan policy, source
identities across all dates/bindings, and selected-interest feed matches across
all row statuses/providers/bindings. Source lookup is capped at 200 rows; feed
lookup at 2000 rows, with overflow detection. Source metadata and feed-key bytes
have a combined 16MiB cap; individual URLs/keys have an 8192-byte cap. Permission,
resource and SQL failures return unavailable rather than partial zero counts.

Primary partition counts sum to the candidate count. Overlap counters preserve
simultaneous observations and must not be summed as a partition. `VISIBLE` is
row-status evidence only, not browse eligibility. Source-present/missing-link
observations require a separate repair path because missing-only import skips
existing sources. Archive URL identity and current-source identity are observed
separately, including article fingerprint precedence.

Feed uniqueness is tenant/interest scoped while this read is workspace scoped.
It cannot rule out an unseen cross-workspace key collision. Consequently a
source-absent, scoped no-key match has primary `unknown` and a separate
`noMatchingScopedKey` overlap counter. No count means eligible, relevant,
reserved or admitted for insertion. Caller observations are not upstream
attestation. A later write must perform its own reviewed admission checks.

Focused specs run with the normal Jest runner. For real concurrent PostgreSQL
snapshot evidence, point `HN_COHORT_TEST_SOCKET` to a private local Unix socket
directory named `TEST-hn-cohort-*`, with `HN_COHORT_TEST_PORT` if needed. The
isolated cluster must use the synthetic `hn_cohort_test_admin` identity and
contain no product data. The fixture creates and drops only its synthetic
schema/reader role. Without that explicit socket, specs use PGlite and the
concurrent multi-connection case is skipped. This fixture qualifies the
observational SQL/composition contract, not deployed grants or production RLS.

Refs #823. The issue remains open until safe recovery and after-projection proof.
