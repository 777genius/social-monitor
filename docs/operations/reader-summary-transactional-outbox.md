# Reader summary transactional outbox rollout

The transactional API path is disabled unless `READER_SUMMARY_TRANSACTIONAL_OUTBOX_ENABLED=true` is explicitly configured. Enabling requires Prisma persistence and the RabbitMQ summary queue. It changes the reader-summary request path: the job, its quota reservation and a command outbox record are committed together. The command relay publishes asynchronously, so a request may be acknowledged before delivery to the broker. Flag-off preserves the old API request path, but the release still refactors the shared quota ledger and changes relay routing for any existing reader-summary command rows; it is not a global no-op.

## Release order

1. Release the relay routing support to every event-relay instance while the API flag is absent or `false`. Existing scan and delivery command routes continue to use their current publishers. Verify all relay instances have the new revision, command relay is enabled, and its RabbitMQ exchange, routing key, queue name, dead-letter exchange, queue type and permissions agree with the reader-summary consumer. A lazy configuration failure affects the summary command, not the other routes.
2. Verify the scoped synthetic or staging outbox-to-reader route, relay leasing, broker confirmation, consumer availability and metrics without executing user-project agent flows. Verify production database roles and row-level policies separately. Do not infer these checks from CI or a healthy process.
3. Only after independent review and those checks, enable the API flag. This candidate has not satisfied all enablement conditions; keep it off until the unresolved issues below have owners and evidence.

## Rollback

Turn the API flag off to stop creating new reader-summary outbox commands. Keep the updated relay routing deployed while any previously accepted commands may still be pending or leased. Inspect pending, leased and failed command counts and reconcile them under a separately authorized procedure; removing the route or switching to an older relay while pending commands exist can send them to the wrong topology. Disabling the flag does not retract confirmed broker deliveries, undo quota reservations or cancel running jobs.

## Current limitations

- The per-workspace pending outbox cap does not bound all workspaces, already published commands, broker backlog, running jobs or provider load. The associated query and indexes need scale review.
- A relay failure after broker confirmation and before marking the outbox row published may deliver the same job more than once. V3 provider-start fencing treats stale uncertain outcomes as failed for manual review; legacy execution can invoke the model again after a stale lease. Do not enable until duplicate delivery and uncertain paid outcomes are qualified for the selected runtime.
- Command outbox rows can become terminal `FAILED` after retry exhaustion. Correcting routing or configuration does not automatically reactivate them. No automatic or manual requeue authority is provided by this change; a separately reviewed, scoped reconciliation procedure is required.
- The flag proves neither relay availability nor matching API/relay/consumer configuration. Test those independently, including exchange, queue, dead-letter configuration and deployed versions.
- Historical owner authorization, source and release custody, and P2002 reconciliation are outside this change. This flag does not authorize a historical generation.

## Isolated integration gate

`npm run check:reader-summary-outbox-integration` is a Linux-only test gate intended for a dedicated CI worker. It requires a generated Prisma client, Docker access and the three exact image digests listed in the runner; it never pulls images itself. The pull-request workflow pulls those digests and runs the gate in the unconditional static-quality job after `npm ci` and Prisma generation. The test process uses a Node binary extracted from the pinned Node image, not the host binary. The ordinary cross-platform `npm run verify` does not invoke this Linux-only gate; the unconditional pull-request static-quality CI job invokes it separately, without a platform-based skip. The test uses fresh named containers, private synthetic databases, an internal network and a temporary Unix socket; it does not read production connection URLs or send requests to real providers. The fixture's runtime role has synthetic system capability for the relay test and is not a proof of production role parity.

The test checkout is mounted writable and the temporary socket is writable by local users. Use only a dedicated trusted CI worker and synthetic data; isolation from other host users is not guaranteed. Normal completion and ordinary failures remove the temporary resources. A host crash, SIGKILL or out-of-memory termination can bypass cleanup, so ephemeral CI worker disposal or separately authorized TEST-resource cleanup is required.
