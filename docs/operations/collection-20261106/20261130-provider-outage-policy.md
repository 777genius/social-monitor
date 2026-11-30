# Current-slot provider failure classification

This patch records the reviewed candidate for the host-managed provider policy. It makes the existing current-slot outage branch recognize the five typed provider failure kinds preserved by PR #808. The branch still requires at least three successful providers, at most two failed providers, at least three successful providers, positive integer `targetWindow.providerCounts` evidence for each failed provider, and zero fetched, inserted, projected, skipped-duplicate, and accepted rows for every failed scan. It classifies the attempt as partial; it never establishes full provider coverage. Historical modes are unchanged.

The policy file is root-owned host state, not a repository-managed deploy target. This patch alone is **not** an installer: the router, physical guard, and authority stage bind exact hashes, and their updates and rollback require the existing coordinated locked transition. A future host revision may use different pins. The candidate is not evidence that it has been installed; use the production receipt for that fact.

| File | Preimage SHA-256 | Candidate SHA-256 |
| --- | --- | --- |
| `/usr/local/sbin/social-monitor-posts-provider-policy.sh` | `d3a1b10016bef13d510037c3e833ca018755dd1dfa77d937724691ec9021ae01` | `b9ad052a8a0ccd00faffb8cf8b47b9b9dcadc6d641b92262e6cfe214a5f9f8ae` |

On an isolated worker with `python3`, `bash`, `jq`, and `patch`, provide the exact preimage file and run:

```sh
python3 docs/operations/collection-20261106/verify-20261130-provider-outage.py /path/to/preimage
```

The verifier checks both SHA-256 values, applies and reverses the patch in a temporary directory, and exercises synthetic five-provider reports. It never modifies the supplied file or production state.
