# Reader summary transactional outbox rollout

The transactional API path is disabled unless `READER_SUMMARY_TRANSACTIONAL_OUTBOX_ENABLED=true` is explicitly configured. It requires Prisma, the RabbitMQ summary queue, and the `jev_primary_v3` strategy with its existing provider-start fence. A request freezes that strategy and the clock used for its implicit period, including transaction retries across a day/week/month boundary; new legacy/shadow requests are rejected before quota or job writes on this opt-in path. Already accepted keys remain available for exact scoped replay after a strategy rollback, without new quota, command or recovery-job writes. Flag-off preserves the existing API request path, while shared quota-ledger and relay changes still apply.

The job, quota reservation and command commit together. Acknowledgement means durable acceptance; execution and publication remain asynchronous. The per-workspace pending cap and existing quota are bounded admission checks, not a bound on global broker or provider load.

## Release order

1. Deploy the reader-summary route to every event relay with the API flag off. Verify relay/consumer exchange, routing key, queue, dead-letter configuration, queue type and permissions match.
2. Verify the scoped outbox-to-reader flow, leasing, broker confirmation and consumer availability. Qualify actual database roles and the V3 preparation/provider-start path; CI's synthetic role is not production-role evidence.
3. Enable the API flag only after independent review and target rollout qualification. No flag is enabled by this PR.

## Failure and replay behavior

- A recognized Prisma unique violation on the reader job's tenant/idempotency key proves the transaction rolled back. One fresh transaction reconciles through the existing exact request comparison. An inaccessible/conflicting scope returns a generic conflict. Other unique violations and lost commit acknowledgements are not blindly retried.
- Broker redelivery remains at least once. V3 owns execution: a duplicate does not start a second provider call; an expired unknown provider outcome remains terminal for reconciliation. Legacy execution's known stale-lease behavior is not changed or enabled by this path.
- When dispatch exhausts retries, the durable command and a matching still-REQUESTED job become terminal atomically. The job records `dispatch_exhausted`; late delivery cannot start it. Tenant/workspace and payload identity must match the command. Already claimed, running, completed or failed jobs retain their own outcome.
- Correcting broker configuration does not silently requeue a terminal command. Repeating the same request returns its failed status. No automatic new key or duplicate paid generation is authorized.

## Rollback

Turn the API flag off to stop accepting new outbox requests. Keep the updated relay while accepted commands can still be pending or leased. Inspect and reconcile remaining commands through the authorized operator path before removing their route. Disabling the flag neither retracts confirmed broker deliveries nor cancels running jobs.

The scan-attempt compatibility migration is separate; follow [the compatibility notes](scan-attempt-metadata-compatibility.md). Retain the compatible schema when rolling back an application image.

## Isolated integration gate

`npm run check:reader-summary-outbox-integration` is an unconditional Linux CI gate using disposable PostgreSQL/RabbitMQ containers and the pinned image digests in its runner. It exercises request rollback, same-key concurrency and scope isolation, terminal dispatch, broker retry/lost acknowledgement, and V3 crash recovery. Broker retry tests wait for durable dispatch eligibility instead of fixed sleeps. It also runs the scan-attempt compatibility regression.

No production connection or provider is used. The relay fixture has synthetic system capability; the scan writer fixture uses a separate role without superuser, BYPASSRLS or system membership. These checks do not qualify the complete deployed images, all production grants or an actual rollout.

The checkout and temporary socket are writable within a dedicated trusted CI worker. Ordinary completion/failure cleans up the captured test resources; disposal of an ephemeral worker covers host crash/SIGKILL. The ordinary cross-platform `verify` command does not invoke this Linux-only gate.
