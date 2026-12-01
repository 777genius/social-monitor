# Current-slot provider failure classification

This patch records the reviewed candidate for the host-managed provider policy. It makes the existing current-slot outage branch recognize the five typed provider failure kinds preserved by PR #808. The branch still requires at least three successful providers, at most two failed providers, and zero fetched, inserted, projected, skipped-duplicate, and accepted rows for every failed scan. A failed scan with `coverageState=partial` additionally requires positive integer `targetWindow.providerCounts` evidence for that provider; `coverageState=unavailable` does not require retained-window count evidence. It classifies the attempt as partial; it never establishes full provider coverage. In particular, `auth_failed` and `invalid_query` remain non-retryable classifications; they may enter this partial branch only under the same zero-write constraints and, when `coverageState=partial`, the same positive retained-window count requirement. Historical modes are unchanged.

The policy file is root-owned host state, not a repository-managed deploy target. This patch alone is **not** an installer: the router, physical guard, and authority stage bind exact hashes, and their updates and rollback require the existing coordinated locked transition. A future host revision may use different pins. The candidate is not evidence that it has been installed; use the production receipt for that fact.

| File | Recorded preimage SHA-256 (not present for verification) | Reported candidate SHA-256 (not independently verified) |
| --- | --- | --- |
| `/usr/local/sbin/social-monitor-posts-provider-policy.sh` | `d3a1b10016bef13d510037c3e833ca018755dd1dfa77d937724691ec9021ae01` | `b9ad052a8a0ccd00faffb8cf8b47b9b9dcadc6d641b92262e6cfe214a5f9f8ae` |

On an isolated worker with `python3`, `bash`, `jq`, and `patch`, provide the exact preimage file and run:

```sh
python3 docs/operations/collection-20261106/verify-20261130-provider-outage.py /path/to/preimage
```

The SHA-256 values above are recorded from the prior handoff, not independently verified in this workspace. The current verifier revision contains 120 synthetic policy checks. The previous PR description reported 65 checks against the exact preimage above, but no reproducible run artifact is available here to independently verify that historical claim. The current 120-check revision has not yet been executed against that root-owned preimage because it is not present in the repository or current workspace. Do not treat the expanded count as passed evidence until the exact preimage is supplied and the verifier completes. The verifier never modifies the supplied file or production state.
