# X partial collection and artifact v1 compatibility

The v1 collection artifact keeps two independent facts:

- `observability.coverageState` is the existing volume/freshness SLO state.
  `complete` does not establish upstream or requested-range completeness.
- `observability.collectionComplete` is the provider's requested-range evidence:
  `true`, `false`, or absent (unknown). Missing evidence is never synthesized as
  `true`; malformed values are rejected. Window-count recomputation preserves it.

A known partial X result can therefore have `coverageState: complete` and
`collectionComplete: false` when enough fresh rows were retained. Product-level
collection state remains `partial`, and rolling receipts preserve the explicit
boolean. Existing SLO acceptance thresholds and retry/admission policy are not
changed by this compatibility repair. No safe automatic X continuation cursor is
claimed.

The regression matrix runs the actual producer and the `scan_passes` jq predicate
recorded in `collection-20261106/20261109-partial-recovery.patch`. It covers
true/false/absent evidence, rate-limited SLOs, contradictory SLO fields and malformed
completeness. This proves compatibility of that recorded coverage predicate only.
It does not execute the full host policy or identify its installed version.

Before production rollout, verify the installed provider-policy bytes and test
the exact full validator against retained old artifacts and new producer fixtures.
The historical snapshot `c481f7174395184e43f2ff33cd5841fa23133b079a84a1b5be87026d873860f7`
mentioned in issue #828 is not available in this checkout. Do not update host pins,
apply a patch without its verified preimage, or replay collection to repair an
artifact refusal after retained writes.
