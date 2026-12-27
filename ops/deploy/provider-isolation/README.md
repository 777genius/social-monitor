# Provider-scoped attempt ledger

This is an uninstalled control-plane building block, not a production source
scheduler or a claim of isolation. It writes only its private SQLite ledger;
it does not run a provider, create a PostgreSQL role, stop a container, or
verify operating-system or database authority. There is no production adapter
for `NativeGuard` yet. A guard that simply returns `True` is a test fake and
must never be used to authorize production work.

Each intent records one tenant/workspace/binding and an exact time window. An
ambiguous intent remains `UNKNOWN` across restart and blocks the same source.
A different source may obtain an intent only when authority labels do not
collide and the native guard independently proves both sides confined. The
ledger records an intent before the effect; it is not itself authority to open
a writer. The native OPEN must revalidate ownership, current role grants,
source scope, process/cgroup identity, deadlines and conflicting live attempts
at the effect boundary. The native terminal verifier must establish exact
attempt linkage, committed/partial outcome and physical writer/watchdog closure.

Before integration, complete the write-surface and privilege inventory in
`docs/plans/2026-12-27-source-failure-isolation.md`. The initial source-code
inventory and cross-binding uniqueness issues are in `write-surface.md`.
Implement and test an
actual native guard, per-source fencing and source-specific process lifecycle,
a safe ledger migration and backup/restore protocol, crash recovery, and a
non-overlapping cutover from the current shared writer. The SQLite file's
private custody is necessary but does not replace those controls.

Run synthetic state-machine and process-race tests with:

```sh
python3 -B -m unittest discover -s ops/deploy/provider-isolation -p 'test_*.py'
```
