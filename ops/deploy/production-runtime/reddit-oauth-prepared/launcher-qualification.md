# Prepared OAuth launcher closure — TEST candidate

The unrendered router candidate retains a durable start record, then performs
one `docker create`, `docker start` and `docker wait` for a single exact
container ID. It records each acknowledged create and start, verifies the
completed wait against a one-line `docker inspect` result, captures logs and
syncs the completion marker. Failure, timeout, interruption, malformed output,
or an uncertain daemon response does not publish that marker. The watchdog
remains armed, so a late create/start cannot be treated as a closed attempt.
No create or provider write is retried by recovery.

A verified receipt and launcher marker are both required before publishing a
completion proof. The proof binds the marker hash. Cleanup and recovery stop the
watchdog only after the proof is synced; they check for a fired watchdog and
closed role/container again after stopping. Recovery can resume after a lost
proof write or after proof publication without repeating the writer. Partial or
unsafe `.next` files are not overwritten; ambiguous outcomes remain blocked.

`python3 ops/deploy/production-runtime/reddit-oauth-prepared/launcher_completion_test.py`
exercises actual shell functions and real child-process interruptions. Docker,
role, database, watchdog and root-custody behavior use fixture stubs. This does
not prove Docker daemon/process semantics, systemd lifecycle, root custody,
PostgreSQL receipts, host admission or the installed preclaim/recovery path.
The router is copied from the earlier unrendered candidate, still contains
unrendered profile/module pins, and is not connected to the native host router.
It must not be installed or executed against production. Exact host integration,
source-to-image proof, native Linux lifecycle and crash tests, qualified baseline
and safe handling of still-ambiguous attempts remain required.

A `docker run` exit status of 1 alone is deliberately not accepted: the CLI can
return generic attach/stream errors through that same status. The explicit
create/start/wait/inspect acknowledgements avoid using that status as evidence.
See Docker CLI [run.go](https://github.com/docker/cli/blob/master/cli/command/container/run.go)
and [docker.go](https://github.com/docker/cli/blob/master/cmd/docker/docker.go).
