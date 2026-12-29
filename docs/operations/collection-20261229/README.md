# Offline collector pin-cascade experiment

These files are an offline experiment against privately captured, hash-pinned
host preimages. They do not install anything and their output is explicitly
unqualified. Run the regression checks with a private directory containing the
exact captured preimages and the patched policy:

```sh
python3 -B docs/operations/collection-20261229/test-unknown-execution-policy.py PREIMAGE_DIR/policy.before
python3 -B docs/operations/collection-20261229/test-pin-cascade.py PREIMAGE_DIR
```

The policy regression rejects an unknown execution state in the current-slot
artifact paths while retaining the existing handling of known provider outages.
The synthetic transition regression also extracts the captured new-attempt
admission function: it accepts only the old image before the pin change and
only the candidate image after it, while preserving the tested historical-mode
image rules. This does not validate retained historical receipts or a live host.
An additional offline graph model checks all 64 old/new combinations and
single-file tampering against the candidate's pinned dependency edges. It does
also execute the captured stage's pure source-hash and metadata verifier with
synthetic metadata. It does not execute the full native guards, validate real
filesystem custody, or establish an atomic host update protocol.
At 2026-12-29 11:56 UTC, a read-only production inventory found 301
completed or reconciled current-slot artifacts with no `executionState` field;
the inventory found no missing, malformed or unsafe artifact in that scope.
That field-level compatibility check does not validate the complete artifacts,
their receipts, or records created after the inventory.
The cascade generator computes dependent hashes only; metadata supplied on its
command line is not verified and is not release authorization.

A read-only host inventory on 2026-12-29 found all six pinned contents
unchanged. The admission helper is root-owned mode `0600`; the earlier offline
manifest incorrectly described it as `0644`. The manifest and regression test
now preserve the observed restrictive mode. Installation must revalidate all
ownership, modes, link counts and hashes at use time.

`test-synthetic-cascade-journal.py` exercises a separate, test-root-only
journal experiment with synthetic files. It interrupts replacement before and
after each of six files, resumes interrupted rollback, checks lock contention,
preserves the observed file modes, and refuses altered content or permissions.
The experiment does not run native host
admission, validate a production bundle, securely authenticate a journal, bind
root ownership/inodes to the existing launcher, or install anything. Interruption
before publishing the marker may leave an unused journal needing manual cleanup.
The process exit simulation does not prove power-loss filesystem semantics.

With the private preimage directory available,
`python3 -B docs/operations/collection-20261229/test-pinned-cascade-recovery.py PREIMAGE_DIR`
combines that fixture journal with the exact captured six source preimages,
an offline candidate with a synthetic image identity and the modeled dependency graph. It exercises 13
installation cuts and 12 recovery cuts, confirms modeled rejection of mixed
generations and restores the original bytes and modes each time. In addition to the
captured stage's pure source verifier, it runs the router's extracted shell
policy-hash check and the physical guard's extracted pin loop for four files;
the latter uses an in-memory reader and a subset of the guard's pins. It does
not run the complete native guards or real host filesystem. It is not evidence
that the real launcher detects an interrupted
update or that automatic production recovery exists.

Production use requires a separately reviewed release procedure. At minimum it
must establish exact source and complete CI provenance, immutable image identity
and compatibility, host identity and current file custody, quiescence and the
native coordination lock, durable backups and a fail-closed interrupted-update
recovery, atomic installation, and verified rollback. It must also preserve
historical receipt validation and safely handle all active and uncertain
attempts. None of those properties follows from these offline tests. The
existing cohort release lane does not update the posts-only collector.
